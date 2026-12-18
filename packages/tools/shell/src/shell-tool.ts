import type { Tool, ToolContext, ToolResult } from '@bab/protocol';
import { exec } from 'node:child_process';
import { promisify } from 'node:util';

const execAsync = promisify(exec);

export class ShellExecTool implements Tool {
  readonly name = 'shell.exec';
  readonly description = 'Execute a shell command (DANGEROUS - always requires permission)';
  readonly parameters = {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'Shell command to execute' },
      timeout: { type: 'number', description: 'Timeout in milliseconds (default: 30000)' },
    },
    required: ['command'],
  };

  async execute(params: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
    const command = params.command as string;
    const requestedTimeout = Number(params.timeout ?? context.scope.maxExecutionTime);
    const timeout = Number.isFinite(requestedTimeout) && requestedTimeout > 0
      ? Math.min(requestedTimeout, context.scope.maxExecutionTime) : context.scope.maxExecutionTime;
    const shell = context.shell === 'powershell' ? (process.platform === 'win32' ? 'powershell.exe' : 'pwsh')
      : context.shell === 'cmd' ? 'cmd.exe' : context.shell === 'system' ? undefined : context.shell;
    const inheritedEnv: Record<string, string> = {};
    for (const key of ['PATH', 'Path', 'PATHEXT', 'SystemRoot', 'WINDIR', 'COMSPEC', 'ComSpec', 'HOME', 'USERPROFILE', 'TEMP', 'TMP', 'LANG', 'TERM']) {
      if (process.env[key]) inheritedEnv[key] = process.env[key]!;
    }

    try {
      const { stdout, stderr } = await execAsync(command, {
        cwd: context.workingDirectory,
        timeout,
        env: { ...inheritedEnv, ...context.env },
        shell,
        windowsHide: true,
      });

      return {
        success: true,
        output: stdout || stderr || 'Command completed',
      };
    } catch (error: unknown) {
      const err = error as { code?: number; stderr?: string; message?: string };
      return {
        success: false,
        output: '',
        error: `Exit code ${err.code ?? 'unknown'}: ${err.stderr ?? err.message}`,
      };
    }
  }
}

import { readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve, join } from 'node:path';
import type { RuntimeConfig } from '@bab/runtime';

export function resolveRuntimeConfig(options: { workspace?: string; settingsFile?: string; settings?: any; allow: string[]; interactive?: boolean }): RuntimeConfig {
  const settings = options.settings ?? (options.settingsFile ? JSON.parse(readFileSync(options.settingsFile, 'utf8')) : {});
  let workspace = options.workspace ?? settings.tools?.workingDirectory ?? process.cwd();
  if (typeof workspace !== 'string' || !workspace.trim()) throw new Error('Choose a project directory');
  if (workspace === '~' || workspace.startsWith('~/') || workspace.startsWith('~\\')) workspace = join(homedir(), workspace.slice(2));
  workspace = realpathSync(resolve(workspace));
  if (!statSync(workspace).isDirectory()) throw new Error('Workspace must be a directory');
  const timeout = settings.tools?.maxExecutionTime ?? 30000;
  if (!Number.isInteger(timeout) || timeout < 1000 || timeout > 3600000) throw new Error('Tool timeout must be between 1000 and 3600000 ms');
  const requireConfirmation = settings.security?.requireConfirmation !== false;
  const deniedCommands = settings.security?.dangerousCommands ?? ['rm -rf', 'sudo', 'format', 'shutdown', 'del /f /s /q'];
  if (!Array.isArray(deniedCommands) || deniedCommands.some((value) => typeof value !== 'string' || !value.trim())) throw new Error('Invalid denied command list');
  const shell = settings.tools?.shell ?? 'system';
  if (!['system', 'bash', 'zsh', 'powershell', 'cmd'].includes(shell)) throw new Error('Unknown shell');
  return {
    workingDirectory: workspace, shell,
    permissions: { mode: 'scope', dangerousTools: [], defaultScope: {
      allowedPaths: [workspace], allowedCommands: [], deniedCommands, maxExecutionTime: timeout,
    } },
    audit: { enabled: settings.security?.auditLog !== false, maxEntries: 1000 },
    autoGrant: [...options.allow, ...(!requireConfirmation ? ['fs.write', 'fs.edit', 'fs.delete', 'git.commit', 'shell.exec'] : [])],
    interactive: options.interactive === true || ((!!options.settingsFile || !!options.settings) && requireConfirmation),
  };
}

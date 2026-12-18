import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveRuntimeConfig } from './runtime-config.js';

describe('project runtime settings', () => {
  it('uses the selected project, confirmation, shell and execution limits', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bab-config-'));
    const file = join(dir, 'settings.json');
    writeFileSync(file, JSON.stringify({ tools: { workingDirectory: dir, shell: 'system', maxExecutionTime: 5000 },
      security: { requireConfirmation: true, auditLog: false, dangerousCommands: ['format'] } }));
    const config = resolveRuntimeConfig({ settingsFile: file, allow: [] });
    expect(config.workingDirectory).toBe(realpathSync(dir));
    expect(config.interactive).toBe(true);
    expect(config.audit.enabled).toBe(false);
    expect(config.permissions.defaultScope.maxExecutionTime).toBe(5000);
  });
  it('rejects invalid workspaces and timeouts before starting the server', () => {
    expect(() => resolveRuntimeConfig({ workspace: 'nonexistent-workspace-123', allow: [] })).toThrow();
    expect(() => resolveRuntimeConfig({ settings: { tools: { maxExecutionTime: -1 } }, allow: [] })).toThrow(/timeout/);
  });
});

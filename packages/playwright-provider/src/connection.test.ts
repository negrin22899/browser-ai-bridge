import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { openBrowserLogin, validateCdpUrl } from './connection.js';

vi.mock('node:child_process', () => ({ spawn: vi.fn() }));
vi.mock('node:fs', () => ({ mkdirSync: vi.fn() }));
vi.mock('./browsers.js', () => ({ getBrowserInfo: () => ({ executablePath: 'browser.exe' }) }));

describe('interactive sign-in', () => {
  beforeEach(() => vi.clearAllMocks());
  it('uses a persistent native browser without automation or sandbox flags and waits for closure', async () => {
    const child = Object.assign(new EventEmitter(), { kill: vi.fn() });
    vi.mocked(spawn).mockReturnValue(child as any);
    let finished = false;
    const pending = openBrowserLogin({ browser: 'chrome', profileDir: 'test profile', url: 'https://example.com' })
      .then(() => { finished = true; });
    await Promise.resolve();
    expect(finished).toBe(false);
    const args = vi.mocked(spawn).mock.calls[0][1] as string[];
    expect(args).toHaveLength(5);
    expect(args[0]).toMatch(/^--user-data-dir=.*test profile$/);
    expect(args.slice(1)).toEqual(['--no-first-run', '--no-default-browser-check', '--new-window', 'https://example.com/']);
    child.emit('exit', 0, null);
    await pending;
    expect(finished).toBe(true);
  });
  it('propagates launch errors and releases process listeners', async () => {
    const child = Object.assign(new EventEmitter(), { kill: vi.fn() });
    vi.mocked(spawn).mockReturnValue(child as any);
    const before = process.listenerCount('message');
    const pending = openBrowserLogin({ browser: 'chrome', profileDir: 'test profile', url: 'https://example.com' });
    const check = expect(pending).rejects.toThrow('Launch failed');
    child.emit('error', new Error('Launch failed'));
    await check;
    expect(process.listenerCount('message')).toBe(before);
  });
  it('exposes only the requested local debugging port for a visible check', async () => {
    const child = Object.assign(new EventEmitter(), { kill: vi.fn() });
    vi.mocked(spawn).mockReturnValue(child as any);
    const pending = openBrowserLogin({ browser: 'chrome', profileDir: 'test profile', url: 'https://example.com', cdpPort: 9333 });
    expect(vi.mocked(spawn).mock.calls[0][1]).toEqual(expect.arrayContaining([
      '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=9333',
    ]));
    child.emit('exit', 0, null); await pending;
  });
});

describe('local browser attachment endpoint', () => {
  it('accepts loopback endpoints', () => {
    expect(validateCdpUrl('http://127.0.0.1:9222/')).toBe('http://127.0.0.1:9222');
    expect(validateCdpUrl('http://localhost:9333')).toBe('http://localhost:9333');
  });
  it.each(['http://example.com:9222', 'http://user:pass@localhost:9222', 'file:///tmp', 'http://localhost:9222/path'])
    ('rejects %s', (url) => expect(() => validateCdpUrl(url)).toThrow());
});

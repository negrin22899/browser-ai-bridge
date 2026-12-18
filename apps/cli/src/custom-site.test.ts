import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadCustomSite } from './custom-site.js';

const dirs: string[] = [];
function fixture(overrides: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'bab-custom-site-'));
  dirs.push(dir);
  const file = join(dir, 'site.json');
  writeFileSync(file, JSON.stringify({ id: 'my-chat', url: 'http://localhost:8080',
    selectors: { input: 'textarea', sendButton: '#send', response: '.assistant' }, ...overrides }));
  return file;
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
describe('custom chat interface', () => {
  it('loads selectors into the same adapter used by built-in providers', () => {
    const { id, adapter } = loadCustomSite(fixture());
    expect(id).toBe('my-chat');
    expect(adapter.siteUrl).toBe('http://localhost:8080/');
    expect(adapter.getStreamConfig()).toBeUndefined();
  });
  it.each(['file:///tmp/chat.html', 'https://user:password@example.com'])('rejects URL %s', (url) => {
    expect(() => loadCustomSite(fixture({ url }))).toThrow(/HTTP/);
  });
  it('rejects missing or empty selectors before launching the browser', () => {
    expect(() => loadCustomSite(fixture({ selectors: { input: [] } }))).toThrow(/selectors.input/);
  });
  it('rejects an invalid timeout', () => {
    expect(() => loadCustomSite(fixture({ responseTimeout: -1 }))).toThrow(/responseTimeout/);
  });
});

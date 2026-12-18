const { test } = require('node:test');
const assert = require('node:assert/strict');
const { normalizeConnection, connectionArgs, localCdpUrl } = require('../dist/ai-connection.js');

test('API connection generates no browser arguments or secret command-line values', () => {
  const config = normalizeConnection({ mode: 'api', format: 'openai', model: 'local-model',
    baseUrl: 'http://127.0.0.1:11434/v1', noKey: true, apiKey: 'secret' });
  const args = connectionArgs(config, 'profile', 'custom.json');
  assert.ok(args.includes('--api-no-key'));
  assert.ok(!args.includes('--site') && !args.includes('--browser'));
  assert.ok(!JSON.stringify(config).includes('secret') && !args.includes('secret'));
});
test('managed connection always uses a dedicated persistent background profile', () => {
  const args = connectionArgs(normalizeConnection({ mode: 'managed', provider: 'gemini' }), 'my-profile', 'custom.json');
  assert.ok(args.includes('my-profile') && args.includes('--headless'));
  assert.ok(!args.includes('--cdp-url'));
});
test('CDP connection selects exactly the requested tab without a managed profile', () => {
  const args = connectionArgs(normalizeConnection({ mode: 'cdp', tabUrl: 'https://example.com/chat' }), 'profile', 'custom.json');
  assert.ok(args.includes('--tab-url') && args.includes('https://example.com/chat'));
  assert.ok(!args.includes('--profile-dir'));
});
test('CDP cannot point at a remote server or carry credentials', () => {
  for (const url of ['https://127.0.0.1:9222', 'http://example.com:9222', 'http://u:p@localhost:9222', 'http://localhost:9222/path']) {
    assert.throws(() => localCdpUrl(url));
  }
});
test('reject incomplete API and open-browser connections before saving', () => {
  assert.throws(() => normalizeConnection({ mode: 'api' }), /model/i);
  assert.throws(() => normalizeConnection({ mode: 'api', model: 'x', noKey: true }), /Keyless/);
  assert.throws(() => normalizeConnection({ mode: 'cdp' }), /tab/i);
});

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { discoverBrowserChats, selectDiscoveredChat } = require('../dist/browser-discovery.js');

test('discovers the current chat from profile metadata without an endpoint or URL entered by the user', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bab-discovery-'));
  const server = createServer((_req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify([
      { id: 'target-one', type: 'page', title: 'Current chat', url: 'https://chatgpt.com/c/new-url' },
      { id: 'other', type: 'page', title: 'Other site', url: 'https://example.com/' },
      { id: 'frame', type: 'iframe', url: 'https://chatgpt.com/' },
    ]));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  try {
    fs.writeFileSync(path.join(dir, 'DevToolsActivePort'), `${server.address().port}\n/devtools/browser/example`);
    const chats = await discoverBrowserChats({ endpoints: ['https://example.com:9222'], profileDirs: [dir], siteUrl: 'https://chatgpt.com' });
    assert.equal(chats.length, 1);
    assert.equal(chats[0].endpoint, endpoint);
    assert.equal(selectDiscoveredChat(chats, { tabId: 'target-one', tabUrl: 'https://chatgpt.com/' }).url, 'https://chatgpt.com/c/new-url');
  } finally {
    server.closeAllConnections(); await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('does not silently choose another conversation or account when multiple tabs are available', () => {
  const chats = [
    { id: 'one', title: 'First', url: 'https://chatgpt.com/', endpoint: 'http://127.0.0.1:9222' },
    { id: 'two', title: 'Second', url: 'https://chatgpt.com/', endpoint: 'http://127.0.0.1:9223' },
  ];
  assert.equal(selectDiscoveredChat(chats, {}), undefined);
  assert.equal(selectDiscoveredChat(chats, { tabUrl: 'https://chatgpt.com/' }), undefined);
  assert.equal(selectDiscoveredChat(chats, { tabId: 'two' }).id, 'two');
});

// OpenCode-equivalent client: browser tool calls return to the client for execution.
import assert from 'node:assert/strict';
import { createServer as httpServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import { EventBus, ProviderManager, SessionManager, Logger } from '@bab/core';
import { createServer, LocalAuth } from '@bab/api';
import { PromptEngine } from '@bab/prompt-engine';
import { PlaywrightProvider, PlaywrightAdapter, detectInstalledBrowsers } from '@bab/playwright-provider';
import { getProviderSelectors } from '../packages/playwright-provider/dist/resilient-finder.js';

const dir = mkdtempSync(join(tmpdir(), 'bab IDE workspace '));
const token = 'ide-browser-fixture-token';
let submissions = 0;
const sentMessages = [];
let provider; let bridge;
const fixture = httpServer(async (_req, res) => {
  if (_req.url === '/submitted') { let text = ''; for await (const chunk of _req) text += chunk; sentMessages.push(text); submissions++; res.end('ok'); return; }
  res.setHeader('Content-Type', 'text/html');
  res.end(`<!doctype html><div contenteditable="true"></div><button type="submit" aria-label="Отправить" disabled>Send</button><script>
    document.querySelector('[contenteditable]').oninput=()=>{const b=document.querySelector('button');b.disabled=true;setTimeout(()=>b.disabled=false,350);};
    function submit(){const text=document.querySelector('[contenteditable]').innerText;fetch('/submitted',{method:'POST',body:text});
    const result=text.slice(text.lastIndexOf('Tool result for'));
    let response=result.includes('WRITE_COMPLETED')?'IDE_CHAIN_OK':JSON.stringify({actions:[result.includes('temporary-marker')
      ?{tool:'write_file',params:{path:'generated.txt',content:'BRIDGE_IDE_OK'}}:{tool:'read_file',params:{path:'marker.txt'}}]});
    const a=document.createElement('div');a.dataset.role='assistant';a.textContent=response;document.body.append(a);}
    document.querySelector('button').onclick=e=>{if(e.isTrusted)submit();};
    document.querySelector('[contenteditable]').onkeydown=e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.currentTarget.innerText.includes('\\n')){e.preventDefault();submit();}};
    </script>`);
});
try {
  writeFileSync(join(dir, 'marker.txt'), 'temporary-marker');
  fixture.listen(0, '127.0.0.1'); await once(fixture, 'listening');
  const url = `http://127.0.0.1:${fixture.address().port}`;
  provider = new PlaywrightProvider({ id: 'ide-fixture', name: 'IDE browser fixture', browser: detectInstalledBrowsers()[0].id,
    useExistingProfile: false, userDataDir: join(dir, 'profile'), headless: true,
    adapter: new PlaywrightAdapter('ide-fixture', url, 'IDE fixture', { selectors: { input: '[contenteditable=true]', sendButton: getProviderSelectors('chatgpt').sendButton, response: '[data-role=assistant]' } }) });
  await provider.connect();
  const events = new EventBus(); const manager = new ProviderManager(events); manager.register(provider);
  const app = createServer({ providerManager: manager, sessionManager: new SessionManager(events),
    logger: new Logger({ level: 'error' }), promptEngine: new PromptEngine(), localAuth: new LocalAuth({ token }) });
  bridge = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }); await once(bridge, 'listening');
  const endpoint = `http://127.0.0.1:${bridge.address().port}/v1/chat/completions`;
  const tools = ['read_file', 'write_file'].map((name) => ({ type: 'function', function: { name,
    description: name === 'read_file' ? 'Read an IDE workspace file' : 'Write an IDE workspace file',
    parameters: { type: 'object', properties: { path: { type: 'string' }, ...(name === 'write_file' ? { content: { type: 'string' } } : {}) },
      required: name === 'write_file' ? ['path', 'content'] : ['path'] } } }));
  const messages = [{ role: 'system', content: 'You are OpenCode. Read marker.txt and create generated.txt.' },
    { role: 'user', content: [{ type: 'text', text: 'Complete the isolated IDE connection check.' }] }];
  const request = async (stream = false) => {
    const response = await fetch(endpoint, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'X-Client': 'opencode' },
      body: JSON.stringify({ model: provider.id, messages, tools, stream }), signal: AbortSignal.timeout(30000) });
    assert.equal(response.status, 200);
    if (!stream) return (await response.json()).choices[0].message;
    const chunks = (await response.text()).split('\n').filter((line) => line.startsWith('data: ') && !line.includes('[DONE]')).map((line) => JSON.parse(line.slice(6)));
    assert.ok(chunks.some((chunk) => chunk.choices[0].finish_reason === 'tool_calls'));
    return { role: 'assistant', content: null, tool_calls: chunks.flatMap((chunk) => chunk.choices[0].delta.tool_calls ?? []).map(({ index, ...call }) => call) };
  };
  const read = await request();
  assert.equal(read.tool_calls[0].function.name, 'read_file');
  assert.equal(existsSync(join(dir, 'generated.txt')), false);
  messages.push(read, { role: 'tool', tool_call_id: read.tool_calls[0].id, content: readFileSync(join(dir, 'marker.txt'), 'utf8') });
  const write = await request(true);
  assert.equal(write.tool_calls[0].function.name, 'write_file');
  assert.notEqual(write.tool_calls[0].id, read.tool_calls[0].id);
  assert.equal(existsSync(join(dir, 'generated.txt')), false, 'Only the IDE client may perform its write');
  const args = JSON.parse(write.tool_calls[0].function.arguments);
  assert.equal(args.path, 'generated.txt'); assert.equal(args.content, 'BRIDGE_IDE_OK');
  // The client approves and performs this operation, then returns its result.
  writeFileSync(join(dir, args.path), args.content);
  messages.push(write, { role: 'tool', tool_call_id: write.tool_calls[0].id, content: 'WRITE_COMPLETED' });
  assert.equal((await request()).content, 'IDE_CHAIN_OK');
  assert.equal(readFileSync(join(dir, 'generated.txt'), 'utf8'), 'BRIDGE_IDE_OK');
  assert.equal(submissions, 3, 'Multiline IDE prompts must each submit exactly once');
  assert.ok(sentMessages[0].includes('External IDE executor protocol'));
  for (const text of sentMessages.slice(1)) {
    assert.ok(!text.includes('External IDE executor protocol'), 'Unchanged tool schemas must not be sent again');
    assert.ok(text.length < sentMessages[0].length / 2, 'Continuation must be smaller than the initial setup');
  }
  const delivery = (await provider.health()).details.promptDelivery;
  assert.equal(delivery.mode, 'delta');
  console.log(JSON.stringify({ promptChars: sentMessages.map(text => text.length), lastDelivery: delivery }));
  console.log('PASS: IDE client -> browser -> native read tool -> client result -> streamed write tool -> approved client write -> final answer');
} finally {
  if (provider) await provider.disconnect();
  if (bridge) { bridge.closeAllConnections(); await new Promise((resolve) => bridge.close(resolve)); }
  fixture.closeAllConnections(); await new Promise((resolve) => fixture.close(resolve));
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

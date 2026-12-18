// Deterministic end-to-end check: no cloud account or model download required.
import assert from 'node:assert/strict';
import { createServer as createHttpServer } from 'node:http';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { chromium } from 'playwright-core';
import { serve } from '@hono/node-server';
import { EventBus, ProviderManager, SessionManager, Logger } from '@bab/core';
import { createServer, LocalAuth } from '@bab/api';
import { PromptEngine } from '@bab/prompt-engine';
import { ApiProvider } from '@bab/api-provider';
import { PlaywrightProvider, ChatGPTPlaywrightAdapter, detectInstalledBrowsers } from '@bab/playwright-provider';
import { loadCustomSite } from '../apps/cli/dist/custom-site.js';

const temp = mkdtempSync(join(tmpdir(), 'bab-smoke-'));
const servers = [];
let browser;
let managed;
let attached;
let externalContext;
const token = 'bab_local_smoke_test_token';
const upstreamRequests = [];

async function bridge(providers) {
  const events = new EventBus();
  const manager = new ProviderManager(events);
  for (const provider of providers) manager.register(provider);
  const app = createServer({ providerManager: manager, sessionManager: new SessionManager(events),
    logger: new Logger({ level: 'error' }), promptEngine: new PromptEngine(),
    localAuth: new LocalAuth({ token }) });
  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
  servers.push(server);
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}
async function chat(base, model, stream = false) {
  const response = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'local-smoke' }], stream }),
    signal: AbortSignal.timeout(20000),
  });
  assert.equal(response.status, 200, await response.clone().text());
  return stream ? response.text() : response.json();
}

try {
  const fixture = createHttpServer(async (req, res) => {
    if (req.url === '/modern-chatgpt') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<!doctype html><form><textarea id="prompt-textarea"></textarea><button data-testid="send-button">Send</button></form>
        <div data-markdown-text-style="assistant-message"><div data-dil-response>old-answer</div></div><script>
        document.querySelector('form').onsubmit=e=>{e.preventDefault();const text=document.querySelector('textarea').value;
          setTimeout(()=>{let a=document.createElement('div');a.setAttribute('data-markdown-text-style','assistant-message');
          a.textContent='modern-answer:'+text;document.body.append(a)},200)};</script>`);
      return;
    }
    if (req.url === '/managed' && !req.headers.cookie?.includes('session=local-test')) {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<p>Sign in required</p>');
      return;
    }
    if (req.url === '/v1/chat/completions') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      upstreamRequests.push({ body, authorization: req.headers.authorization });
      if (body.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end('data: ' + JSON.stringify({ id: 'smoke', object: 'chat.completion.chunk', created: 1,
          model: body.model, choices: [{ index: 0, delta: { content: 'local-api-ok' }, finish_reason: 'stop' }] })
          + '\n\ndata: [DONE]\n\n');
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: 'smoke', object: 'chat.completion', created: 1, model: body.model,
          choices: [{ index: 0, message: { role: 'assistant', content: 'local-api-ok' }, finish_reason: 'stop' }] }));
      }
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(`<!doctype html><html><body><form><textarea></textarea><button type="submit">Send</button></form>
      <div data-role="assistant"></div><script>
      document.querySelector('form').onsubmit = event => {
        event.preventDefault();
        document.querySelector('[data-role=assistant]').textContent = 'browser-ok:' + document.querySelector('textarea').value;
      };
      </script></body></html>`);
  });
  fixture.listen(0, '127.0.0.1');
  servers.push(fixture);
  await once(fixture, 'listening');
  const upstreamUrl = `http://127.0.0.1:${fixture.address().port}`;
  const api = new ApiProvider({ id: 'local-api', format: 'openai', baseUrl: `${upstreamUrl}/v1`,
    model: 'fixture-model', allowUnauthenticated: true });
  await api.connect();
  const apiUrl = await bridge([api]);
  assert.equal((await fetch(`${apiUrl}/models`)).status, 401);
  assert.equal((await chat(apiUrl, 'local-api')).choices[0].message.content, 'local-api-ok');
  assert.match(await chat(apiUrl, 'local-api', true), /local-api-ok/);
  assert.equal(upstreamRequests[0].authorization, undefined);
  assert.equal(upstreamRequests[0].body.model, 'fixture-model');
  console.log('PASS: authenticated bridge -> keyless compatible API, JSON and SSE');

  const installed = detectInstalledBrowsers()[0];
  assert.ok(installed, 'Install a supported Chromium browser for the browser smoke check');
  const configFile = join(temp, 'site.json');
  writeFileSync(configFile, JSON.stringify({ id: 'local-chat', url: upstreamUrl,
    selectors: { input: 'textarea', sendButton: 'button', response: '[data-role=assistant]' } }));
  const { adapter } = loadCustomSite(configFile);
  browser = new PlaywrightProvider({ id: 'local-chat', name: 'Local chat', adapter,
    browser: installed.id, useExistingProfile: false, headless: true });
  await browser.connect();
  const browserUrl = await bridge([browser, api]);
  assert.equal((await chat(browserUrl, 'local-chat')).choices[0].message.content, 'browser-ok:local-smoke');
  console.log('PASS: bridge -> custom JSON adapter -> real browser -> local chat DOM');
  adapter.sendMessage = async () => { throw new Error('Fixture browser failure'); };
  assert.equal((await chat(browserUrl, 'local-chat')).choices[0].message.content, 'local-api-ok');
  console.log('PASS: failed browser -> compatible API fallback');

  const profileDir = join(temp, 'managed-profile');
  const loginContext = await chromium.launchPersistentContext(profileDir, {
    executablePath: installed.executablePath, headless: true,
  });
  await loginContext.addCookies([{ name: 'session', value: 'local-test', url: upstreamUrl, expires: Math.floor(Date.now() / 1000) + 3600 }]);
  await loginContext.close();
  const managedConfig = join(temp, 'managed.json');
  writeFileSync(managedConfig, JSON.stringify({ id: 'managed-chat', url: `${upstreamUrl}/managed`,
    selectors: { input: 'textarea', sendButton: 'button', response: '[data-role=assistant]' } }));
  managed = new PlaywrightProvider({ id: 'managed-chat', name: 'Managed', adapter: loadCustomSite(managedConfig).adapter,
    browser: installed.id, connectionMode: 'managed', userDataDir: profileDir, headless: true });
  await managed.connect();
  assert.equal((await managed.send({ model: 'managed-chat', messages: [{ role: 'user', content: 'persisted-login' }] }))
    .choices[0].message.content, 'browser-ok:persisted-login');
  await managed.disconnect();
  console.log('PASS: closed login profile -> background browser reuses saved session');

  const portProbe = createHttpServer();
  portProbe.listen(0, '127.0.0.1');
  await once(portProbe, 'listening');
  const cdpPort = portProbe.address().port;
  await new Promise((resolve) => portProbe.close(resolve));
  externalContext = await chromium.launchPersistentContext(join(temp, 'cdp-profile'), {
    executablePath: installed.executablePath, headless: true, args: [`--remote-debugging-port=${cdpPort}`],
  });
  const tab = externalContext.pages()[0];
  await tab.goto(`${upstreamUrl}/cdp-chat`);
  const unrelated = await externalContext.newPage();
  await unrelated.goto(`${upstreamUrl}/unrelated`);
  attached = new PlaywrightProvider({ id: 'attached-chat', name: 'Attached', adapter: loadCustomSite(configFile).adapter,
    connectionMode: 'cdp', cdpUrl: `http://127.0.0.1:${cdpPort}`, tabUrl: tab.url() });
  await attached.connect();
  assert.equal((await attached.send({ model: 'attached-chat', messages: [{ role: 'user', content: 'selected-tab' }] }))
    .choices[0].message.content, 'browser-ok:selected-tab');
  await attached.disconnect();
  assert.equal(tab.isClosed(), false);
  assert.equal(await tab.title(), '');
  assert.equal(unrelated.url(), `${upstreamUrl}/unrelated`);
  console.log('PASS: attach selected CDP tab -> reply -> disconnect preserves browser and tabs');
  await tab.goto(`${upstreamUrl}/modern-chatgpt`);
  attached = new PlaywrightProvider({ id: 'modern-chatgpt', name: 'Modern ChatGPT fixture', adapter: new ChatGPTPlaywrightAdapter(),
    connectionMode: 'cdp', cdpUrl: `http://127.0.0.1:${cdpPort}`, tabUrl: tab.url() });
  await attached.connect();
  assert.equal((await attached.probe()).choices[0].message.content, 'modern-answer:Hello');
  await attached.disconnect();
  console.log('PASS: current ChatGPT DOM -> single Hello -> fresh DOM answer without native SSE');
} finally {
  if (attached) await attached.disconnect();
  if (managed) await managed.disconnect();
  if (externalContext) await externalContext.close();
  if (browser) await browser.disconnect();
  for (const server of servers) {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
  rmSync(temp, { recursive: true, force: true });
}

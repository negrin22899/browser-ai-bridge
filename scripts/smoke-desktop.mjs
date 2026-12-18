// Real Electron/IPC/UI check against local fixtures. Uses an isolated app data directory.
import { _electron, chromium } from 'playwright-core';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, cpSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { detectInstalledBrowsers } from '@bab/playwright-provider';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const temp = mkdtempSync(path.join(tmpdir(), 'bab-desktop-smoke-'));
const dataDir = path.join(temp, 'app-data');
mkdirSync(dataDir);
const project = path.join(temp, 'user project with spaces');
mkdirSync(project);
writeFileSync(path.join(project, 'marker.txt'), 'workspace-marker');
let packagedExecutable = process.env.BAB_PACKAGED_EXE;
if (packagedExecutable && process.env.BAB_TEST_INSTALLED !== '1') {
  const isolated = path.join(temp, 'installed app with spaces');
  cpSync(path.dirname(path.resolve(packagedExecutable)), isolated, { recursive: true, dereference: true });
  packagedExecutable = path.join(isolated, path.basename(packagedExecutable));
}
let app;
let external;
let appOutput = '';
const secret = 'local-fixture-api-key';
const requests = [];
const visibleMessages = [];
async function freePort() {
  const probe = createServer(); probe.listen(0, '127.0.0.1'); await once(probe, 'listening');
  const port = probe.address().port; await new Promise((resolve) => probe.close(resolve)); return port;
}
const fixture = createServer(async (req, res) => {
  if (req.url === '/visible-message') {
    let value = ''; for await (const chunk of req) value += chunk;
    visibleMessages.push(value); res.end('ok'); return;
  }
  if (req.url === '/native-login' || req.url === '/visible-only') {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    if (req.url === '/visible-only' && req.headers['user-agent']?.includes('HeadlessChrome')) {
      res.end('<!doctype html><p>This fixture requires a visible browser</p>'); return;
    }
    res.end('<!doctype html><form><textarea></textarea><button>Send</button></form><div data-role="assistant">old-response</div><script>document.querySelector("form").onsubmit=e=>{e.preventDefault();fetch("/visible-message",{method:"POST",body:document.querySelector("textarea").value});setTimeout(()=>{let a=document.createElement("div");a.dataset.role="assistant";a.textContent="hello-from-visible-window";document.body.append(a)},2500)}</script>');
    return;
  }
  if (req.url === '/v1/chat/completions') {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    requests.push({ body, key: req.headers.authorization });
    const last = body.messages.at(-1);
    if (last?.content === 'Read project marker' || last?.content === 'Write project marker') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'tool-fixture', object: 'chat.completion', created: 1, model: 'fixture',
        choices: [{ index: 0, message: { role: 'assistant', content: null,
          tool_calls: [{ id: 'project-operation', type: 'function', function: last.content.startsWith('Read')
            ? { name: 'fs.read', arguments: '{"path":"marker.txt"}' }
            : { name: 'fs.write', arguments: '{"path":"generated.txt","content":"approved-write"}' } }] }, finish_reason: 'tool_calls' }] }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: 'desktop', object: 'chat.completion', created: 1, model: 'fixture',
      choices: [{ index: 0, message: { role: 'assistant', content: last?.role === 'tool'
        ? JSON.parse(last.content).results[0].output : 'desktop-api-ok' }, finish_reason: 'stop' }] }));
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end('<!doctype html><form><textarea></textarea><button>Send</button></form><script>document.querySelector("form").onsubmit=e=>{e.preventDefault();let a=document.createElement("div");a.dataset.role="assistant";a.textContent="desktop-browser-ok";document.body.append(a)}</script>');
});
try {
  fixture.listen(0, '127.0.0.1'); await once(fixture, 'listening');
  const url = `http://127.0.0.1:${fixture.address().port}`;
  const apiPort = await freePort();
  writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({ language: 'ru', general: { serverPort: apiPort, autoStart: false } }));
  const bootstrap = path.join(temp, 'bootstrap.cjs');
  writeFileSync(bootstrap, `const { app } = require('electron');
    app.setPath('userData', ${JSON.stringify(dataDir)});
    app.disableHardwareAcceleration();
    require(${JSON.stringify(path.join(root, 'apps/desktop/node_modules/electron-updater'))}).autoUpdater.checkForUpdates = async () => null;
    require(${JSON.stringify(path.join(root, 'apps/desktop/dist/main.js'))});`);
  const electronEnv = { ...process.env, NODE_ENV: 'test' };
  delete electronEnv.ELECTRON_RUN_AS_NODE;
  delete electronEnv.NODE_PATH;
  if (packagedExecutable && process.platform === 'win32') {
    // The installed app must use its embedded runtime, even without Node.js on PATH.
    for (const key of Object.keys(electronEnv)) if (key.toLowerCase() === 'path') delete electronEnv[key];
    electronEnv.Path = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  }
  app = await _electron.launch({ executablePath: packagedExecutable || require(path.join(root, 'apps/desktop/node_modules/electron')),
    args: packagedExecutable ? [`--user-data-dir=${dataDir}`, '--disable-updates'] : [bootstrap], env: electronEnv, timeout: 30000 });
  app.process().stdout?.on('data', (data) => { appOutput = (appOutput + data.toString()).slice(-15000); });
  app.process().stderr?.on('data', (data) => { appOutput = (appOutput + data.toString()).slice(-15000); });
  const page = await app.firstWindow();
  page.setDefaultTimeout(15000);
  page.on('pageerror', (error) => console.error('UI error:', error.message));
  console.log('Desktop window loaded; checking connection form');
  await page.getByRole('heading', { name: 'Подключить ИИ', exact: true }).waitFor();
  assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), dataDir);
  if (packagedExecutable && process.platform === 'win32') {
    assert.equal(await page.evaluate(async () => (await window.electronAPI.getStatus()).nodeInstalled), false);
  }
  assert.equal(await page.getByRole('button', { pressed: false }).count() >= 2, true);
  await page.getByLabel('Папка проекта', { exact: true }).fill(project);
  await page.getByLabel('Имя модели', { exact: true }).fill('fixture-model');
  await page.getByLabel('Адрес API', { exact: false }).fill(`${url}/v1`);
  await page.getByLabel('Ключ API', { exact: false }).fill(secret);
  await page.getByRole('button', { name: 'Сохранить и подключить', exact: true }).click();
  await page.getByText('Модель для IDE:', { exact: false }).waitFor({ timeout: 50000 });
  await page.getByTitle('Stop server', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Проверить ответ', exact: true }).click();
  await page.getByRole('status').filter({ hasText: 'desktop-api-ok' }).waitFor({ timeout: 50000 });
  assert.equal(requests[0].key, `Bearer ${secret}`);
  assert.ok(!readFileSync(path.join(dataDir, 'settings.json'), 'utf8').includes(secret));
  const toolCheck = await page.evaluate(async () => {
    const { port } = await window.electronAPI.getStatus();
    const token = await window.electronAPI.getApiToken();
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };
    const config = await (await fetch(`http://127.0.0.1:${port}/v1/runtime/config`, { headers })).json();
    const result = await (await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST', headers, body: JSON.stringify({ model: 'api-openai', messages: [{ role: 'user', content: 'Read project marker' }] }),
    })).json();
    return { config, content: result.choices?.[0]?.message?.content };
  });
  assert.equal(path.resolve(toolCheck.config.workingDirectory).toLowerCase(), path.resolve(project).toLowerCase());
  assert.equal(toolCheck.config.interactive, true);
  assert.match(toolCheck.content, /workspace-marker/);
  await page.evaluate(async () => {
    const { port } = await window.electronAPI.getStatus(); const token = await window.electronAPI.getApiToken();
    window.__babWrite = fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ model: 'api-openai', messages: [{ role: 'user', content: 'Write project marker' }] }),
    }).then((response) => response.json());
  });
  await page.waitForFunction(async () => {
    const { port } = await window.electronAPI.getStatus(); const token = await window.electronAPI.getApiToken();
    const pending = await (await fetch(`http://127.0.0.1:${port}/v1/permissions/pending`, { headers: { Authorization: `Bearer ${token}` } })).json();
    return pending.data?.length > 0;
  }, null, { timeout: 10000 });
  assert.equal(existsSync(path.join(project, 'generated.txt')), false, 'Write must wait for approval');
  await page.getByRole('button', { name: 'Разрешить (1 раз)', exact: true }).click();
  await page.evaluate(async () => { await window.__babWrite; });
  assert.equal(readFileSync(path.join(project, 'generated.txt'), 'utf8'), 'approved-write');
  console.log('PASS: selected project read + file write held until explicit approval');
  const wrongEndpoint = await page.evaluate(async () => {
    const saved = await window.electronAPI.getAiConnection();
    return window.electronAPI.connectAi({ ...saved.config, baseUrl: 'http://127.0.0.1:1/v1' });
  });
  assert.equal(wrongEndpoint.success, false, 'Saved keys must not follow a changed upstream URL');
  const savedAfterSettings = await page.evaluate(async () => {
    const saved = await window.electronAPI.loadSettings();
    await window.electronAPI.saveSettings({ general: saved.general });
    return window.electronAPI.getAiConnection();
  });
  assert.equal(savedAfterSettings.config.mode, 'api');
  console.log('PASS: desktop API form -> encrypted-key IPC -> real CLI -> upstream response');

  await page.getByRole('button', { name: /Вход один раз/ }).click();
  await page.getByLabel('Чат', { exact: true }).selectOption('custom');
  const installed = detectInstalledBrowsers()[0];
  assert.ok(installed, 'Install a Chromium browser to run this check');
  await page.getByLabel('Браузер', { exact: true }).selectOption(installed.id);
  await page.getByLabel('JSON-конфигурация собственного чата', { exact: false }).fill(JSON.stringify({
    id: 'desktop-chat', url, selectors: { input: 'textarea', sendButton: 'button', response: '[data-role=assistant]' },
  }));
  // Verify the OS-browser route without opening a real external account page.
  await app.evaluate(({ shell }) => {
    globalThis.originalOpenExternal = shell.openExternal;
    shell.openExternal = async (target) => { globalThis.openedChatUrl = target; };
  });
  await page.getByRole('button', { name: 'Открыть чат в основном браузере', exact: true }).click();
  await page.getByRole('status').filter({ hasText: 'Чат открыт в основном браузере' }).waitFor();
  assert.equal(await app.evaluate(() => globalThis.openedChatUrl), `${url}/`);
  await app.evaluate(({ shell }) => { shell.openExternal = globalThis.originalOpenExternal; });
  console.log('PASS: default-browser chat route -> validated URL -> explicit session separation');
  await page.getByLabel('JSON-конфигурация собственного чата', { exact: false }).fill(JSON.stringify({
    id: 'desktop-chat', url: `${url}/native-login`, selectors: { input: 'textarea', sendButton: 'button', response: '[data-role=assistant]' },
  }));
  await page.getByRole('button', { name: 'Открыть окно входа', exact: true }).click();
  await page.getByRole('button', { name: 'Проверить открытый чат', exact: true }).click();
  await page.getByRole('status').filter({ hasText: 'готовое поле ввода' }).waitFor({ timeout: 50000 });
  assert.deepEqual(visibleMessages, [], 'Checking readiness must not submit a message');
  const nativeConfig = await page.evaluate(async () => (await window.electronAPI.getAiConnection()).config);
  const observer = await chromium.connectOverCDP(nativeConfig.cdpUrl);
  const nativeTab = observer.contexts()[0].pages().find((tab) => tab.url() === `${url}/native-login`);
  assert.ok(nativeTab, 'Must attach to the same visible login tab');
  await page.getByRole('button', { name: 'Отправить Hello и получить ответ', exact: true }).click();
  await page.getByRole('status').filter({ hasText: 'hello-from-visible-window' }).waitFor({ timeout: 50000 });
  assert.deepEqual(visibleMessages, ['Hello'], 'The diagnostic must send exactly Hello once, without tool context');
  const discovered = await page.evaluate(async () => {
    const saved = await window.electronAPI.getAiConnection();
    return window.electronAPI.discoverAiBrowser({ ...saved.config, cdpUrl: 'http://127.0.0.1:1', tabUrl: '', tabId: '' });
  });
  assert.equal(discovered.selected.endpoint, nativeConfig.cdpUrl);
  assert.equal(discovered.selected.url, `${url}/native-login`);
  await page.getByLabel('Сообщение для проверки чата', { exact: true }).fill('second connection check');
  await page.getByRole('button', { name: 'Отправить сообщение и получить ответ', exact: true }).click();
  await page.getByRole('status').filter({ hasText: 'hello-from-visible-window' }).waitFor({ timeout: 50000 });
  await page.getByRole('button', { name: 'Работать со свёрнутым браузером', exact: true }).click();
  await page.getByRole('status').filter({ hasText: 'Браузер свёрнут' }).waitFor();
  await page.getByLabel('Сообщение для проверки чата', { exact: true }).fill('third background check');
  await page.getByRole('button', { name: 'Отправить сообщение и получить ответ', exact: true }).click();
  await page.getByRole('status').filter({ hasText: 'hello-from-visible-window' }).waitFor({ timeout: 50000 });
  assert.deepEqual(visibleMessages, ['Hello', 'second connection check', 'third background check']);
  await page.getByRole('heading', { name: 'История проверки — последние 20 ответов', exact: true }).waitFor();
  await page.evaluate(() => window.electronAPI.stopServer());
  assert.equal(nativeTab.isClosed(), false, 'Disconnecting must keep the login window open');
  await page.getByRole('button', { name: 'Проверить открытый чат', exact: true }).click();
  await page.getByRole('status').filter({ hasText: 'готовое поле ввода' }).waitFor({ timeout: 50000 });
  await page.getByRole('button', { name: 'Проверить фон без окна (1 сообщение)', exact: true }).click();
  const backgroundResult = page.getByRole('status').filter({ hasText: 'Режим без окна' }).or(page.getByRole('alert')).first();
  await backgroundResult.waitFor({ timeout: 60000 });
  assert.match(await backgroundResult.innerText(), /Режим без окна проверен/);
  assert.equal((await page.evaluate(() => window.electronAPI.getAiConnection())).config.mode, 'managed');
  assert.equal(nativeTab.isClosed(), true);
  await observer.close().catch(() => {});
  await page.getByLabel('Сообщение для проверки чата', { exact: true }).fill('Hello');
  console.log('PASS: autodiscovery -> three messages -> minimized browser -> windowless same-chat transition');
  await page.getByRole('button', { name: /Вход один раз/ }).click();
  await page.getByLabel('JSON-конфигурация собственного чата', { exact: false }).fill(JSON.stringify({
    id: 'desktop-chat', url, selectors: { input: 'textarea', sendButton: 'button', response: '[data-role=assistant]' },
  }));
  await page.getByRole('button', { name: 'Сохранить и подключить', exact: true }).click();
  await page.getByText('Модель для IDE:').waitFor({ timeout: 50000 });
  await page.getByRole('button', { name: 'Отправить Hello и получить ответ', exact: true }).click();
  await page.getByRole('status').filter({ hasText: 'desktop-browser-ok' }).waitFor({ timeout: 50000 });
  console.log('PASS: desktop managed mode -> dedicated headless profile -> chat response');

  const cdpPort = await freePort();
  external = await chromium.launchPersistentContext(path.join(temp, 'external-browser'), {
    executablePath: installed.executablePath, headless: true, args: [`--remote-debugging-port=${cdpPort}`],
  });
  const tab = external.pages()[0]; await tab.goto(`${url}/selected-chat`);
  await page.getByRole('button', { name: /Открытый браузер/ }).click();
  await page.getByLabel('Локальный CDP-адрес', { exact: true }).fill(`http://127.0.0.1:${cdpPort}`);
  await page.getByRole('button', { name: 'Найти вкладки', exact: true }).click();
  await page.getByLabel('Вкладка с выбранным чатом', { exact: true }).selectOption(tab.url());
  await page.getByRole('button', { name: 'Сохранить и подключить', exact: true }).click();
  await page.getByText('Модель для IDE:').waitFor({ timeout: 50000 });
  await page.getByRole('button', { name: 'Отправить Hello и получить ответ', exact: true }).click();
  await page.getByRole('status').filter({ hasText: 'desktop-browser-ok' }).waitFor({ timeout: 50000 });
  const persistedChat = await page.evaluate(async () => {
    const status = await window.electronAPI.getStatus();
    const token = await window.electronAPI.getApiToken();
    const response = await fetch(`http://127.0.0.1:${status.port}/v1/chat/completions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ model: 'desktop-chat', messages: [{ role: 'user', content: 'local persistence check' }] }),
    });
    return response.json();
  });
  assert.equal(persistedChat.choices?.[0]?.message?.content, 'desktop-browser-ok');
  await page.evaluate(() => window.electronAPI.stopServer());
  assert.ok(readFileSync(path.join(dataDir, 'bridge-data/state.json'), 'utf8').includes('desktop-chat'));
  assert.equal(tab.isClosed(), false);
  assert.equal(await tab.title(), '');
  console.log('PASS: desktop CDP discovery -> selected tab -> response -> tab survives disconnect');
  await page.getByRole('button', { name: /Вход один раз/ }).click();
  await page.getByLabel('JSON-конфигурация собственного чата', { exact: false }).fill(JSON.stringify({
    id: 'desktop-chat', url: `${url}/visible-only`, selectors: { input: 'textarea', sendButton: 'button', response: '[data-role=assistant]' },
  }));
  await page.getByRole('button', { name: 'Открыть окно входа', exact: true }).click();
  await page.getByRole('button', { name: 'Проверить открытый чат', exact: true }).click();
  await page.getByRole('status').filter({ hasText: 'готовое поле ввода' }).waitFor({ timeout: 50000 });
  const beforeFailedMode = visibleMessages.length;
  await page.getByRole('button', { name: 'Проверить фон без окна (1 сообщение)', exact: true }).click();
  await page.getByRole('status').filter({ hasText: 'Режим без окна не прошёл' }).waitFor({ timeout: 60000 });
  assert.equal(visibleMessages.length, beforeFailedMode, 'A refused headless connection must not submit or retry a message');
  await page.getByLabel('Сообщение для проверки чата', { exact: true }).fill('visible fallback check');
  await page.getByRole('button', { name: 'Отправить сообщение и получить ответ', exact: true }).click();
  await page.getByRole('status').filter({ hasText: 'hello-from-visible-window' }).waitFor({ timeout: 50000 });
  const fallbackConfig = await page.evaluate(async () => (await window.electronAPI.getAiConnection()).config);
  const fallbackObserver = await chromium.connectOverCDP(fallbackConfig.cdpUrl);
  await page.evaluate(() => window.electronAPI.stopServer());
  await fallbackObserver.contexts()[0].pages().find((tab) => tab.url() === `${url}/visible-only`).close();
  await fallbackObserver.close();
  await page.waitForFunction(async () => !(await window.electronAPI.getAiConnection()).loginOpen, null, { timeout: 20000 });
  assert.equal(tab.isClosed(), false, 'Background mode must not close an unrelated browser');
  console.log('PASS: headless refusal -> same chat restored minimized -> next message succeeds without a replay');
  await page.getByRole('button', { name: /Вход один раз/ }).click();
  await page.getByLabel('JSON-конфигурация собственного чата', { exact: false }).fill(JSON.stringify({
    id: 'desktop-chat', url, selectors: { input: '#unavailable-chat-input', sendButton: 'button', response: '[data-role=assistant]' },
  }));
  await page.getByRole('button', { name: 'Сохранить и подключить', exact: true }).click();
  const failure = page.getByRole('alert').filter({ hasText: 'input field' });
  await failure.waitFor({ timeout: 35000 });
  assert.ok(!(await failure.innerText()).includes('Connection timed out'));
  console.log('PASS: unavailable chat reports its readiness error instead of a generic sign-in timeout');
  await page.getByRole('heading', { name: 'Подключить ИИ', exact: true }).scrollIntoViewIfNeeded();
  mkdirSync(path.join(root, 'tmp'), { recursive: true });
  await page.screenshot({ path: path.join(root, 'tmp/connection-methods.png'), fullPage: true });
} catch (error) {
  console.error('Desktop logs:', appOutput);
  if (app) {
    const pages = app.windows();
    if (pages[0]) {
      console.error('UI failure:', await pages[0].locator('body').innerText().catch(() => 'unavailable'));
      mkdirSync(path.join(root, 'tmp'), { recursive: true });
      await pages[0].screenshot({ path: path.join(root, 'tmp/connection-failure.png'), fullPage: true }).catch(() => {});
    }
  }
  throw error;
} finally {
  if (app) await app.close();
  if (external) await external.close();
  fixture.closeAllConnections(); await new Promise((resolve) => fixture.close(resolve));
  rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

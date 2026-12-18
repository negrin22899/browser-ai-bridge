// Regression: HTTP health must be available before browser navigation completes.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectInstalledBrowsers } from '@bab/playwright-provider';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const temp = mkdtempSync(path.join(tmpdir(), 'bab-startup-'));
const token = 'startup-local-test';
let response;
let child;
let output = '';
const fixture = createServer((_req, res) => { response = res; });
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, timeout = 30000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const result = await check();
    if (result) return result;
    await delay(100);
  }
  throw new Error('Startup regression timeout: ' + output.slice(-1500));
}
try {
  fixture.listen(0, '127.0.0.1'); await once(fixture, 'listening');
  const probe = createServer(); probe.listen(0, '127.0.0.1'); await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const config = path.join(temp, 'chat.json');
  const workspace = path.join(temp, 'workspace'); mkdirSync(workspace);
  writeFileSync(config, JSON.stringify({ id: 'slow-chat', url: `http://127.0.0.1:${fixture.address().port}`,
    selectors: { input: ['#missing-primary', 'textarea'], sendButton: 'button', response: '#answer' } }));
  const env = { ...process.env, BAB_DATA_DIR: path.join(temp, 'data'), BAB_API_TOKEN: token };
  delete env.ELECTRON_RUN_AS_NODE;
  child = spawn(process.execPath, [path.join(root, 'apps/cli/dist/index.js'), 'serve',
    '--connection', 'managed', '--site-config', config, '--browser', detectInstalledBrowsers()[0].id,
    '--profile-dir', path.join(temp, 'profile'), '--headless', '--workspace', workspace, '--port', String(port)],
  { cwd: root, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (data) => { output = (output + data).slice(-6000); });
  child.on('error', (error) => { output += error.message; });
  const health = async () => {
    try { return await (await fetch(`http://127.0.0.1:${port}/health`, {
      headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(1000),
    })).json(); } catch { return null; }
  };
  const starting = await until(async () => {
    const status = await health();
    return status?.providers?.['slow-chat']?.details?.status === 'connecting' && status;
  });
  assert.equal(starting.providers['slow-chat'].healthy, false);
  console.log('PASS: HTTP health responds while browser connection is still pending');
  await until(() => response);
  response.writeHead(200, { 'Content-Type': 'text/html' });
  response.end('<!doctype html><textarea></textarea><button>Send</button><div id="answer"></div>');
  const released = Date.now();
  await until(async () => (await health())?.providers?.['slow-chat']?.healthy);
  assert.ok(Date.now() - released < 4500, 'Missing primary selector must not delay a ready fallback by five seconds');
  console.log('PASS: delayed chat becomes healthy using fallback input without serial selector waits');
} finally {
  if (child && child.exitCode === null) {
    const exited = once(child, 'exit');
    child.send({ type: 'shutdown' });
    await Promise.race([exited, delay(8000)]);
    if (child.exitCode === null) child.kill();
  }
  fixture.closeAllConnections(); await new Promise((resolve) => fixture.close(resolve));
  rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

const { spawn, spawnSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const root = path.join(__dirname, '..');
const children = [];
let stopping = false;
function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const child of children) {
    if (!child.pid) continue;
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        windowsHide: true, stdio: 'ignore',
      });
    } else {
      try { process.kill(-child.pid, 'SIGTERM'); } catch { /* already exited */ }
    }
  }
  process.exit(code);
}

function start(args, env, cwd = root) {
  const child = spawn(process.execPath, args, {
    cwd, env, stdio: 'inherit', windowsHide: true,
    detached: process.platform !== 'win32',
  });
  children.push(child);
  child.on('error', (error) => { console.error(error.message); stop(1); });
  child.on('exit', (code) => stop(code ?? 1));
}

async function main() {
  const cli = path.join(root, 'apps/cli/dist/index.js');
  if (!fs.existsSync(cli)) throw new Error('Build the project first: npm run build');
  let token = process.env.BAB_API_TOKEN;
  if (!token) {
    try {
      token = fs.readFileSync(path.join(os.homedir(), '.browser-ai-bridge/api-token'), 'utf8').trim();
    } catch { /* a fresh installation */ }
  }
  token ||= `bab_${randomBytes(32).toString('base64url')}`;
  const env = { ...process.env, BAB_API_TOKEN: token, VITE_BAB_TOKEN: token };
  const args = process.argv.slice(2);
  start([cli, 'serve', ...args], env);
  const portIndex = args.findIndex((arg) => arg === '--port' || arg === '-p');
  const port = portIndex >= 0 ? args[portIndex + 1]
    : (args.find((arg) => arg.startsWith('--port='))?.slice(7) ?? '3000');
  const baseUrl = `http://127.0.0.1:${port}`;
  let ready = false;
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${baseUrl}/health`, {
        headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(1000),
      });
      if (response.ok) { ready = true; break; }
    } catch { /* server is starting */ }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  if (!ready) throw new Error('API did not become ready within 60 seconds');
  start([path.join(root, 'node_modules/vite/bin/vite.js'), '--host', '127.0.0.1'], {
    ...env, VITE_API_URL: baseUrl,
  }, path.join(root, 'apps/dashboard'));
  console.log(`API: ${baseUrl}\nDashboard: http://127.0.0.1:5173\nPress Ctrl+C to stop`);
}

process.on('SIGINT', () => stop());
process.on('SIGTERM', () => stop());
main().catch((error) => { console.error(error.message); stop(1); });

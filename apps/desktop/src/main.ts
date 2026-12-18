import {
  app,
  BrowserWindow,
  ipcMain,
  shell,
  Tray,
  Menu,
  nativeImage,
  dialog,
  clipboard,
  globalShortcut,
  Notification,
  session,
  Session,
  safeStorage,
} from 'electron';
import path from 'path';
import fs from 'fs';
import http from 'http';
import { randomBytes } from 'crypto';
import { execSync, execFileSync, spawn, ChildProcess } from 'child_process';
import { pathToFileURL } from 'url';
import { normalizeConnection, connectionArgs, localCdpUrl, type AiConnection } from './ai-connection';
import { discoverBrowserChats, selectDiscoveredChat, type DiscoveredChat } from './browser-discovery';

// Isolated/portable profiles also let us test the packaged binary without touching user settings.
const requestedDataDir = app.commandLine.getSwitchValue('user-data-dir');
if (requestedDataDir) {
  fs.mkdirSync(path.resolve(requestedDataDir), { recursive: true });
  app.setPath('userData', path.resolve(requestedDataDir));
}

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let serverProcess: ChildProcess | null = null;
let uiServer: http.Server | null = null;
let uiServerPort = 0;
let isQuitting = false;
let signInWindow: BrowserWindow | null = null;
let apiToken: string | null = null;
let connectionLoginProcess: ChildProcess | null = null;
let upstreamKeyInMemory: { value: string; scope: string } | null = null;
let connectionLoginError = '';
let loginBrowser: { config: AiConnection; endpoint: string } | null = null;
let loginProbeAttempt: AbortController | null = null;
let backgroundAttempt: AbortController | null = null;

function usesLoginBrowser(config: AiConnection): boolean {
  return !!connectionLoginProcess && !!loginBrowser && config.mode === 'cdp'
    && config.cdpUrl === loginBrowser.endpoint && config.provider === loginBrowser.config.provider
    && config.browser === loginBrowser.config.browser && config.customSiteJson === loginBrowser.config.customSiteJson;
}
let startPromise: Promise<any> | null = null;
let stopPromise: Promise<{ success: boolean }> | null = null;
let connectionAttempt: AbortController | null = null;

/** Persisted Google auth cookies shared with Playwright. */
function authCookiesPath(): string {
  return path.join(
    process.env.HOME || process.env.USERPROFILE || '',
    '.browser-ai-bridge',
    'auth-cookies.json'
  );
}

function saveAuthCookies(cookies: any[]): void {
  try {
    const dir = path.dirname(authCookiesPath());
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(authCookiesPath(), JSON.stringify(cookies, null, 2), 'utf-8');
    console.log('[auth] Saved', cookies.length, 'cookies for Playwright');
  } catch (e) {
    console.error('[auth] Failed to save cookies:', e);
  }
}

function loadAuthCookies(): any[] {
  try {
    const p = authCookiesPath();
    if (!fs.existsSync(p)) return [];
    return JSON.parse(fs.readFileSync(p, 'utf-8'));
  } catch {
    return [];
  }
}

function getSignInSession(): Session {
  return session.fromPartition('persist:bab-auth');
}

// ─── API token ───────────────────────────────────────────────────
//
// The Bridge requires `Authorization: Bearer <token>` on every non-public
// route. The desktop app owns the token: it is kept encrypted at rest
// (DPAPI on Windows, Keychain on macOS, libsecret on Linux) and handed to the
// CLI child process through the environment, never through argv or the URL.

function sharedTokenFilePath(): string {
  return path.join(
    process.env.HOME || process.env.USERPROFILE || '',
    '.browser-ai-bridge',
    'api-token'
  );
}

function encryptedTokenPath(): string {
  return path.join(app.getPath('userData'), 'api-token.enc');
}

function canEncryptToken(): boolean {
  try {
    return safeStorage.isEncryptionAvailable();
  } catch {
    return false;
  }
}

function persistEncryptedToken(token: string): void {
  try {
    const file = encryptedTokenPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, safeStorage.encryptString(token), { mode: 0o600 });
  } catch (err) {
    console.warn('[auth] Could not store the encrypted token:', err);
  }
}

function persistPlainToken(token: string): void {
  try {
    const file = sharedTokenFilePath();
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, token, { encoding: 'utf-8', mode: 0o600 });
  } catch (err) {
    console.warn('[auth] Could not persist the API token:', err);
  }
}

/**
 * Resolve the API token for this install: encrypted copy → existing CLI token
 * file → freshly generated. The value is never logged.
 */
function getApiToken(): string {
  if (apiToken) return apiToken;

  const encrypt = canEncryptToken();

  if (encrypt) {
    try {
      const file = encryptedTokenPath();
      if (fs.existsSync(file)) {
        const decrypted = safeStorage.decryptString(fs.readFileSync(file));
        if (decrypted && decrypted.trim()) {
          apiToken = decrypted.trim();
          return apiToken;
        }
      }
    } catch (err) {
      console.warn('[auth] Stored token could not be decrypted, generating a new one');
    }
  }

  // Reuse a token created by `bab serve` so CLI and desktop clients agree.
  try {
    const shared = sharedTokenFilePath();
    if (fs.existsSync(shared)) {
      const existing = fs.readFileSync(shared, 'utf-8').trim();
      if (existing) {
        apiToken = existing;
        if (encrypt) persistEncryptedToken(existing);
        return apiToken;
      }
    }
  } catch {
    // Fall through to generating a new token.
  }

  apiToken = `bab_${randomBytes(32).toString('base64url')}`;
  if (encrypt) persistEncryptedToken(apiToken);
  else persistPlainToken(apiToken);
  return apiToken;
}

/** Only this app's renderer may read the token. */
function isTrustedRenderer(event: Electron.IpcMainInvokeEvent): boolean {
  try {
    if (mainWindow && !mainWindow.isDestroyed() && event.sender !== mainWindow.webContents) {
      return false;
    }
    const frameUrl = event.senderFrame?.url ?? '';
    if (!frameUrl) return false;
    if (uiServerPort > 0 && frameUrl.startsWith(`http://127.0.0.1:${uiServerPort}`)) return true;
    if (process.env.NODE_ENV === 'development' && frameUrl.startsWith('http://localhost:5173')) {
      return true;
    }
    return frameUrl.startsWith('file://');
  } catch {
    return false;
  }
}

// App state
const state = {
  serverRunning: false,
  connected: false,
  provider: null as any,
  port: 3000,
  site: null as string | null,
  serverError: null as string | null,
  updateChannel: (process.env.BAB_UPDATE_CHANNEL ?? 'stable') as 'stable' | 'beta',
};

// ─── Platform helpers ────────────────────────────────────────────

function getChromeUserDataDir(): string {
  switch (process.platform) {
    case 'win32':
      return path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'User Data');
    case 'darwin':
      return path.join(process.env.HOME || '', 'Library', 'Application Support', 'Google', 'Chrome');
    case 'linux':
      return path.join(process.env.HOME || '', '.config', 'google-chrome');
    default:
      return '';
  }
}

/**
 * App-managed Chrome profile. Login window and the Playwright session share
 * it, so signing in once is enough and the everyday browser can stay closed.
 */
function getAppChromeProfileDir(): string {
  return path.join(process.env.HOME || process.env.USERPROFILE || '', '.browser-ai-bridge', 'chrome-profile');
}

function getChromeExecutablePath(): string {
  switch (process.platform) {
    case 'win32':
      return 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
    case 'darwin':
      return '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    case 'linux':
      return '/usr/bin/google-chrome';
    default:
      return '';
  }
}

function isChromeInstalled(): boolean {
  return fs.existsSync(getChromeExecutablePath());
}

function isNodeInstalled(): boolean {
  try {
    execSync('node --version', { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function getAppPath(): string {
  if (app.isPackaged) return process.resourcesPath;
  return path.join(__dirname, '..');
}

function getCliPath(): string {
  if (app.isPackaged) {
    // extraResources maps ../../apps/cli/dist → <resources>/cli
    return path.join(process.resourcesPath, 'runtime', 'node_modules', '@bab', 'cli', 'dist', 'index.js');
  }
  // Dev: apps/desktop/dist → ../cli/dist/index.js
  return path.join(getAppPath(), '..', 'cli', 'dist', 'index.js');
}

function getDashboardDir(): string | null {
  const candidates = [
    path.join(process.resourcesPath, 'dashboard'),
    path.join(getAppPath(), '..', 'dashboard', 'dist'),
    path.join(getAppPath(), 'dashboard'),
  ];
  return candidates.find((p) => fs.existsSync(path.join(p, 'index.html'))) ?? null;
}

/**
 * Serve the dashboard over 127.0.0.1. Vite emits ES modules, and Chromium
 * always fetches module scripts with CORS — which fails on the opaque file://
 * origin, leaving the window stuck on its backgroundColor. A tiny local HTTP
 * server avoids that entirely.
 */
function startUiServer(rootDir: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const mime: Record<string, string> = {
      '.html': 'text/html; charset=utf-8',
      '.js': 'text/javascript; charset=utf-8',
      '.mjs': 'text/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.json': 'application/json; charset=utf-8',
      '.svg': 'image/svg+xml',
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.webp': 'image/webp',
      '.ico': 'image/x-icon',
      '.woff': 'font/woff',
      '.woff2': 'font/woff2',
      '.map': 'application/json; charset=utf-8',
      '.webmanifest': 'application/manifest+json',
    };

    const server = http.createServer((req, res) => {
      try {
        const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
        let filePath = path.join(rootDir, urlPath === '/' ? 'index.html' : urlPath);
        const relativePath = path.relative(rootDir, filePath);
        if (relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
          res.writeHead(403).end('Forbidden');
          return;
        }
        if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
          filePath = path.join(rootDir, 'index.html');
        }
        const ext = path.extname(filePath).toLowerCase();
        res.writeHead(200, {
          'Content-Type': mime[ext] || 'application/octet-stream',
          'Cache-Control': 'no-cache',
          'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self' http://127.0.0.1:* http://localhost:*; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
          'X-Content-Type-Options': 'nosniff',
        });
        fs.createReadStream(filePath).pipe(res);
      } catch {
        res.writeHead(500).end('Internal error');
      }
    });

    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      if (!port) {
        reject(new Error('UI server failed to bind a port'));
        return;
      }
      uiServer = server;
      uiServerPort = port;
      resolve(`http://127.0.0.1:${port}/index.html`);
    });
  });
}

function stopUiServer(): void {
  try {
    uiServer?.close();
  } catch {
    // ignore
  }
  uiServer = null;
  uiServerPort = 0;
}

// ─── Settings store (used by the dashboard via IPC) ─────────────

const settingsPath = path.join(app.getPath('userData'), 'settings.json');

function loadSettings(): any {
  try {
    if (fs.existsSync(settingsPath)) {
      return JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
    }
  } catch (e) {
    console.error('Failed to load settings:', e);
  }
  return null;
}

function saveSettings(settings: any): boolean {
  try {
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    const temporary = `${settingsPath}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(settings, null, 2), { mode: 0o600 });
    fs.renameSync(temporary, settingsPath);
    return true;
  } catch (e) {
    console.error('Failed to save settings:', e);
    return false;
  }
}

function customConnectionFile(): string { return path.join(app.getPath('userData'), 'custom-chat.json'); }
function connectionProfileDir(config: AiConnection): string {
  const id = config.provider === 'custom' ? JSON.parse(config.customSiteJson).id : config.provider;
  if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9_-]*$/.test(id)) throw new Error('Invalid chat profile id');
  return path.join(app.getPath('userData'), 'ai-profiles', config.browser, id);
}
function upstreamScope(config: AiConnection): string {
  return `${config.format}|${config.baseUrl.replace(/\/$/, '')}`;
}
function readUpstreamKey(config?: AiConnection): string {
  const selected = config ?? loadSettings()?.connection;
  if (!selected || selected.mode !== 'api') return '';
  let stored = upstreamKeyInMemory;
  try {
    if (!stored && canEncryptToken()) stored = JSON.parse(safeStorage.decryptString(fs.readFileSync(path.join(app.getPath('userData'), 'upstream-key.enc'))));
  } catch { /* no key saved */ }
  return stored?.scope === upstreamScope(selected) ? stored.value : '';
}
function storeUpstreamKey(value: string, config: AiConnection): void {
  const file = path.join(app.getPath('userData'), 'upstream-key.enc');
  const stored = value ? { value, scope: upstreamScope(config) } : null;
  if (value && canEncryptToken()) {
    fs.writeFileSync(file, safeStorage.encryptString(JSON.stringify(stored)), { mode: 0o600 });
  } else if (fs.existsSync(file)) fs.unlinkSync(file);
  upstreamKeyInMemory = stored;
}
function prepareConnection(input: Partial<AiConnection>): AiConnection {
  const config = normalizeConnection(input);
  if (config.mode !== 'api' && config.provider === 'custom') {
    const file = customConnectionFile();
    fs.writeFileSync(file, config.customSiteJson, { mode: 0o600 });
    require(path.join(path.dirname(getCliPath()), 'custom-site.js')).loadCustomSite(file);
  }
  return config;
}

function runtimeSettings(settings: any): { workspace: string } {
  const defaultWorkspace = path.join(app.getPath('userData'), 'workspace');
  if (!settings.tools?.workingDirectory) fs.mkdirSync(defaultWorkspace, { recursive: true });
  const normalized = require(path.join(path.dirname(getCliPath()), 'runtime-config.js')).resolveRuntimeConfig({
    settings, workspace: settings.tools?.workingDirectory || defaultWorkspace, allow: [],
  });
  return { workspace: normalized.workingDirectory };
}

async function closeChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      try {
        if (process.platform === 'win32' && child.pid) execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        else child.kill('SIGKILL');
      } catch { /* already exited */ }
      resolve();
    }, 5000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
    if (child.connected) child.send({ type: 'shutdown' }, () => {});
    else child.kill('SIGTERM');
  });
}

function broadcastServerStatus(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send('server-status', {
    running: state.serverRunning,
    port: state.port,
    site: state.site,
    error: state.serverError,
  });
}

function loadBrowserDetector(): any {
  const candidates = app.isPackaged
    ? [
        path.join(process.resourcesPath, 'runtime', 'node_modules', '@bab', 'playwright-provider', 'dist', 'browsers.js'),
        path.join(process.resourcesPath, 'node_modules', '@bab', 'playwright-provider', 'dist', 'browsers.js'),
        path.join(process.resourcesPath, 'packages', 'playwright-provider', 'dist', 'browsers.js'),
      ]
    : [path.join(__dirname, '..', '..', '..', 'packages', 'playwright-provider', 'dist', 'browsers.js')];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      try {
        return require(p);
      } catch (err) {
        console.error('[browsers] Failed to load detector at', p, err);
      }
    }
  }
  return null;
}

function connectionSiteUrl(config: AiConnection): string {
  return config.provider === 'custom' ? JSON.parse(config.customSiteJson).url : PROVIDER_URLS[config.provider];
}

async function findChatTabs(config: AiConnection, signal?: AbortSignal): Promise<DiscoveredChat[]> {
  const profiles = (loadBrowserDetector()?.listAllBrowsers() ?? []).filter((browser: any) => browser.installed)
    .map((browser: any) => browser.userDataDir);
  profiles.push(connectionProfileDir(config));
  const root = path.join(app.getPath('userData'), 'ai-profiles');
  try {
    for (const browser of fs.readdirSync(root, { withFileTypes: true }).filter((item) => item.isDirectory()).slice(0, 8)) {
      const dir = path.join(root, browser.name);
      for (const profile of fs.readdirSync(dir, { withFileTypes: true }).filter((item) => item.isDirectory()).slice(0, 20)) {
        profiles.push(path.join(dir, profile.name));
      }
    }
  } catch { /* no managed profiles yet */ }
  return discoverBrowserChats({ profileDirs: profiles, siteUrl: connectionSiteUrl(config), signal,
    endpoints: [loginBrowser?.endpoint, config.cdpUrl, loadSettings()?.connection?.cdpUrl,
      'http://127.0.0.1:9222', 'http://127.0.0.1:9223'].filter(Boolean) as string[] });
}

async function resolveChatConnection(config: AiConnection, signal?: AbortSignal): Promise<AiConnection> {
  const chats = await findChatTabs(config, signal);
  const selected = selectDiscoveredChat(chats, config);
  if (!selected) throw new Error(chats.length
    ? 'Найдено несколько вкладок чата. Выберите нужную вкладку, чтобы не отправить сообщение в другой разговор.'
    : 'Доступный чат не найден. Откройте окно чата из приложения или включите локальный CDP в выбранном браузере.');
  return { ...config, mode: 'cdp', cdpUrl: selected.endpoint, tabUrl: selected.url, tabId: selected.id };
}

// ─── Notifications ───────────────────────────────────────────────

function notify(title: string, body: string): void {
  try {
    if (!Notification.isSupported()) return;
    const iconPath = path.join(__dirname, '../build/icon.png');
    const notification = new Notification({
      title,
      body,
      icon: fs.existsSync(iconPath) ? iconPath : undefined,
    });
    notification.on('click', () => {
      mainWindow?.show();
      mainWindow?.focus();
    });
    notification.show();
  } catch (error) {
    console.error('Notification failed:', error);
  }
}

// ─── Global hotkeys ──────────────────────────────────────────────

function registerHotkeys(): void {
  // Toggle the main window.
  globalShortcut.register('CommandOrControl+Shift+B', () => {
    if (!mainWindow) return;
    if (mainWindow.isVisible()) mainWindow.hide();
    else {
      mainWindow.show();
      mainWindow.focus();
    }
  });

  // Toggle the local API server.
  globalShortcut.register('CommandOrControl+Shift+S', () => {
    if (state.serverRunning) stopServer();
    else startServer();
  });
}

function unregisterHotkeys(): void {
  globalShortcut.unregisterAll();
}

// ─── Window ──────────────────────────────────────────────────────

function showLoadError(message: string): void {
  const safe = message.replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' })[c]!);
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Browser AI Bridge</title>
<style>
  body { margin:0; min-height:100vh; display:flex; align-items:center; justify-content:center;
         font-family: system-ui, sans-serif; background:#1a1a2e; color:#eee; padding:32px; }
  .box { max-width:520px; background:#252542; border:1px solid #3d3d66; border-radius:12px; padding:24px; }
  h1 { margin:0 0 12px; font-size:18px; color:#c4b5fd; }
  p { margin:0 0 8px; line-height:1.5; color:#c8c8e0; font-size:14px; word-break:break-word; }
</style></head><body><div class="box">
<h1>Не удалось загрузить интерфейс</h1>
<p>${safe}</p>
<p>Попробуй переустановить приложение или запустить: <code>npm run build</code></p>
</div></body></html>`;
  const tmp = path.join(app.getPath('temp'), 'bab-load-error.html');
  try {
    fs.writeFileSync(tmp, html, 'utf-8');
    mainWindow?.loadFile(tmp).catch(() => {});
  } catch {
    // last resort
  }
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 1024,
    minHeight: 700,
    title: 'Browser AI Bridge',
    icon: path.join(__dirname, '../build/icon.png'),
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.js'),
    },
    show: false,
    backgroundColor: '#1a1a2e',
    frame: false,
    titleBarStyle: 'hidden',
    titleBarOverlay: false,
  });

  if (process.env.NODE_ENV === 'development') {
    mainWindow.loadURL('http://localhost:5173');
    mainWindow.webContents.openDevTools();
  } else {
    const dashboardDir = getDashboardDir();
    if (!dashboardDir) {
      console.error('[window] Dashboard not found in resources');
      showLoadError('Dashboard UI files not found in resources.');
    } else {
      startUiServer(dashboardDir)
        .then((url) => {
          console.log('[window] Serving dashboard at', url, 'from', dashboardDir);
          return mainWindow!.loadURL(url);
        })
        .catch((err) => {
          console.error('[window] UI server / load failed:', err);
          // No file:// fallback: the API now rejects opaque (`null`) origins, so a
          // dashboard loaded from file:// would render but every request would be
          // refused. Report the real problem instead of a half-working window.
          showLoadError(`Local UI server failed to start: ${String(err)}`);
        });
    }
  }

  mainWindow.webContents.on('did-fail-load', (_e, code, desc, url) => {
    console.error('[window] did-fail-load', code, desc, url);
    if (code === -3) return; // aborted (redirect / navigation cancel)
    if (url.startsWith('data:') || url.endsWith('bab-load-error.html')) return;
    showLoadError(`${desc} (${code}) while loading ${url}`);
  });

  mainWindow.webContents.on('console-message', (_e, level, message, line, sourceId) => {
    const tag = level >= 2 ? 'error' : level === 1 ? 'warn' : 'info';
    console.log(`[renderer:${tag}] ${message} (${sourceId}:${line})`);
  });

  // Prevent close — minimize to tray instead
  mainWindow.on('close', (e) => {
    if (!isQuitting) {
      e.preventDefault();
      mainWindow?.hide();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  mainWindow.once('ready-to-show', () => {
    mainWindow?.show();
    mainWindow?.webContents.send('app-status', {
      chromeInstalled: isChromeInstalled(),
      nodeInstalled: isNodeInstalled(),
      serverRunning: state.serverRunning,
      connected: state.connected,
    });
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }: { url: string }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.on('maximize', () => {
    mainWindow?.webContents.send('window-maximized', true);
  });
  mainWindow.on('unmaximize', () => {
    mainWindow?.webContents.send('window-maximized', false);
  });
}

// ─── Tray ────────────────────────────────────────────────────────

function buildTrayMenu(): Electron.Menu {
  return Menu.buildFromTemplate([
    { label: 'Show Window', click: () => mainWindow?.show() },
    { type: 'separator' },
    { label: state.serverRunning ? 'Server: Running' : 'Server: Stopped', enabled: false },
    {
      label: state.serverRunning ? 'Stop Server' : 'Start Server',
      click: () => (state.serverRunning ? stopServer() : startServer()),
    },
    { type: 'separator' },
    {
      label: 'Copy API URL',
      click: () => clipboard.writeText(`http://localhost:${state.port}/v1/chat/completions`),
    },
    {
      label: 'Copy API Token',
      click: () => {
        try {
          clipboard.writeText(getApiToken());
          notify('Browser AI Bridge', 'API token copied to the clipboard');
        } catch {
          // Ignore clipboard failures (headless session).
        }
      },
    },
    {
      label: 'Copy Models List',
      click: () => clipboard.writeText('google-ai, gemini, chatgpt, claude, deepseek'),
    },
    { type: 'separator' },
    {
      label: 'Quit',
      click: () => { isQuitting = true; app.quit(); },
    },
  ]);
}

function createTray(): void {
  const iconPath = path.join(__dirname, '../build/icon.png');
  if (!fs.existsSync(iconPath)) return;

  const icon = nativeImage.createFromPath(iconPath);
  tray = new Tray(icon.resize({ width: 16, height: 16 }));
  tray.setToolTip(`Browser AI Bridge — v${app.getVersion()}`);
  tray.setContextMenu(buildTrayMenu());
  tray.on('click', () => {
    mainWindow?.show();
    mainWindow?.focus();
  });
}

function updateTray(): void {
  if (!tray) return;
  tray.setContextMenu(buildTrayMenu());
}

// ─── Server ──────────────────────────────────────────────────────

function startServer(port?: number): Promise<{ success: boolean; error?: string; port?: number; site?: string }> {
  if (startPromise) return startPromise;
  startPromise = launchServer(port).finally(() => { startPromise = null; });
  return startPromise;
}

async function launchServer(port?: number): Promise<{ success: boolean; error?: string; port?: number; site?: string }> {
  if (stopPromise) await stopPromise;
  if (state.serverRunning) return { success: true, port: state.port, site: state.site ?? undefined };

  try {
    const cliPath = getCliPath();
    if (!fs.existsSync(cliPath)) {
      const error = 'CLI entry not found. Please build the project first.';
      console.error('[server]', error);
      state.serverError = error;
      broadcastServerStatus();
      return { success: false, error };
    }

    // Honour the dashboard settings (provider, browser, headless, profile).
    const settings = loadSettings() || {};
    const { workspace } = runtimeSettings(settings);
    const general = settings.general || {};
    const browserSettings = settings.browser || {};
    const chosenPort = port || general.serverPort || settings.serverPort || 3000;
    if (!Number.isInteger(chosenPort) || chosenPort < 1 || chosenPort > 65535) throw new Error('Port must be between 1 and 65535');
    const site = settings.provider || 'google-ai';
    // Automation browser is ALWAYS hidden — the user only wants the result,
    // not a Chrome window. Login happens in the compact OAuth popup.
    const headless = true;
    const useProfile = browserSettings.useExistingProfile ?? settings.useExistingProfile ?? true;
    const browser =
      (typeof settings.browser === 'string' ? settings.browser : browserSettings.id) || 'chrome';

    let args = [
      cliPath,
      'serve',
      '--port', String(chosenPort),
      '--host', '127.0.0.1',
      '--site', site,
      '--browser', browser,
      headless ? '--headless' : '--no-headless',
      useProfile ? '--profile' : '--no-profile',
      '--profile-dir', getAppChromeProfileDir(),
    ];
    let connection = settings.connection ? normalizeConnection(settings.connection) : null;
    if (connection?.mode === 'cdp') {
      connection = await resolveChatConnection(connection);
      settings.connection = connection;
      saveSettings(settings);
    }
    if (connection) {
      if (connectionLoginProcess && !usesLoginBrowser(connection)) throw new Error('Use the open-chat check, or close the sign-in window before background mode');
      if (connection.mode === 'api' && !connection.noKey && !readUpstreamKey(connection)) {
        throw new Error('Enter an API key for this server, or enable keyless mode for a compatible local server');
      }
      args = [cliPath, 'serve', '--port', String(chosenPort), '--host', '127.0.0.1',
        ...connectionArgs(connection, connectionProfileDir(connection), customConnectionFile())];
    }
    args.push('--workspace', workspace, '--settings-file', settingsPath);

    // Run the CLI with Electron's bundled Node runtime (ELECTRON_RUN_AS_NODE),
    // so a separately installed Node is NOT required by end users.
    // The token goes through the environment: it must not appear in argv
    // (visible in process lists) or in the API URL.
    const token = getApiToken();
    console.log('[server] Spawning:', process.execPath, args.join(' '));
    serverProcess = spawn(process.execPath, args, {
      cwd: workspace,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', BAB_API_TOKEN: token,
        BAB_DATA_DIR: path.join(app.getPath('userData'), 'bridge-data'),
        BAB_UPSTREAM_API_KEY: connection?.mode === 'api' ? readUpstreamKey(connection) : '' },
      windowsHide: true,
    });
    const startedProcess = serverProcess;

    state.serverError = null;
    state.port = chosenPort;
    state.site = connection?.mode === 'api' ? `api-${connection.format}`
      : connection?.provider === 'custom' ? JSON.parse(connection.customSiteJson).id : connection?.provider ?? site;

    const READY_RE = /running at http:\/\/(?:localhost|127\.0\.0\.1):(\d+)/i;

    serverProcess.stdout?.on('data', (data: Buffer) => {
      if (serverProcess !== startedProcess) return;
      const text = data.toString();
      process.stdout.write(`[bab-server] ${text}`);
      const match = text.match(READY_RE);
      if (match && !state.serverRunning) {
        state.serverRunning = true;
        state.port = parseInt(match[1], 10) || chosenPort;
        broadcastServerStatus();
        updateTray();
        notify('Browser AI Bridge', `Server running at http://localhost:${state.port}`);
      }
    });

    serverProcess.stderr?.on('data', (data: Buffer) => {
      process.stderr.write(`[bab-server] ${data.toString()}`);
    });

    serverProcess.on('close', (code: number | null) => {
      if (serverProcess !== startedProcess) return;
      console.log(`[server] Exited (code=${code})`);
      const wasRunning = state.serverRunning;
      state.serverRunning = false;
      serverProcess = null;
      if (code !== 0 && code !== null) {
        state.serverError = `Server exited with code ${code}`;
      }
      if (wasRunning || state.serverError) {
        broadcastServerStatus();
        updateTray();
      }
    });

    serverProcess.on('error', (err: Error) => {
      if (serverProcess !== startedProcess) return;
      console.error('[server] Spawn error:', err);
      state.serverError = err.message;
      state.serverRunning = false;
      serverProcess = null;
      broadcastServerStatus();
      updateTray();
    });

    return { success: true, port: chosenPort, site };
  } catch (error: any) {
    return { success: false, error: error.message };
  }
}

function stopServer(): Promise<{ success: boolean }> {
  if (stopPromise) return stopPromise;
  stopPromise = (async () => {
    const child = serverProcess;
    if (child) await closeChild(child);
    if (serverProcess === child) serverProcess = null;
    state.serverRunning = false;
    broadcastServerStatus(); updateTray();
    return { success: true };
  })().finally(() => { stopPromise = null; });
  return stopPromise;
}

// ─── IPC: Window Controls ────────────────────────────────────────

ipcMain.on('window-minimize', () => mainWindow?.minimize());
ipcMain.on('window-maximize', () => {
  if (mainWindow?.isMaximized()) mainWindow.unmaximize();
  else mainWindow?.maximize();
});
ipcMain.on('window-close', () => mainWindow?.close());
ipcMain.handle('window-is-maximized', () => mainWindow?.isMaximized() ?? false);
ipcMain.on('minimize-to-tray', () => mainWindow?.hide());

// ─── IPC: Server ─────────────────────────────────────────────────

ipcMain.handle('start-server', async (_e: any, port: number) => await startServer(port));
ipcMain.handle('stop-server', async () => stopServer());

// The dashboard needs the token to call the API. Only our own renderer gets it.
ipcMain.handle('get-api-token', (event) => {
  if (!isTrustedRenderer(event)) return null;
  try {
    return getApiToken();
  } catch {
    return null;
  }
});
ipcMain.handle('get-status', async () => {
  // Probe the API as the source of truth — process state can lie after a
  // crash-restart race (UI showed "Stopped" while :3000 was answering).
  let reachable = false;
  try {
    const res = await fetch(`http://127.0.0.1:${state.port}/health`, {
      signal: AbortSignal.timeout(800),
    });
    reachable = res.ok;
  } catch {
    reachable = false;
  }
  if (reachable && !state.serverRunning) {
    state.serverRunning = true;
    broadcastServerStatus();
  }
  return {
    chromeInstalled: isChromeInstalled(),
    nodeInstalled: isNodeInstalled(),
    serverRunning: reachable || state.serverRunning,
    connected: state.connected,
    port: state.port,
    site: state.site,
    version: app.getVersion(),
  };
});
ipcMain.handle('open-chrome', async (_e: any, url: string) => {
  try { shell.openExternal(url); return { success: true }; } catch (error: any) { return { success: false, error: error.message }; }
});
ipcMain.handle('open-external', async (_e: any, url: string) => {
  try { shell.openExternal(url); return { success: true }; } catch (error: any) { return { success: false, error: error.message }; }
});

// ─── IPC: Provider detection & active provider ───────────────────

ipcMain.handle('get-ai-connection', (event) => {
  if (!isTrustedRenderer(event)) throw new Error('Untrusted renderer');
  return { config: loadSettings()?.connection ?? null, hasApiKey: !!readUpstreamKey(),
    keyPersistent: canEncryptToken(), loginOpen: !!connectionLoginProcess, loginError: connectionLoginError };
});

async function connectAi(event: Electron.IpcMainInvokeEvent, input: Partial<AiConnection> & { apiKey?: string; clearKey?: boolean; workspace?: string }) {
  if (!isTrustedRenderer(event)) return { success: false, error: 'Untrusted renderer' };
  if (connectionAttempt) return { success: false, error: 'A connection attempt is already in progress' };
  const attempt = new AbortController();
  connectionAttempt = attempt;
  let replacingServer = false;
  try {
    const config = input.mode === 'cdp'
      ? await resolveChatConnection(prepareConnection({ ...input, mode: 'managed' }), attempt.signal)
      : prepareConnection(input);
    if (connectionLoginProcess && !usesLoginBrowser(config)) throw new Error('Use the open-chat check, or close the sign-in window before background mode');
    if (config.mode === 'api') {
      if (config.noKey || input.clearKey) storeUpstreamKey('', config);
      else if (input.apiKey?.trim()) storeUpstreamKey(input.apiKey.trim(), config);
      if (!config.noKey && !readUpstreamKey(config)) throw new Error('Enter an API key for the selected server');
    }
    const settings = loadSettings() ?? {};
    if (input.workspace?.trim()) settings.tools = { ...(settings.tools ?? {}), workingDirectory: input.workspace.trim() };
    runtimeSettings(settings);
    if (!saveSettings({ ...settings, connection: config })) throw new Error('Could not save connection');
    replacingServer = true;
    await stopServer();
    const started = await startServer();
    if (!started.success) return started;
    const deadline = Date.now() + (config.mode === 'api' ? 45000 : 120000);
    let lastError = '';
    while (Date.now() < deadline) {
      if (attempt.signal.aborted) throw new Error('Connection cancelled');
      if (!serverProcess) throw new Error(state.serverError ?? 'Server stopped');
      let failed = '';
      try {
        const response = await fetch(`http://127.0.0.1:${state.port}/health`, {
          headers: { Authorization: `Bearer ${getApiToken()}` }, signal: AbortSignal.timeout(1000),
        });
        const health = await response.json() as any;
        const row = health.providers?.[state.site];
        if (row?.healthy) {
          saveSettings({ ...(loadSettings() ?? {}), onboarded: true });
          return { success: true, model: state.site, config };
        }
        if (row?.error) lastError = row.error;
        if (row?.details?.status === 'error') failed = row.error || 'Chat connection failed';
      } catch { /* server is starting */ }
      if (failed) throw new Error(failed);
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    throw new Error(lastError || 'Не удалось дождаться готовности чата. Это не означает, что вход потерян. '
      + (config.mode === 'managed'
        ? 'Откройте окно входа и проверьте, доступен ли сам чат. Если вход выполнен, но фоновый режим не работает, используйте подключение к открытому браузеру или API.'
        : 'Проверьте доступность выбранного сервера или вкладки.'));
  } catch (error: any) {
    if (replacingServer) await stopServer();
    return { success: false, error: error.message };
  } finally { if (connectionAttempt === attempt) connectionAttempt = null; }
}
ipcMain.handle('connect-ai', (event, input) => backgroundAttempt ? { success: false, error: 'Background transition is in progress' } : connectAi(event, input));

ipcMain.handle('cancel-ai-connection', async (event) => {
  if (!isTrustedRenderer(event)) return { success: false };
  connectionAttempt?.abort();
  loginProbeAttempt?.abort();
  backgroundAttempt?.abort();
  serverProcess?.send?.({ type: 'cancel' }, () => {});
  await stopServer();
  return { success: true };
});

ipcMain.handle('choose-workspace', async (event) => {
  if (!isTrustedRenderer(event)) return null;
  const result = await dialog.showOpenDialog(mainWindow!, { properties: ['openDirectory'] });
  return result.canceled ? null : result.filePaths[0] ?? null;
});

ipcMain.handle('apply-settings', async (event, patch: any) => {
  if (!isTrustedRenderer(event)) return { success: false, error: 'Untrusted renderer' };
  if (connectionAttempt || connectionLoginProcess) return { success: false, error: 'Finish or cancel the current connection first' };
  try {
    const next = { ...(loadSettings() ?? {}), ...patch };
    runtimeSettings(next);
    if (!saveSettings(next)) throw new Error('Could not save settings');
    if (serverProcess) { await stopServer(); return startServer(); }
    return { success: true };
  } catch (error: any) { return { success: false, error: error.message }; }
});

ipcMain.handle('open-ai-in-browser', async (event, input: Partial<AiConnection>) => {
  if (!isTrustedRenderer(event)) return { success: false, error: 'Untrusted renderer' };
  try {
    const config = prepareConnection({ ...input, mode: 'managed' });
    const url = config.provider === 'custom' ? JSON.parse(config.customSiteJson).url : PROVIDER_URLS[config.provider];
    const parsed = new URL(url);
    if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error('Invalid chat URL');
    await shell.openExternal(parsed.href);
    return { success: true };
  } catch (error: any) { return { success: false, error: error.message }; }
});

async function loginAi(event: Electron.IpcMainInvokeEvent, input: Partial<AiConnection>) {
  if (!isTrustedRenderer(event)) return { success: false, error: 'Untrusted renderer' };
  try {
    if (connectionLoginProcess) throw new Error('Sign-in window is already open');
    const config = prepareConnection({ ...input, mode: 'managed' });
    connectionLoginError = '';
    await stopServer();
    const cli = getCliPath();
    const port = await new Promise<number>((resolve, reject) => {
      const probe = http.createServer();
      probe.once('error', reject);
      probe.listen(0, '127.0.0.1', () => {
        const selected = (probe.address() as { port: number }).port;
        probe.close(() => resolve(selected));
      });
    });
    const siteArgs = config.provider === 'custom' ? ['--site-config', customConnectionFile()] : ['--site', config.provider];
    if (config.tabUrl && new URL(config.tabUrl).origin === new URL(connectionSiteUrl(config)).origin) siteArgs.push('--url', config.tabUrl);
    const child = spawn(process.execPath, [cli, 'login', ...siteArgs, '--browser', config.browser,
      '--profile-dir', connectionProfileDir(config), '--cdp-port', String(port)], {
      cwd: getAppPath(), env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    connectionLoginProcess = child;
    loginBrowser = { config, endpoint: `http://127.0.0.1:${port}` };
    let stderr = '';
    child.stderr?.on('data', (data) => { stderr = (stderr + data.toString()).slice(-2000); });
    child.on('error', (error) => {
      connectionLoginError = error.message;
      if (connectionLoginProcess === child) { connectionLoginProcess = null; loginBrowser = null; }
    });
    child.on('close', (code) => {
      if (code) connectionLoginError = stderr || `Sign-in window exited with code ${code}`;
      if (connectionLoginProcess === child) { connectionLoginProcess = null; loginBrowser = null; }
    });
    return { success: true };
  } catch (error: any) { return { success: false, error: error.message }; }
}
ipcMain.handle('login-ai', (event, input) => backgroundAttempt ? { success: false, error: 'Background transition is in progress' } : loginAi(event, input));

async function checkLoginChat(event: Electron.IpcMainInvokeEvent, workspace?: string) {
  if (!isTrustedRenderer(event)) return { success: false, error: 'Untrusted renderer' };
  if (loginProbeAttempt || connectionAttempt) return { success: false, error: 'A connection check is already in progress' };
  const attempt = new AbortController();
  loginProbeAttempt = attempt;
  try {
    const browser = loginBrowser;
    if (!connectionLoginProcess || !browser) throw new Error('Откройте окно входа из приложения и оставьте его открытым.');
    const site = browser.config.provider === 'custom' ? JSON.parse(browser.config.customSiteJson).url : PROVIDER_URLS[browser.config.provider];
    const origin = new URL(site).origin;
    let tab: any;
    let browserAvailable = false;
    let discoveryError = '';
    const deadline = Date.now() + 10000;
    while (!tab && Date.now() < deadline) {
      if (attempt.signal.aborted) throw new Error('Connection cancelled');
      if (loginBrowser !== browser || !connectionLoginProcess) throw new Error('Окно входа закрыто.');
      try {
        const response = await fetch(`${browser.endpoint}/json/list`, {
          signal: AbortSignal.any([attempt.signal, AbortSignal.timeout(1500)]), redirect: 'error',
        });
        if (response.ok) {
          browserAvailable = true;
          const tabs = await response.json() as any[];
          tab = tabs.find((candidate) => {
            try { return candidate.type === 'page' && new URL(candidate.url).origin === origin; } catch { return false; }
          });
        } else discoveryError = `Browser debugging HTTP ${response.status}`;
      } catch (error: any) { discoveryError = error.message; }
      if (!tab) await new Promise((resolve) => setTimeout(resolve, 250));
    }
    if (attempt.signal.aborted) throw new Error('Connection cancelled');
    if (!tab && !browserAvailable) throw new Error('Не удалось подключиться к окну браузера через локальный CDP. '
      + 'Закройте окно этого профиля и откройте его снова из приложения. ' + discoveryError);
    if (!tab) throw new Error('В окне входа не найдена вкладка выбранного чата. Завершите вход и откройте сам чат, затем повторите проверку.');
    const config: AiConnection = { ...browser.config, mode: 'cdp', cdpUrl: browser.endpoint, tabUrl: tab.url, tabId: String(tab.id) };
    const result = await connectAi(event, { ...config, workspace });
    return { ...result, ...(result.success ? { config } : {}) };
  } catch (error: any) { return { success: false, error: error.message }; }
  finally { if (loginProbeAttempt === attempt) loginProbeAttempt = null; }
}
ipcMain.handle('check-login-chat', (event, workspace) => backgroundAttempt ? { success: false, error: 'Background transition is in progress' } : checkLoginChat(event, workspace));

async function minimizeChat(config: AiConnection): Promise<void> {
  const resolved = await resolveChatConnection(config);
  const { chromium } = require(require.resolve('playwright-core', { paths: [path.dirname(getCliPath())] }));
  const browser = await chromium.connectOverCDP(resolved.cdpUrl, { timeout: 5000 });
  try {
    const page = browser.contexts().flatMap((context: any) => context.pages()).find((page: any) => page.url() === resolved.tabUrl);
    if (!page) throw new Error('Selected chat window is unavailable');
    const session = await page.context().newCDPSession(page);
    try {
      const { targetInfo } = await session.send('Target.getTargetInfo');
      const { windowId } = await session.send('Browser.getWindowForTarget', { targetId: targetInfo.targetId });
      await session.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } });
    } finally { await session.detach(); }
  } finally { await browser.close(); }
}

ipcMain.handle('minimize-ai-browser', async (event) => {
  if (!isTrustedRenderer(event)) return { success: false, error: 'Untrusted renderer' };
  try {
    const config = loadSettings()?.connection;
    if (config?.mode !== 'cdp') throw new Error('Connect a visible browser first');
    await minimizeChat(config); return { success: true };
  } catch (error: any) { return { success: false, error: error.message }; }
});

ipcMain.handle('background-ai-browser', async (event) => {
  if (!isTrustedRenderer(event)) return { success: false, error: 'Untrusted renderer' };
  if (backgroundAttempt || connectionAttempt || loginProbeAttempt) return { success: false, error: 'Finish the current operation first' };
  const attempt = new AbortController(); backgroundAttempt = attempt;
  try {
    const owned = loginBrowser;
    const child = connectionLoginProcess;
    if (!owned || !child) throw new Error('Для режима без окна откройте чат через кнопку приложения. Чужой браузер закрываться не будет.');
    const saved = loadSettings() ?? {};
    const current = await resolveChatConnection({ ...owned.config, ...(saved.connection ?? {}), mode: 'cdp', cdpUrl: owned.endpoint });
    if (current.cdpUrl !== owned.endpoint) throw new Error('Selected chat does not belong to the app sign-in window');
    await stopServer();
    const { chromium } = require(require.resolve('playwright-core', { paths: [path.dirname(getCliPath())] }));
    const browser = await chromium.connectOverCDP(owned.endpoint, { timeout: 5000 });
    try {
      const session = await browser.newBrowserCDPSession();
      await session.send('Browser.close').catch(() => {});
    } finally { await browser.close().catch(() => {}); }
    const deadline = Date.now() + 10000;
    while (connectionLoginProcess === child && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
    if (connectionLoginProcess === child) throw new Error('The sign-in profile is still open; close its window before background mode');
    if (attempt.signal.aborted) throw new Error('Connection cancelled');
    const config: AiConnection = { ...current, mode: 'managed', tabId: '' };
    const connected = await connectAi(event, config);
    let headlessError = connected.success ? '' : connected.error ?? 'Background connection failed';
    let response = '';
    if (connected.success) {
      try {
        const probe = await fetch(`http://127.0.0.1:${state.port}/v1/providers/${encodeURIComponent(state.site!)}/probe`, {
          method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${getApiToken()}` },
          body: JSON.stringify({ prompt: 'Background connection test. Reply with OK.' }),
          signal: AbortSignal.any([attempt.signal, AbortSignal.timeout(125000)]),
        });
        const body = await probe.json() as any;
        if (!probe.ok) throw new Error(body.error?.message ?? `HTTP ${probe.status}`);
        response = String(body.response ?? '');
        if (!response.trim()) throw new Error('Empty background response');
      } catch (error: any) { headlessError = error.message; }
    }
    if (attempt.signal.aborted) throw new Error('Connection cancelled');
    if (!headlessError) return { success: true, mode: 'headless', config, model: state.site, response };
    // Restore the same conversation visibly, without repeating the failed prompt.
    await stopServer();
    if (attempt.signal.aborted) throw new Error('Connection cancelled');
    const reopened = await loginAi(event, { ...current, mode: 'managed' });
    if (!reopened.success) throw new Error(headlessError + '\n' + reopened.error);
    const restored = await checkLoginChat(event, saved.tools?.workingDirectory);
    if (!restored.success) throw new Error(headlessError + '\n' + restored.error);
    await minimizeChat(restored.config!);
    return { ...restored, mode: 'minimized', headlessError };
  } catch (error: any) { return { success: false, error: error.message }; }
  finally { if (backgroundAttempt === attempt) backgroundAttempt = null; }
});

ipcMain.handle('discover-ai-browser', async (event, input: Partial<AiConnection>) => {
  if (!isTrustedRenderer(event)) return { success: false, error: 'Untrusted renderer' };
  try {
    const config = prepareConnection({ ...input, mode: 'managed' });
    const chats = await findChatTabs(config);
    return { success: true, chats, selected: selectDiscoveredChat(chats, input) ?? null };
  } catch (error: any) { return { success: false, error: error.message }; }
});

ipcMain.handle('list-ai-tabs', async (event, endpoint: string) => {
  if (!isTrustedRenderer(event)) return { success: false, error: 'Untrusted renderer' };
  try {
    const url = localCdpUrl(endpoint);
    const response = await fetch(`${url}/json/list`, { signal: AbortSignal.timeout(5000), redirect: 'error' });
    if (!response.ok) throw new Error(`CDP HTTP ${response.status}`);
    const tabs = await response.json() as any[];
    return { success: true, tabs: tabs.filter((tab) => tab.type === 'page' && /^https?:\/\//.test(tab.url))
      .map((tab) => ({ id: String(tab.id), title: String(tab.title), url: String(tab.url) })) };
  } catch (error: any) { return { success: false, error: error.message }; }
});

ipcMain.handle('test-ai-connection', async (event, prompt?: string) => {
  if (!isTrustedRenderer(event)) return { success: false, error: 'Untrusted renderer' };
  try {
    if (!state.site || !state.serverRunning) throw new Error('Connect a provider first');
    if (prompt !== undefined && (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 4000)) throw new Error('Enter a message of 1–4000 characters');
    const browser = loadSettings()?.connection?.mode !== 'api';
    const response = await fetch(browser
      ? `http://127.0.0.1:${state.port}/v1/providers/${encodeURIComponent(state.site)}/probe`
      : `http://127.0.0.1:${state.port}/v1/chat/completions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${getApiToken()}` },
      body: JSON.stringify(browser ? { prompt: prompt?.trim() || 'Hello' }
        : { model: state.site, messages: [{ role: 'user', content: prompt?.trim() || 'Reply with OK.' }], max_tokens: 128 }),
      signal: AbortSignal.timeout(browser ? 125000 : 45000),
    });
    const body = await response.json() as any;
    if (!response.ok) throw new Error(body.error?.message ?? `HTTP ${response.status}`);
    return { success: true, response: String(browser ? body.response : body.choices?.[0]?.message?.content ?? '') };
  } catch (error: any) { return { success: false, error: error.message }; }
});

const PROVIDER_URLS: Record<string, string> = {
  'google-ai': 'https://www.google.com/search?udm=50',
  gemini: 'https://gemini.google.com',
  chatgpt: 'https://chatgpt.com',
  claude: 'https://claude.ai',
  deepseek: 'https://chat.deepseek.com',
};

ipcMain.handle('check-chrome', async () => {
  const executablePath = getChromeExecutablePath();
  const userDataDir = getChromeUserDataDir();
  return {
    installed: fs.existsSync(executablePath),
    executablePath,
    userDataDir,
    userDataExists: fs.existsSync(userDataDir),
  };
});

ipcMain.handle('open-provider-signin', async (_e: any, url: string) => {
  try {
    // NEVER kill / restart the user's Chrome — that closes their tabs.
    // Just open a tab in the already-running, logged-in browser.
    const chrome = getChromeExecutablePath();
    if (!fs.existsSync(chrome)) {
      await shell.openExternal(url);
      return { success: true, url, fallback: true };
    }

    // Opens a new tab in the existing Chrome window (tabs stay open).
    const child = spawn(chrome, [`--new-tab`, url], {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    });
    child.unref();

    // Snapshot cookie DB into our profile so Playwright can use the same
    // login without attaching to (or restarting) the user's browser.
    try {
      const { snapshotChromeCookies, chromeUserDataDir } = require(
        (() => {
          const cands = app.isPackaged
            ? [
                path.join(process.resourcesPath, 'packages', 'playwright-provider', 'dist', 'chrome-profile.js'),
                path.join(process.resourcesPath, 'node_modules', '@bab', 'playwright-provider', 'dist', 'chrome-profile.js'),
              ]
            : [
                path.join(__dirname, '..', '..', '..', 'packages', 'playwright-provider', 'dist', 'chrome-profile.js'),
              ];
          return cands.find((p) => fs.existsSync(p)) || cands[0];
        })()
      );
      const dest = getAppChromeProfileDir();
      snapshotChromeCookies(dest);
      void chromeUserDataDir;
    } catch {
      // snapshot is best-effort
    }

    return { success: true, url, mode: 'user-chrome-tab' };
  } catch (error: any) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle('check-provider-status', async (_e: any, providerId: string) => {
  try {
    // Prefer real Chrome profile state (user is already logged in there).
    try {
      const cands = app.isPackaged
        ? [
            path.join(process.resourcesPath, 'packages', 'playwright-provider', 'dist', 'chrome-profile.js'),
            path.join(process.resourcesPath, 'node_modules', '@bab', 'playwright-provider', 'dist', 'chrome-profile.js'),
          ]
        : [
            path.join(__dirname, '..', '..', '..', 'packages', 'playwright-provider', 'dist', 'chrome-profile.js'),
          ];
      const modulePath = cands.find((p) => fs.existsSync(p));
      if (modulePath) {
        const { chromeLooksSignedIn, readChromeAccountHint } = require(modulePath);
        const signedIn = chromeLooksSignedIn();
        return {
          connected: signedIn,
          signedIn,
          email: readChromeAccountHint() || undefined,
          error: signedIn ? undefined : 'Open Chrome and sign in to Google once',
          providerId,
          mode: 'user-chrome',
        };
      }
    } catch {
      // fall through
    }

    const cookies = loadAuthCookies() as Array<{ name: string }>;
    const names = new Set(cookies.map((c) => c.name));
    const hasGoogleSession =
      (names.has('SID') || names.has('__Secure-1PSID') || names.has('LSID')) &&
      (names.has('HSID') || names.has('SSID') || names.has('__Secure-3PSID') || names.has('NID'));

    return {
      connected: hasGoogleSession,
      signedIn: hasGoogleSession,
      error: hasGoogleSession ? undefined : 'Sign in to Google in Chrome first',
      providerId,
    };
  } catch (error: any) {
    return {
      connected: false,
      signedIn: false,
      error: error?.message || 'Sign-in check failed',
      providerId,
    };
  }
});

ipcMain.handle('get-detected-providers', async () => {
  const userDataDir = getChromeUserDataDir();
  const detected: Array<{ id: string; name: string; type: string; status: string }> = [];
  if (fs.existsSync(userDataDir)) {
    const defaultProfile = path.join(userDataDir, 'Default');
    const cookiesPath = path.join(defaultProfile, 'Cookies');
    if (fs.existsSync(defaultProfile) && fs.existsSync(cookiesPath)) {
      detected.push({
        id: 'chrome-detected',
        name: 'Chrome Profile Detected',
        type: 'browser',
        status: 'available',
      });
    }
  }
  return detected;
});

ipcMain.handle('set-active-provider', async (_e: any, providerId: string) => {
  const allowed = ['google-ai', 'gemini', 'chatgpt', 'claude', 'deepseek'];
  if (!allowed.includes(providerId)) {
    return { success: false, error: 'Unknown provider' };
  }
  const settings = loadSettings() || {};
  settings.provider = providerId;
  saveSettings(settings);
  // Restart the server so the new provider is picked up.
  if (state.serverRunning || serverProcess) {
    await stopServer();
    await new Promise((r) => setTimeout(r, 500));
  }
  const result = await startServer();
  return { success: result.success, error: result.error, provider: providerId };
});

// ─── IPC: Browsers (multi-browser support) ───────────────────────

ipcMain.handle('list-browsers', async () => {
  const detector = loadBrowserDetector();
  if (!detector) {
    // Detector module not built yet — return a Chrome fallback so the UI still works.
    return [{
      id: 'chrome',
      name: 'Google Chrome',
      executablePath: getChromeExecutablePath(),
      userDataDir: getChromeUserDataDir(),
      installed: isChromeInstalled(),
    }];
  }
  try {
    return detector.listAllBrowsers();
  } catch (err) {
    console.error('[browsers] listAllBrowsers failed:', err);
    return [];
  }
});

ipcMain.handle('detect-installed-browsers', async () => {
  const detector = loadBrowserDetector();
  if (!detector) {
    return isChromeInstalled()
      ? [{ id: 'chrome', name: 'Google Chrome', installed: true, executablePath: getChromeExecutablePath(), userDataDir: getChromeUserDataDir() }]
      : [];
  }
  try {
    return detector.detectInstalledBrowsers();
  } catch (err) {
    console.error('[browsers] detectInstalledBrowsers failed:', err);
    return [];
  }
});

// ─── IPC: Settings ───────────────────────────────────────────────

ipcMain.handle('load-settings', async () => loadSettings());

ipcMain.handle('save-settings', async (_e: any, settings: any) => saveSettings({ ...(loadSettings() ?? {}), ...settings }));

// Atomic partial merge — avoids theme/lang races where two writers each
// read the file and clobber the other's field.
ipcMain.handle('merge-settings', async (_e: any, patch: any) => {
  const current = loadSettings() || {};
  const next = { ...current, ...(patch || {}) };
  const ok = saveSettings(next);
  return ok ? next : null;
});

// ─── Auto-Updater ────────────────────────────────────────────────

let autoUpdater: any = null;

async function setupAutoUpdater(): Promise<void> {
  if (app.commandLine.hasSwitch('disable-updates')) return;
  try {
    const { autoUpdater: updater } = require('electron-updater');
    autoUpdater = updater;
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.allowPrerelease = state.updateChannel === 'beta';
    autoUpdater.channel = state.updateChannel === 'beta' ? 'beta' : 'latest';

    autoUpdater.on('checking-for-update', () => {
      mainWindow?.webContents.send('update-status', { status: 'checking' });
    });

    autoUpdater.on('update-available', (info: any) => {
      mainWindow?.webContents.send('update-status', {
        status: 'available', version: info.version,
        releaseDate: info.releaseDate, releaseName: info.releaseName,
      });
      notify('Update available', `Browser AI Bridge ${info.version} is ready to download.`);
      dialog.showMessageBox(mainWindow!, {
        type: 'info', title: 'Update Available',
        message: `A new version (${info.version}) is available.`,
        detail: 'Would you like to download and install it?',
        buttons: ['Update', 'Later'], defaultId: 0, cancelId: 1,
      }).then(({ response }) => { if (response === 0) autoUpdater.downloadUpdate(); });
    });

    autoUpdater.on('update-not-available', () => {
      mainWindow?.webContents.send('update-status', { status: 'not-available' });
    });

    autoUpdater.on('download-progress', (progress: any) => {
      mainWindow?.webContents.send('update-status', {
        status: 'downloading', percent: progress.percent,
        bytesPerSecond: progress.bytesPerSecond,
      });
    });

    autoUpdater.on('update-downloaded', () => {
      mainWindow?.webContents.send('update-status', { status: 'downloaded' });
      notify('Update ready', 'Restart Browser AI Bridge to apply the update.');
      dialog.showMessageBox(mainWindow!, {
        type: 'info', title: 'Update Ready',
        message: 'Update downloaded. Restart to apply?',
        buttons: ['Restart', 'Later'], defaultId: 0, cancelId: 1,
      }).then(({ response }) => {
        if (response === 0) { isQuitting = true; autoUpdater.quitAndInstall(); }
      });
    });

    autoUpdater.on('error', (err: Error) => {
      console.error('Auto-updater error:', err.message);
      mainWindow?.webContents.send('update-status', { status: 'error', error: err.message });
    });

    setTimeout(() => { autoUpdater.checkForUpdates().catch(() => {}); }, 5000);
  } catch {
    console.log('electron-updater not available, skipping auto-update');
  }
}

ipcMain.handle('check-for-updates', async () => {
  if (!autoUpdater) return { status: 'unavailable' };
  try {
    const result = await autoUpdater.checkForUpdates();
    return { status: 'checked', update: result?.updateInfo ?? null };
  } catch (err: any) {
    return { status: 'error', error: err.message };
  }
});

ipcMain.handle('set-update-channel', async (_e: any, channel: string) => {
  if (channel !== 'stable' && channel !== 'beta') {
    return { success: false, error: 'Channel must be stable or beta' };
  }
  state.updateChannel = channel;
  if (autoUpdater) {
    autoUpdater.allowPrerelease = channel === 'beta';
    autoUpdater.channel = channel === 'beta' ? 'beta' : 'latest';
    try {
      await autoUpdater.checkForUpdates();
    } catch {
      // Ignore immediate check failures.
    }
  }
  return { success: true, channel };
});

// ─── App lifecycle ───────────────────────────────────────────────

// One app instance only — a second launch would double-spawn the server
// and leave port 3000 in a half-dead state.
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    createWindow();
    createTray();
    registerHotkeys();
    await setupAutoUpdater();

    setTimeout(async () => {
      const saved = loadSettings();
      if (connectionLoginProcess || saved?.general?.autoStart === false || (!saved?.connection && !saved?.provider)) return;
      try { await startServer(); } catch (err) { console.error('Failed to auto-start server:', err); }
    }, 2000);

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
      else mainWindow?.show();
    });
  });
}

app.on('window-all-closed', () => {
  // Stay in tray — don't quit
});

let shutdownComplete = false;
app.on('before-quit', (event) => {
  if (shutdownComplete) return;
  event.preventDefault();
  isQuitting = true;
  unregisterHotkeys();
  void (async () => {
    connectionAttempt?.abort();
    loginProbeAttempt?.abort();
    backgroundAttempt?.abort();
    await stopServer();
    if (connectionLoginProcess) await closeChild(connectionLoginProcess);
    stopUiServer(); shutdownComplete = true; app.quit();
  })();
});

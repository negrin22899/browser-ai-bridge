import { contextBridge, ipcRenderer } from 'electron';

function subscribe(channel: string, callback: (value: any) => void): () => void {
  const listener = (_event: Electron.IpcRendererEvent, value: any) => callback(value);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('electronAPI', {
  // ── Window controls ──────────────────────────────────────────
  minimizeWindow: () => ipcRenderer.send('window-minimize'),
  maximizeWindow: () => ipcRenderer.send('window-maximize'),
  closeWindow: () => ipcRenderer.send('window-close'),
  isMaximized: () => ipcRenderer.invoke('window-is-maximized'),
  minimizeToTray: () => ipcRenderer.send('minimize-to-tray'),

  // ── Server control ───────────────────────────────────────────
  startServer: (port: number) => ipcRenderer.invoke('start-server', port),
  stopServer: () => ipcRenderer.invoke('stop-server'),

  // ── Status ───────────────────────────────────────────────────
  getStatus: () => ipcRenderer.invoke('get-status'),

  // ── API auth ─────────────────────────────────────────────────
  // Local bearer token for the bridge API (never placed in a URL).
  getApiToken: (): Promise<string | null> => ipcRenderer.invoke('get-api-token'),

  // ── Browser ──────────────────────────────────────────────────
  openChrome: (url: string) => ipcRenderer.invoke('open-chrome', url),
  openExternal: (url: string) => ipcRenderer.invoke('open-external', url),

  // ── Updates ──────────────────────────────────────────────────
  checkForUpdates: () => ipcRenderer.invoke('check-for-updates'),
  setUpdateChannel: (channel: 'stable' | 'beta') => ipcRenderer.invoke('set-update-channel', channel),

  // ── Provider Detection ───────────────────────────────────────
  checkChrome: () => ipcRenderer.invoke('check-chrome'),
  openProviderSignin: (url: string) => ipcRenderer.invoke('open-provider-signin', url),
  checkProviderStatus: (providerId: string) => ipcRenderer.invoke('check-provider-status', providerId),
  getDetectedProviders: () => ipcRenderer.invoke('get-detected-providers'),

  // ── Settings ─────────────────────────────────────────────────
  loadSettings: () => ipcRenderer.invoke('load-settings'),
  saveSettings: (settings: any) => ipcRenderer.invoke('save-settings', settings),
  mergeSettings: (patch: any) => ipcRenderer.invoke('merge-settings', patch),

  // ── Browsers (multi-browser support) ─────────────────────────
  listBrowsers: () => ipcRenderer.invoke('list-browsers'),
  detectInstalledBrowsers: () => ipcRenderer.invoke('detect-installed-browsers'),

  // ── Active provider ──────────────────────────────────────────
  setActiveProvider: (id: string) => ipcRenderer.invoke('set-active-provider', id),
  getAiConnection: () => ipcRenderer.invoke('get-ai-connection'),
  connectAi: (config: any) => ipcRenderer.invoke('connect-ai', config),
  loginAi: (config: any) => ipcRenderer.invoke('login-ai', config),
  checkLoginChat: (workspace?: string) => ipcRenderer.invoke('check-login-chat', workspace),
  openAiInBrowser: (config: any) => ipcRenderer.invoke('open-ai-in-browser', config),
  listAiTabs: (endpoint: string) => ipcRenderer.invoke('list-ai-tabs', endpoint),
  testAiConnection: (prompt?: string) => ipcRenderer.invoke('test-ai-connection', prompt),
  discoverAiBrowser: (config: any) => ipcRenderer.invoke('discover-ai-browser', config),
  minimizeAiBrowser: () => ipcRenderer.invoke('minimize-ai-browser'),
  backgroundAiBrowser: () => ipcRenderer.invoke('background-ai-browser'),
  cancelAiConnection: () => ipcRenderer.invoke('cancel-ai-connection'),
  chooseWorkspace: () => ipcRenderer.invoke('choose-workspace'),
  applySettings: (settings: any) => ipcRenderer.invoke('apply-settings', settings),

  // ── Events ───────────────────────────────────────────────────
  onServerStatus: (callback: (status: any) => void) => {
    return subscribe('server-status', callback);
  },
  onAppStatus: (callback: (status: any) => void) => {
    ipcRenderer.on('app-status', (_e, status) => callback(status));
  },
  onConnectionStatus: (callback: (status: any) => void) => {
    ipcRenderer.on('connection-status', (_e, status) => callback(status));
  },
  onWindowMaximized: (callback: (maximized: boolean) => void) => {
    return subscribe('window-maximized', callback);
  },
  onUpdateStatus: (callback: (status: any) => void) => {
    return subscribe('update-status', callback);
  },

  // ── Cleanup ──────────────────────────────────────────────────
  removeAllListeners: (channel: string) => {
    ipcRenderer.removeAllListeners(channel);
  },
});

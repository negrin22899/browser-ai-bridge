import { useState, useEffect, useCallback } from 'react';
import { setApiPort } from '../lib/api';

export interface BrowserInfo {
  id: 'chrome' | 'edge' | 'brave' | 'opera' | 'vivaldi' | 'chromium';
  name: string;
  executablePath: string;
  userDataDir: string;
  installed: boolean;
}

export interface AiConnection {
  mode: 'api' | 'managed' | 'cdp';
  provider: string;
  browser: string;
  format: 'openai' | 'anthropic' | 'google';
  baseUrl: string;
  model: string;
  noKey: boolean;
  cdpUrl: string;
  tabUrl: string;
  tabId?: string;
  customSiteJson: string;
}
export interface ChatTab { id: string; title: string; url: string }
interface ElectronAPI {
  chooseWorkspace: () => Promise<string | null>;
  applySettings: (settings: any) => Promise<{ success: boolean; error?: string }>;
  cancelAiConnection: () => Promise<{ success: boolean }>;
  getAiConnection: () => Promise<{ config: AiConnection | null; hasApiKey: boolean; keyPersistent: boolean; loginOpen: boolean; loginError?: string }>;
  connectAi: (config: AiConnection & { apiKey?: string; clearKey?: boolean; workspace?: string }) => Promise<{ success: boolean; error?: string; model?: string; config?: AiConnection }>;
  loginAi: (config: AiConnection) => Promise<{ success: boolean; error?: string }>;
  checkLoginChat: (workspace?: string) => Promise<{ success: boolean; error?: string; model?: string; config?: AiConnection }>;
  openAiInBrowser: (config: AiConnection) => Promise<{ success: boolean; error?: string }>;
  listAiTabs: (endpoint: string) => Promise<{ success: boolean; error?: string; tabs?: ChatTab[] }>;
  testAiConnection: (prompt?: string) => Promise<{ success: boolean; error?: string; response?: string }>;
  discoverAiBrowser: (config: AiConnection) => Promise<{ success: boolean; error?: string; chats?: (ChatTab & { endpoint: string })[]; selected?: (ChatTab & { endpoint: string }) | null }>;
  minimizeAiBrowser: () => Promise<{ success: boolean; error?: string }>;
  backgroundAiBrowser: () => Promise<{ success: boolean; error?: string; mode?: string; model?: string; config?: AiConnection; response?: string; headlessError?: string }>;
  minimizeWindow: () => void;
  maximizeWindow: () => void;
  closeWindow: () => void;
  isMaximized: () => Promise<boolean>;
  minimizeToTray: () => void;
  startServer: (port?: number) => Promise<{ success: boolean; error?: string }>;
  stopServer: () => Promise<{ success: boolean }>;
  /** Local API bearer token (in-memory only; never stored by the renderer). */
  getApiToken: () => Promise<string | null>;
  getStatus: () => Promise<{
    chromeInstalled: boolean;
    nodeInstalled: boolean;
    serverRunning: boolean;
    connected: boolean;
    port: number;
    site: string | null;
    version: string;
  }>;
  checkForUpdates: () => Promise<{ status: string }>;
  checkChrome: () => Promise<{
    installed: boolean;
    executablePath: string;
    userDataDir: string;
    userDataExists: boolean;
  }>;
  openProviderSignin: (providerId: string) => Promise<{ success: boolean; url?: string; error?: string }>;
  checkProviderStatus: (providerId: string) => Promise<{ connected: boolean; signedIn?: boolean; email?: string; statusCode?: number; error?: string }>;
  getDetectedProviders: () => Promise<Array<{ id: string; name: string; type: string; status: string }>>;
  loadSettings: () => Promise<any>;
  saveSettings: (settings: any) => Promise<boolean>;
  mergeSettings: (patch: Record<string, any>) => Promise<Record<string, any> | null>;
  listBrowsers: () => Promise<Array<BrowserInfo>>;
  detectInstalledBrowsers: () => Promise<Array<BrowserInfo>>;
  setActiveProvider: (id: string) => Promise<{ success: boolean; error?: string; provider?: string }>;
  onServerStatus: (callback: (status: { running: boolean; port?: number }) => void) => () => void;
  onAppStatus: (callback: (status: any) => void) => void;
  onWindowMaximized: (callback: (maximized: boolean) => void) => () => void;
  onUpdateStatus: (callback: (status: any) => void) => () => void;
  removeAllListeners: (channel: string) => void;
}

declare global {
  interface Window {
    electronAPI?: ElectronAPI;
  }
}

export function isElectron(): boolean {
  return typeof window !== 'undefined' && !!window.electronAPI;
}

export function useElectron() {
  const [isReady, setIsReady] = useState(false);
  const [serverRunning, setServerRunning] = useState(false);
  const [serverPort, setServerPort] = useState(3000);
  const [isMaximized, setIsMaximized] = useState(false);
  const [updateStatus, setUpdateStatus] = useState<{ status: string; version?: string; percent?: number } | null>(null);
  const [serverBusy, setServerBusy] = useState(false);

  useEffect(() => {
    if (!isElectron()) return;

    const api = window.electronAPI!;

    // Prime port from persisted settings first so "Copy API URL" isn't
    // wrong for a beat before getStatus() resolves.
    api.loadSettings?.().then((s) => {
      const p = s?.general?.serverPort ?? s?.serverPort;
      if (typeof p === 'number' && p > 0) { setServerPort(p); setApiPort(p); }
    }).catch(() => {});

    // Get initial status
    api.getStatus().then((status) => {
      setServerRunning(status.serverRunning);
      if (status.port) {
        setServerPort(status.port);
        setApiPort(status.port);
        (window as any).__babPort = status.port;
      }
      setIsReady(true);
    });

    // Listen for server status changes
    const offServer = api.onServerStatus((status) => {
      setServerRunning(status.running);
      if (status.port) {
        setServerPort(status.port);
        setApiPort(status.port);
        (window as any).__babPort = status.port;
      }
    });

    // Poll /health — IPC state can lag behind reality (IPv6 bind, restarts).
    const poll = async () => {
      try {
        const port = (window as any).__babPort || 3000;
        const res = await fetch(`http://127.0.0.1:${port}/health`, {
          signal: AbortSignal.timeout(800),
        });
        if (res.ok) setServerRunning(true);
      } catch {
        // leave last known state
      }
    };
    const pollTimer = setInterval(poll, 5000);
    poll();

    // Listen for window maximize state
    const offMaximized = api.onWindowMaximized((maximized) => {
      setIsMaximized(maximized);
    });

    // Listen for update status
    const offUpdate = api.onUpdateStatus((status) => {
      setUpdateStatus(status);
    });

    return () => {
      clearInterval(pollTimer);
      offServer(); offMaximized(); offUpdate();
    };
  }, []);

  const minimize = useCallback(() => {
    window.electronAPI?.minimizeWindow();
  }, []);

  const maximize = useCallback(() => {
    window.electronAPI?.maximizeWindow();
  }, []);

  const close = useCallback(() => {
    window.electronAPI?.closeWindow();
  }, []);

  const minimizeToTray = useCallback(() => {
    window.electronAPI?.minimizeToTray();
  }, []);

  const startServer = useCallback(async (port?: number) => {
    if (!window.electronAPI) return { success: false, error: 'Not in Electron' };
    setServerBusy(true);
    try {
      return await window.electronAPI.startServer(port);
    } finally {
      setServerBusy(false);
    }
  }, []);

  const stopServer = useCallback(async () => {
    if (!window.electronAPI) return { success: false };
    setServerBusy(true);
    try {
      return await window.electronAPI.stopServer();
    } finally {
      setServerBusy(false);
    }
  }, []);

  const checkForUpdates = useCallback(async () => {
    if (!window.electronAPI) return { status: 'unavailable' };
    return await window.electronAPI.checkForUpdates();
  }, []);

  return {
    isElectron: isElectron(),
    isReady,
    serverRunning,
    serverBusy,
    serverPort,
    isMaximized,
    updateStatus,
    minimize,
    maximize,
    close,
    minimizeToTray,
    startServer,
    stopServer,
    checkForUpdates,
  };
}

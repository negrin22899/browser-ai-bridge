import fs from 'node:fs';
import path from 'node:path';
import { localCdpUrl } from './ai-connection';

export interface DiscoveredChat {
  id: string;
  title: string;
  url: string;
  endpoint: string;
}

/** Read debugging metadata only; never read cookies or restart a user's browser. */
export async function discoverBrowserChats(options: {
  endpoints: string[]; profileDirs: string[]; siteUrl: string; signal?: AbortSignal;
}): Promise<DiscoveredChat[]> {
  const endpoints = new Set<string>();
  for (const candidate of options.endpoints) {
    try { endpoints.add(localCdpUrl(candidate)); } catch { /* not a local CDP endpoint */ }
  }
  for (const dir of options.profileDirs) {
    try {
      const file = path.join(dir, 'DevToolsActivePort');
      if (fs.statSync(file).size > 1024) continue;
      const port = Number(fs.readFileSync(file, 'utf8').split(/\r?\n/, 1)[0]);
      if (Number.isInteger(port) && port > 0 && port <= 65535) endpoints.add(`http://127.0.0.1:${port}`);
    } catch { /* profile is closed or does not expose debugging */ }
  }
  const origin = new URL(options.siteUrl).origin;
  const results = await Promise.all([...endpoints].map(async (endpoint) => {
    try {
      const response = await fetch(`${endpoint}/json/list`, {
        signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(1000)]) : AbortSignal.timeout(1000),
        redirect: 'error',
      });
      if (!response.ok) return [];
      const tabs = await response.json();
      if (!Array.isArray(tabs)) return [];
      return tabs.slice(0, 100).flatMap((tab): DiscoveredChat[] => {
        try {
          const url = new URL(tab.url);
          if (tab.type !== 'page' || url.origin !== origin || url.username || url.password) return [];
          return [{ id: String(tab.id), title: String(tab.title ?? '').slice(0, 200), url: url.href, endpoint }];
        } catch { return []; }
      });
    } catch { return []; }
  }));
  const seen = new Set<string>();
  return results.flat().filter((chat) => {
    if (seen.has(chat.id)) return false;
    seen.add(chat.id); return true;
  });
}

export function selectDiscoveredChat(chats: DiscoveredChat[], preferred: { tabId?: string; tabUrl?: string }): DiscoveredChat | undefined {
  const idMatches = preferred.tabId ? chats.filter((chat) => chat.id === preferred.tabId) : [];
  if (idMatches.length === 1) return idMatches[0];
  const urlMatches = preferred.tabUrl ? chats.filter((chat) => chat.url === preferred.tabUrl) : [];
  if (urlMatches.length === 1) return urlMatches[0];
  return chats.length === 1 ? chats[0] : undefined;
}

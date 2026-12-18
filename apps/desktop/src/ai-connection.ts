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

export function localCdpUrl(value: string): string {
  const url = new URL(value);
  if (url.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Use a local CDP address, e.g. http://127.0.0.1:9222');
  }
  return url.origin;
}

export function normalizeConnection(input: Partial<AiConnection>): AiConnection {
  if (!input || !['api', 'managed', 'cdp'].includes(input.mode)) throw new Error('Choose a connection method');
  const result: AiConnection = {
    mode: input.mode, provider: input.provider ?? 'gemini', browser: input.browser ?? 'chrome',
    format: input.format ?? 'openai', baseUrl: String(input.baseUrl ?? '').trim(),
    model: String(input.model ?? '').trim(), noKey: input.noKey === true,
    cdpUrl: String(input.cdpUrl ?? 'http://127.0.0.1:9222').trim(),
    tabUrl: String(input.tabUrl ?? '').trim(), tabId: String(input.tabId ?? ''), customSiteJson: String(input.customSiteJson ?? ''),
  };
  if (result.mode === 'api') {
    if (!['openai', 'anthropic', 'google'].includes(result.format)) throw new Error('Unknown API format');
    if (!result.model) throw new Error('Enter the upstream model name');
    if (result.baseUrl) {
      const url = new URL(result.baseUrl);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Invalid API URL');
    }
    if (result.noKey && (result.format !== 'openai' || !result.baseUrl)) {
      throw new Error('Keyless mode requires an explicit OpenAI-compatible server URL');
    }
  } else {
    if (!['google-ai', 'gemini', 'chatgpt', 'claude', 'deepseek', 'custom'].includes(result.provider)) throw new Error('Unknown browser provider');
    if (!['chrome', 'edge', 'brave', 'opera', 'vivaldi', 'chromium'].includes(result.browser)) throw new Error('Unknown browser');
    if (result.provider === 'custom' && !result.customSiteJson.trim()) throw new Error('Enter the custom chat JSON configuration');
    if (result.tabUrl) {
      const tab = new URL(result.tabUrl);
      if (!['http:', 'https:'].includes(tab.protocol) || tab.username || tab.password) throw new Error('Invalid chat tab URL');
    }
    if (result.mode === 'cdp') {
      result.cdpUrl = localCdpUrl(result.cdpUrl);
      if (!result.tabUrl) throw new Error('Select an open chat tab');
      const tab = new URL(result.tabUrl);
      if (!['http:', 'https:'].includes(tab.protocol)) throw new Error('Invalid chat tab URL');
    }
  }
  return result;
}

export function connectionArgs(config: AiConnection, profileDir: string, customFile: string): string[] {
  if (config.mode === 'api') {
    return ['--connection', 'api', '--api', config.format, '--api-model', config.model,
      ...(config.baseUrl ? ['--api-base-url', config.baseUrl] : []), ...(config.noKey ? ['--api-no-key'] : [])];
  }
  const site = config.provider === 'custom' ? ['--site-config', customFile] : ['--site', config.provider];
  return [...site, '--connection', config.mode, '--browser', config.browser,
    ...(config.mode === 'managed' ? ['--profile-dir', profileDir, '--headless', ...(config.tabUrl ? ['--tab-url', config.tabUrl] : [])]
      : ['--cdp-url', config.cdpUrl, '--tab-url', config.tabUrl])];
}

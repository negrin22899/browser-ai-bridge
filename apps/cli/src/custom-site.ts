import { readFileSync } from 'node:fs';
import { PlaywrightAdapter, type PlaywrightAdapterConfig } from '@bab/playwright-provider';

/** Load a DOM adapter for a user-owned or explicitly permitted chat interface. */
export function loadCustomSite(file: string): { id: string; adapter: PlaywrightAdapter } {
  const config = JSON.parse(readFileSync(file, 'utf8'));
  if (!config || typeof config !== 'object' || typeof config.id !== 'string'
    || !/^[a-z0-9][a-z0-9_-]*$/.test(config.id)) {
    throw new Error('Custom site requires an id containing lowercase letters, numbers, _ or -');
  }
  const url = new URL(config.url);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Custom site URL must use HTTP(S) without embedded credentials');
  }
  const selectors = config.selectors;
  for (const key of ['input', 'sendButton', 'response', 'loading']) {
    const value = selectors?.[key];
    if (key === 'loading' && value === undefined) continue;
    const values = Array.isArray(value) ? value : [value];
    if (!values.length || values.some((s: unknown) => typeof s !== 'string' || !s.trim())) {
      throw new Error(`Custom site requires nonempty selectors.${key}`);
    }
  }
  const responseTimeout = config.responseTimeout ?? 120000;
  if (!Number.isFinite(responseTimeout) || responseTimeout <= 0) {
    throw new Error('Custom site responseTimeout must be a positive number');
  }
  const adapterConfig: PlaywrightAdapterConfig = {
    selectors,
    timeouts: { response: responseTimeout },
  };
  return { id: config.id, adapter: new PlaywrightAdapter(
    config.id, url.href, typeof config.name === 'string' ? config.name : config.id, adapterConfig,
  ) };
}

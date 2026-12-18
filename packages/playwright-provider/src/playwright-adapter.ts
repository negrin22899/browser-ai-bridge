import type { Browser } from 'playwright-core';
import { createHash } from 'node:crypto';
import { BrowserSession } from './browser-session.js';
import { TabManager } from './tab-manager.js';
import { MessageSender } from './message-sender.js';
import { ResponseReader } from './response-reader.js';
import { toSelectorList, type SelectorList } from './selector-utils.js';
import { withRetry } from './retry-logic.js';
import type { ProviderStreamConfig } from './stream-parsers.js';

export interface PlaywrightAdapterConfig {
  selectors: {
    input: SelectorList;
    sendButton: SelectorList;
    response: SelectorList;
    loading?: SelectorList;
  };
  timeouts?: {
    response?: number;
    navigation?: number;
  };
  /** Native SSE stream interception config (real tokens via CDP). */
  stream?: ProviderStreamConfig;
}

/**
 * Playwright Adapter - abstracts browser automation for AI sites.
 *
 * All selectors are ordered fallback lists: if a provider changes its layout,
 * the adapter moves on to the next selector instead of failing on the first
 * hardcoded one.
 */
export class PlaywrightAdapter {
  readonly siteId: string;
  readonly siteUrl: string;
  readonly displayName: string;

  protected tabManager: TabManager;
  protected messageSender: MessageSender;
  protected responseReader: ResponseReader;
  protected config: PlaywrightAdapterConfig;
  private inputSelectors: string[];
  private cancelled = false;
  private targetPageUrl?: string;
  private startPageUrl?: string;

  setStartPageUrl(url: string): void {
    const parsed = new URL(url);
    if (parsed.username || parsed.password || parsed.origin !== new URL(this.siteUrl).origin) throw new Error('Background chat URL must belong to the selected provider');
    this.startPageUrl = parsed.href;
  }

  setTargetPageUrl(url: string): void {
    const parsed = new URL(url);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error('Tab URL must use HTTP(S) without credentials');
    this.targetPageUrl = url;
  }

  constructor(
    siteId: string,
    siteUrl: string,
    displayName: string,
    config: PlaywrightAdapterConfig
  ) {
    this.siteId = siteId;
    this.siteUrl = siteUrl;
    this.displayName = displayName;
    this.config = config;
    this.inputSelectors = toSelectorList(config.selectors.input);

    this.tabManager = new TabManager();
    this.messageSender = new MessageSender(
      config.selectors.input,
      config.selectors.sendButton
    );
    this.responseReader = new ResponseReader({
      responseSelectors: config.selectors.response,
      loadingSelectors: config.selectors.loading,
      timeout: config.timeouts?.response ?? 60000,
      isCancelled: () => this.cancelled,
    });
  }

  setBrowser(browser: Browser): void {
    this.tabManager.setBrowser(browser);
  }

  async createSession(): Promise<BrowserSession> {
    return await withRetry(
      async () => {
        // Prefer a tab the user already has open for this provider
        // (logged-in Google AI Search / Gemini / ChatGPT / …).
        const hostHint = (() => {
          try {
            return new URL(this.siteUrl).hostname.replace(/^www\./, '');
          } catch {
            return this.siteUrl;
          }
        })();
        const patterns = [hostHint, this.siteId, this.siteUrl];
        const session = await this.tabManager.createSession(undefined, {
          urlPatterns: patterns, exactUrl: this.targetPageUrl,
        });

        // Only navigate when we opened a blank/new tab — don't kick the user
        // off the page they already had open.
        {
          const url = session.url || '';
          const isBlank = !url || url === 'about:blank';
          const matches = patterns.some((p) => url.toLowerCase().includes(p.toLowerCase()));
          if (!this.targetPageUrl && (isBlank || !matches || (this.startPageUrl && url !== this.startPageUrl))) {
            await session.navigate(this.startPageUrl ?? this.siteUrl);
          }
        }

        await this.waitForReady(session);
        return session;
      },
      { maxRetries: 0 }
    );
  }

  async waitForReady(session: BrowserSession): Promise<void> {
    try {
      // Wait for any supported input at once; fallback selectors must not add
      // a separate five-second delay each (or multiply across retries).
      await Promise.any(this.inputSelectors.map((selector) => session.waitForSelector(selector, 20000)));
    } catch {
      throw new Error(`Could not find ${this.displayName} input field. The chat did not become ready. `
        + 'A saved login does not guarantee background access; check the visible chat for sign-in or site verification, or use the open-browser connection.');
    }
  }

  async sendMessage(session: BrowserSession, message: string, context?: string, retries = 2): Promise<void> {
    const fullMessage = context ? `${context}\n\n${message}` : message;
    await this.responseReader.captureBaseline(session);

    await withRetry(
      () => this.messageSender.send(session, fullMessage),
      { maxRetries: retries, initialDelay: 500, maxDelay: 2000 }
    );
  }

  async readResponse(session: BrowserSession): Promise<string> {
    this.cancelled = false;
    return await this.responseReader.waitForResponse(session);
  }

  async getConversationMarker(session: BrowserSession): Promise<string | null> {
    // URL + response count/text detect a different conversation or manual chat
    // activity. This snapshot never leaves the machine.
    const page = session.getPage();
    if (!page) return null;
    const state = await page.evaluate(({ responses, loading }) => ({
      loading: loading.some((selector) => {
        try { return Array.from(document.querySelectorAll(selector)).some((el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden'); }
        catch { return false; }
      }),
      responses: responses.map((selector) => {
        try { const elements = document.querySelectorAll(selector); return [elements.length, elements[elements.length - 1]?.textContent?.trim() ?? '']; }
        catch { return [0, '']; }
      }),
    }), { responses: toSelectorList(this.config.selectors.response), loading: this.config.selectors.loading ? toSelectorList(this.config.selectors.loading) : [] });
    if (state.loading) return null;
    return createHash('sha256').update(JSON.stringify([session.id, page.url(), state.responses])).digest('hex');
  }

  async *streamResponse(session: BrowserSession): AsyncIterable<string> {
    this.cancelled = false;
    yield* this.responseReader.streamResponse(session);
  }

  /**
   * Cancel the in-flight response read.
   */
  cancel(): void {
    this.cancelled = true;
  }

  async isReady(session: BrowserSession): Promise<boolean> {
    return await this.messageSender.isReady(session);
  }

  getTabManager(): TabManager {
    return this.tabManager;
  }

  getStreamConfig(): ProviderStreamConfig | undefined {
    return this.config.stream;
  }

  async close(detachOnly = false): Promise<void> {
    await this.tabManager.closeAll(detachOnly);
  }
}

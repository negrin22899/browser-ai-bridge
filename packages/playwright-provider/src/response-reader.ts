import type { BrowserSession } from './browser-session.js';
import { toSelectorList, type SelectorList } from './selector-utils.js';

export interface ResponseReaderOptions {
  /** Ordered selectors for the AI response container. */
  responseSelectors: SelectorList;
  /** Selectors that indicate the response is still being generated. */
  loadingSelectors?: SelectorList;
  /** Live-region selectors used as a fallback when response selectors fail. */
  ariaLiveSelectors?: SelectorList;
  timeout?: number;
  pollInterval?: number;
  /** When this returns true, reads are aborted with a cancellation error. */
  isCancelled?: () => boolean;
}

const DEFAULT_ARIA_LIVE_SELECTORS = [
  '[aria-live="polite"]',
  '[aria-live="assertive"]',
  '[role="status"]',
  '[role="log"]',
];

/**
 * Response Reader - reads AI responses from the chat interface.
 *
 * Reads via multiple strategies with automatic fallback:
 *   1. The last selector that worked (cached across polls).
 *   2. The configured response selectors, in order.
 *   3. aria-live regions as a last resort.
 */
export class ResponseReader {
  private responseSelectors: string[];
  private loadingSelectors: string[];
  private ariaLiveSelectors: string[];
  private timeout: number;
  private pollInterval: number;
  private isCancelled: (() => boolean) | null;
  private cachedSelector: string | null = null;
  private baseline: Map<string, { count: number; text: string }> | null = null;

  async captureBaseline(session: BrowserSession): Promise<void> {
    this.baseline = new Map();
    for (const selector of [...this.responseSelectors, ...this.ariaLiveSelectors]) {
      this.baseline.set(selector, await this.readCandidate(session, selector));
    }
  }

  constructor(options: ResponseReaderOptions) {
    this.responseSelectors = toSelectorList(options.responseSelectors);
    this.loadingSelectors = options.loadingSelectors ? toSelectorList(options.loadingSelectors) : [];
    this.ariaLiveSelectors = options.ariaLiveSelectors
      ? toSelectorList(options.ariaLiveSelectors)
      : DEFAULT_ARIA_LIVE_SELECTORS;
    this.timeout = options.timeout ?? 60000;
    this.pollInterval = options.pollInterval ?? 500;
    this.isCancelled = options.isCancelled ?? null;
  }

  async waitForResponse(session: BrowserSession): Promise<string> {
    this.cachedSelector = null;
    const startTime = Date.now();
    let lastContent = '';
    let stableCount = 0;
    const baseline = this.baseline;
    this.baseline = null;

    while (Date.now() - startTime < this.timeout) {
      if (this.isCancelled?.()) {
        throw new Error('Request cancelled');
      }
      if (!session.isActive) throw new Error('Chat tab closed while waiting for a response');

      if (this.loadingSelectors.length > 0) {
        const isLoading = await this.isLoading(session);
        if (isLoading) {
          stableCount = 0;
          await this.wait(this.pollInterval);
          continue;
        }
      }

      const content = await this.getLatestResponse(session, baseline);

      if (content === lastContent && content.length > 0) {
        stableCount++;
        if (stableCount >= 3) {
          return content;
        }
      } else {
        stableCount = 0;
        lastContent = content;
      }

      await this.wait(this.pollInterval);
    }

    throw new Error('Response timeout');
  }

  async getLatestResponse(session: BrowserSession, baseline: Map<string, { count: number; text: string }> | null = null): Promise<string> {
    if (baseline) {
      for (const selector of [...this.responseSelectors, ...this.ariaLiveSelectors]) {
        const current = await this.readCandidate(session, selector);
        const previous = baseline.get(selector);
        if (current.text && (!previous || current.count > previous.count || current.text !== previous.text)) return current.text;
      }
      return '';
    }
    // 1. Cached selector from a previous successful poll.
    if (this.cachedSelector) {
      const text = await this.readLastFromSelector(session, this.cachedSelector);
      if (text) {
        return text;
      }
      // The cached selector stopped matching; rediscover.
      this.cachedSelector = null;
    }

    // 2. Configured response selectors, in order.
    for (const selector of this.responseSelectors) {
      const text = await this.readLastFromSelector(session, selector);
      if (text) {
        this.cachedSelector = selector;
        return text;
      }
    }

    // 3. Live regions as a fallback.
    for (const selector of this.ariaLiveSelectors) {
      const text = await this.readLastFromSelector(session, selector);
      if (text) {
        return text;
      }
    }

    return '';
  }

  async getAllResponses(session: BrowserSession, deduplicate = true): Promise<string[]> {
    const responses: string[] = [];

    for (const selector of this.responseSelectors) {
      try {
        const elements = await session.$$(selector);
        for (const element of elements) {
          const text = (await element.textContent()) ?? '';
          const trimmed = text.trim();
          if (trimmed && (!deduplicate || !responses.includes(trimmed))) {
            responses.push(trimmed);
          }
        }
      } catch {
        // Skip broken selector
      }
    }

    return responses;
  }

  private async readLastFromSelector(session: BrowserSession, selector: string): Promise<string> {
    return (await this.readCandidate(session, selector)).text;
  }

  private async readCandidate(session: BrowserSession, selector: string): Promise<{ count: number; text: string }> {
    try {
      const elements = await session.$$(selector);
      if (elements.length === 0) return { count: 0, text: '' };

      const lastElement = elements[elements.length - 1];
      const text = (await lastElement.textContent()) ?? '';
      return { count: elements.length, text: text.trim() };
    } catch {
      return { count: 0, text: '' };
    }
  }

  private async isLoading(session: BrowserSession): Promise<boolean> {
    for (const selector of this.loadingSelectors) {
      try {
        const loading = await session.$(selector);
        if (loading) {
          const visible = await loading.isVisible().catch(() => false);
          if (visible) {
            return true;
          }
        }
      } catch {
        // Try next selector
      }
    }
    return false;
  }

  /**
   * DOM fallback for a streaming request. Native network streams are handled
   * by the provider; this path yields only the complete fresh DOM answer.
   */
  async *streamResponse(session: BrowserSession): AsyncIterable<string> {
    // Native SSE provides token streaming when available. The DOM fallback
    // buffers a complete fresh answer; old DOM content is never a new delta.
    yield await this.waitForResponse(session);
  }

  private wait(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}

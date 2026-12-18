import type {
  Provider,
  ProviderStatus,
  ProviderType,
  ProviderCapabilities,
  HealthCheckResult,
  ChatCompletionRequest,
  ChatCompletionResponse,
  ChatCompletionChunk,
  ToolDescription,
} from '@bab/protocol';
import { DEFAULT_CAPABILITIES } from '@bab/protocol';
import { chromium, type Browser } from 'playwright-core';
import type { PlaywrightAdapter } from './playwright-adapter.js';
import type { BrowserSession } from './browser-session.js';
import { getBrowserInfo, type BrowserId } from './browsers.js';
import { withRetry, withConnectionRetry } from './retry-logic.js';
import { CDPClient } from './cdp-client.js';
import { CdpTokenStream } from './stream-interceptor.js';
import { ProviderBlockError, type BlockErrorCode } from './stream-parsers.js';
import {
  ensureAppProfileDir,
  loadAuthCookies,
  toPlaywrightCookies,
  hasGoogleSessionCookies,
} from './app-profile.js';
import { snapshotChromeCookies, chromeLooksSignedIn, readChromeAccountHint } from './chrome-profile.js';
import { validateCdpUrl } from './connection.js';
import { ConversationContext, type PromptDelivery } from './conversation-context.js';

export interface PlaywrightProviderOptions {
  id: string;
  name: string;
  adapter: PlaywrightAdapter;
  headless?: boolean;
  /** Browser to drive: chrome | edge | brave | opera | vivaldi | chromium. Default: chrome. */
  browser?: BrowserId;
  executablePath?: string;
  useExistingProfile?: boolean;
  userDataDir?: string;
  cdpPort?: number;
  connectionMode?: 'auto' | 'managed' | 'cdp';
  cdpUrl?: string;
  tabUrl?: string;
}

/**
 * Playwright Provider - implements Provider interface using Playwright
 */
export class PlaywrightProvider implements Provider {
  readonly id: string;
  readonly name: string;
  readonly type: ProviderType = 'browser';

  private _status: ProviderStatus = 'disconnected';
  private browser: Browser | null = null;
  private adapter: PlaywrightAdapter;
  private session: BrowserSession | null = null;
  private tools: ToolDescription[] = [];
  private headless: boolean;
  private browserId: BrowserId;
  private executablePath?: string;
  private useExistingProfile: boolean;
  private userDataDir?: string;
  private cdpPort: number;
  private blockError: BlockErrorCode | null = null;
  private connectionMode: 'auto' | 'managed' | 'cdp';
  private cdpUrl: string;
  private attached = false;
  private connectionError: string | null = null;
  private conversationContext = new ConversationContext();
  private promptDelivery: PromptDelivery | null = null;

  constructor(options: PlaywrightProviderOptions) {
    this.id = options.id;
    this.name = options.name;
    this.adapter = options.adapter;
    this.headless = options.headless ?? true;
    this.browserId = options.browser ?? 'chrome';
    this.executablePath = options.executablePath;
    this.useExistingProfile = options.useExistingProfile ?? true;
    this.userDataDir = options.userDataDir;
    this.cdpPort = options.cdpPort ?? 9222;
    this.connectionMode = options.connectionMode ?? 'auto';
    this.cdpUrl = validateCdpUrl(options.cdpUrl ?? `http://127.0.0.1:${this.cdpPort}`);
    if (options.tabUrl) {
      if (this.connectionMode === 'managed') this.adapter.setStartPageUrl(options.tabUrl);
      else this.adapter.setTargetPageUrl(options.tabUrl);
    }
  }

  get status(): ProviderStatus {
    return this._status;
  }

  async connect(): Promise<void> {
    if (this._status === 'connected') {
      return;
    }

    this._status = 'connecting';
    this.conversationContext.clear();

    try {
      this.browser = await withConnectionRetry(
        () => this.launchBrowser(),
        this.id,
        { maxRetries: 2, initialDelay: 1000, maxDelay: 5000 }
      );

      // Set browser in adapter
      if (this.browser) {
        this.adapter.setBrowser(this.browser);
      }

      // Create session and navigate to site
      this.session = await this.adapter.createSession();

      this._status = 'connected';
      this.connectionError = null;
    } catch (error) {
      this._status = 'error';
      this.connectionError = error instanceof Error ? error.message : String(error);
      throw error;
    }
  }

  private async launchBrowser(): Promise<Browser> {
    if (this.connectionMode === 'cdp') {
      const browser = await chromium.connectOverCDP(this.cdpUrl, { timeout: 10000 });
      this.attached = true;
      return browser;
    }
    const info = getBrowserInfo(this.browserId);
    const executablePath = this.executablePath || info?.executablePath || '';
    const userDataDir = this.userDataDir || ensureAppProfileDir();
    if (!executablePath) {
      throw new Error(
        `${info?.name ?? this.browserId} is not installed. ` +
        `Install it or pick another browser in Settings.`
      );
    }

    if (this.connectionMode === 'managed') {
      const context = await chromium.launchPersistentContext(userDataDir, {
        executablePath, headless: this.headless,
      });
      console.log('[browser] Dedicated profile ready');
      return this.wrapContext(context);
    }

    if (!this.useExistingProfile) {
      return chromium.launch({ headless: this.headless, executablePath });
    }

    // 1) User's Chrome via CDP if it was started with --remote-debugging-port.
    try {
      const browser = await chromium.connectOverCDP(`http://127.0.0.1:${this.cdpPort}`);
      this.attached = true;
      console.log('[browser] Attached to user Chrome (CDP)');
      return browser;
    } catch {
      // not exposed
    }

    // 2) Copy cookie DB from the real Chrome profile (never kills Chrome /
    //    never closes tabs) and run headless with that login.
    try {
      const account = readChromeAccountHint();
      const snap = !this.userDataDir && ['gemini', 'google-ai'].includes(this.adapter.siteId)
        ? snapshotChromeCookies(userDataDir) : false;
      if (snap) {
        console.log('[browser] Using Chrome profile snapshot%s', account ? ` (${account})` : '');
      }
    } catch {
      // best-effort
    }

    const cookies = toPlaywrightCookies(loadAuthCookies());
    const hasAuth = ['gemini', 'google-ai'].includes(this.adapter.siteId)
      && cookies.length > 0 && hasGoogleSessionCookies();
    const headless = this.headless;

    try {
      const context = await chromium.launchPersistentContext(userDataDir, {
        headless,
        executablePath,
        args: [
          '--no-first-run',
          '--no-default-browser-check',
          '--disable-blink-features=AutomationControlled',
        ],
      });
      if (hasAuth) {
        try {
          await context.addCookies(cookies as never);
        } catch (e) {
          console.warn('[browser] addCookies failed:', e);
        }
      }
      console.log('[browser] Started browser on app profile');
      return context.browser() ?? (this.wrapContext(context) as unknown as Browser);
    } catch (error) {
      console.warn('[browser] profile launch failed:', error);
    }

    // 3) Isolated headless (no login).
    console.warn('[browser] Launching isolated headless Chrome');
    return await chromium.launch({
      headless: this.headless,
      executablePath,
    });
  }

  /** Minimal Browser wrapper around a persistent context. */
  private wrapContext(context: import('playwright-core').BrowserContext): Browser {
    return {
      contexts: () => [context],
      newPage: () => context.newPage(),
      close: async () => {
        await context.close().catch(() => {});
      },
      isConnected: () => true,
      on: () => {},
      off: () => {},
    } as unknown as Browser;
  }

  // (persistent-context wrapper removed — attach path uses CDP on the
  //  user's real Chrome profile via chrome-attach.ts)

  /**
   * Return the active session, recreating it if the tab was closed.
   */
  private async ensureSession(): Promise<BrowserSession> {
    try {
      if (this.session && this.session.isActive) {
        return this.session;
      }
    } catch {
      // Fall through to recreate
    }

    console.warn('Browser session no longer active, recreating...');
    this.conversationContext.clear();
    this.session = await withRetry(
      () => this.adapter.createSession(),
      { maxRetries: 2, initialDelay: 500, maxDelay: 2000 }
    );
    return this.session;
  }

  async disconnect(): Promise<void> {
    this.conversationContext.clear();
    if (this._status === 'disconnected') {
      return;
    }

    try {
      if (this.session) {
        if (this.attached) await this.session.detach();
        else await this.session.close();
        this.session = null;
      }

      await this.adapter.close(this.attached);
      if (this.browser) {
        await this.browser.close();
        this.browser = null;
      }

      this.attached = false;
      this._status = 'disconnected';
    } catch (error) {
      this._status = 'error';
      throw error;
    }
  }

  async probe(prompt = 'Hello'): Promise<ChatCompletionResponse> {
    return this.send({ model: this.id, messages: [{ role: 'user', content: prompt }] }, { singleAttempt: true });
  }

  async send(request: ChatCompletionRequest, options?: { singleAttempt?: boolean }): Promise<ChatCompletionResponse> {
    if (this._status !== 'connected') {
      throw new Error('Provider not connected');
    }

    this._status = 'busy';

    try {
      // Recreate the tab if it was closed since the last request.
      const session = await this.ensureSession();

      const turn = this.conversationContext.prepare(request, await this.contextMarker(session));
      this.promptDelivery = turn.stats;

      // Attach CDP interception BEFORE sending so the SSE response is captured.
      // The visible diagnostic verifies the page itself, without waiting for
      // native stream formats that may have changed independently of the DOM.
      const capture = options?.singleAttempt || request.tools?.length ? null : await this.captureCdpStream(session);

      // Send message to AI with context
      await this.adapter.sendMessage(session, turn.message, turn.context, options?.singleAttempt ? 0 : 2);

      // Prefer the real token stream captured from the network; fall back to
      // DOM reading when nothing was captured or the stream did not complete.
      let responseText: string | null = null;
      try {
        if (capture) {
          // 4s grace: if the native stream never starts, fall back to DOM.
          responseText = await capture.stream.collect(120000, 4000);
        }
      } finally {
        if (capture) await capture.dispose();
      }

      if (responseText === null) {
        responseText = await this.adapter.readResponse(session);
      }

      this.conversationContext.commit(request, await this.contextMarker(session), responseText, turn.revision);

      this.blockError = null;
      this._status = 'connected';

      return {
        id: `pw-${Date.now()}`,
        object: 'chat.completion',
        created: Date.now(),
        model: request.model,
        choices: [{
          index: 0,
          message: { role: 'assistant', content: responseText },
          finish_reason: 'stop',
        }],
      };
    } catch (error) {
      this.conversationContext.clear();
      this._status = 'error';
      if (error instanceof ProviderBlockError) {
        this.blockError = error.code;
      }
      throw error;
    }
  }

  async *stream(request: ChatCompletionRequest): AsyncIterable<ChatCompletionChunk> {
    if (this._status !== 'connected') {
      throw new Error('Provider not connected');
    }

    this._status = 'busy';
    const chunkId = `pw-${Date.now()}`;
    let completed = false;

    try {
      // Recreate the tab if it was closed since the last request.
      const session = await this.ensureSession();

      const turn = this.conversationContext.prepare(request, await this.contextMarker(session));
      this.promptDelivery = turn.stats;
      let responseText = '';

      // Attach CDP interception BEFORE sending so the SSE response is captured.
      const capture = await this.captureCdpStream(session);

      const makeChunk = (content: string): ChatCompletionChunk => ({
        id: chunkId,
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: request.model,
        choices: [{
          index: 0,
          delta: {
            role: 'assistant',
            content,
          },
          finish_reason: null,
        }],
      });

      const finalChunk: ChatCompletionChunk = {
        id: chunkId,
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: request.model,
        choices: [{
          index: 0,
          delta: {},
          finish_reason: 'stop',
        }],
      };

      // Send message to AI with context
      await this.adapter.sendMessage(session, turn.message, turn.context);

      if (capture) {
        try {
          // Give the native stream a short grace period to produce a token;
          // if nothing arrives, fall back to DOM reading.
          const first = await capture.stream.take(4000);
          if (first !== null) {
            responseText += first;
            yield makeChunk(first);
            for await (const token of capture.stream.tokens()) {
              responseText += token;
              yield makeChunk(token);
            }
            this.conversationContext.commit(request, await this.contextMarker(session), responseText, turn.revision);
            completed = true;
            yield finalChunk;
            this.blockError = null;
            this._status = 'connected';
            return;
          }
        } finally {
          await capture.dispose();
        }
      }

      // Fallback: read from DOM as the response renders.
      for await (const chunk of this.adapter.streamResponse(session)) {
        responseText += chunk;
        yield makeChunk(chunk);
      }

      this.conversationContext.commit(request, await this.contextMarker(session), responseText, turn.revision);
      completed = true;

      yield finalChunk;

      this.blockError = null;
      this._status = 'connected';
    } catch (error) {
      this.conversationContext.clear();
      this._status = 'error';
      if (error instanceof ProviderBlockError) {
        this.blockError = error.code;
      }
      throw error;
    } finally {
      if (!completed) this.conversationContext.clear();
      if (this._status === 'busy') this._status = 'connected';
    }
  }

  async health(): Promise<HealthCheckResult> {
    try {
      if (this._status === 'connecting') {
        return { healthy: false, details: { status: 'connecting' } };
      }
      if (this._status === 'error' && this.connectionError) {
        return { healthy: false, error: this.connectionError, details: { status: this._status } };
      }
      // A block (auth/rate-limit/CAPTCHA) is an explicit, actionable failure.
      if (this.blockError) {
        return {
          healthy: false,
          error: blockErrorMessage(this.blockError),
          details: {
            status: this._status,
            blockError: this.blockError,
          },
        };
      }

      // Honest session check for Google providers.
      const isGoogle = /google|gemini/i.test(this.id) || /google|gemini/i.test(this.adapter.siteUrl);
      if (isGoogle) {
        const cookiesOk = hasGoogleSessionCookies();
        const chromeOk = chromeLooksSignedIn();
        if (!cookiesOk && !chromeOk && this._status !== 'connected') {
          return {
            healthy: false,
            error: 'Not signed in to Google — open Chrome once (your profile) and press "Open site"',
            details: { status: this._status, needsAuth: true, account: readChromeAccountHint() || undefined },
          };
        }
      }

      if (this._status === 'disconnected') {
        return {
          healthy: false,
          error: 'Not connected',
        };
      }

      if (!this.session) {
        return {
          healthy: false,
          error: 'No active session',
        };
      }

      const isReady = await this.adapter.isReady(this.session);

      return {
        healthy: isReady,
        details: {
          status: this._status,
          sessionId: this.session.id,
          url: this.session.url,
          ...(this.promptDelivery ? { promptDelivery: this.promptDelivery } : {}),
        },
      };
    } catch (error) {
      return {
        healthy: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  setTools(tools: ToolDescription[]): void {
    this.tools = tools;
  }

  getTools(): ToolDescription[] {
    return this.tools;
  }

  getCapabilities(): ProviderCapabilities {
    return {
      ...DEFAULT_CAPABILITIES,
      streaming: true,
      markdown: true,
      codeGeneration: true,
    };
  }

  cancel(): void {
    this.conversationContext.clear();
    this.adapter.cancel();
  }

  private async contextMarker(session: BrowserSession): Promise<string | null> {
    try { return await this.adapter.getConversationMarker?.(session) ?? null; }
    catch { return null; } // Cannot verify browser state: resend full context.
  }

  getAdapter(): PlaywrightAdapter {
    return this.adapter;
  }

  getSession(): BrowserSession | null {
    return this.session;
  }

  /** Last detected block code (auth_required/rate_limited/captcha), if any. */
  getBlockError(): BlockErrorCode | null {
    return this.blockError;
  }

  /**
   * Attach CDP network interception for the provider's native SSE stream.
   * Returns null when CDP is unavailable or the provider has no stream config.
   */
  private async captureCdpStream(
    session: BrowserSession
  ): Promise<{ stream: CdpTokenStream; dispose: () => Promise<void> } | null> {
    try {
      const page = session.getPage();
      if (!page) return null;

      const config = this.adapter.getStreamConfig();
      if (!config) return null;

      const cdp = new CDPClient();
      await cdp.attach(page);
      const stream = new CdpTokenStream(
        cdp.captureStream(config.urlPatterns),
        config.createParser()
      );

      return {
        stream,
        dispose: async () => {
          await cdp.detach();
        },
      };
    } catch {
      return null;
    }
  }
}

function blockErrorMessage(code: BlockErrorCode): string {
  switch (code) {
    case 'auth_required':
      return 'Authentication required — re-login in the browser';
    case 'rate_limited':
      return 'Rate limited by provider';
    case 'captcha':
      return 'CAPTCHA challenge detected';
    default:
      return 'Provider blocked the request';
  }
}

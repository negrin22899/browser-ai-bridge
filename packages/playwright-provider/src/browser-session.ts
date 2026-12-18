import type { Page, ElementHandle } from 'playwright-core';

/**
 * Browser Session - manages a single browser tab/page
 */
export class BrowserSession {
  readonly id: string;
  private page: Page | null = null;
  private _url: string = '';
  private _title: string = '';
  private _createdAt: number;

  constructor(id: string) {
    this.id = id;
    this._createdAt = Date.now();
  }

  get url(): string {
    return this._url;
  }

  get title(): string {
    return this._title;
  }

  get createdAt(): number {
    return this._createdAt;
  }

  get isActive(): boolean {
    return this.page !== null && !this.page.isClosed();
  }

  /** Expose the underlying Playwright page for CDP attach. */
  getPage(): Page | null {
    return this.page;
  }

  async attach(page: Page): Promise<void> {
    this.page = page;
    this._url = page.url();
    this._title = await page.title().catch(() => '');
  }

  async detach(): Promise<void> {
    this.page = null;
  }

  async navigate(url: string): Promise<void> {
    if (!this.page) {
      throw new Error('Session not attached to a page');
    }
    await this.page.goto(url, { waitUntil: 'domcontentloaded' });
    this._url = url;
    this._title = await this.page.title();
  }

  async getContent(): Promise<string> {
    if (!this.page) {
      throw new Error('Session not attached to a page');
    }
    return await this.page.content();
  }

  async waitForSelector(selector: string, timeout?: number): Promise<void> {
    if (!this.page) {
      throw new Error('Session not attached to a page');
    }
    await this.page.waitForSelector(selector, { timeout });
  }

  async click(selector: string): Promise<void> {
    if (!this.page) {
      throw new Error('Session not attached to a page');
    }

    // Use a browser input event: modern composers can ignore untrusted DOM
    // clicks. Playwright also waits until the button is actually actionable.
    await this.page.locator(selector).click({ timeout: 10000 });
  }

  async fill(selector: string, value: string): Promise<void> {
    if (!this.page) {
      throw new Error('Session not attached to a page');
    }
    await this.page.fill(selector, value);
  }

  async type(selector: string, text: string): Promise<void> {
    if (!this.page) {
      throw new Error('Session not attached to a page');
    }
    await this.page.type(selector, text);
  }

  async typeInto(selector: string, text: string): Promise<void> {
    if (!this.page) {
      throw new Error('Session not attached to a page');
    }
    const el = await this.page.$(selector);
    if (!el) throw new Error(`Element not found: ${selector}`);

    const tagName = await el.evaluate((e) => e.tagName.toLowerCase());
    const isContentEditable = await el.evaluate((e) => (e as HTMLElement).isContentEditable);

    if (tagName === 'textarea' || tagName === 'input') {
      await this.page.fill(selector, text);
    } else if (isContentEditable) {
      // Filling dispatches one edit. Typing newline key presses can submit a
      // chat composer repeatedly and split an IDE prompt into separate turns.
      await el.fill(text);
    } else {
      await el.click();
      await this.page.keyboard.insertText(text);
    }
  }

  async pressKey(key: string): Promise<void> {
    if (!this.page) {
      throw new Error('Session not attached to a page');
    }
    await this.page.keyboard.press(key);
  }

  async getText(selector: string): Promise<string> {
    if (!this.page) {
      throw new Error('Session not attached to a page');
    }
    return await this.page.textContent(selector) ?? '';
  }

  async $(selector: string): Promise<ElementHandle | null> {
    if (!this.page) {
      throw new Error('Session not attached to a page');
    }
    return await this.page.$(selector);
  }

  async $$(selector: string): Promise<ElementHandle[]> {
    if (!this.page) {
      throw new Error('Session not attached to a page');
    }
    return await this.page.$$(selector);
  }

  async close(): Promise<void> {
    if (this.page) {
      await this.page.close();
      this.page = null;
    }
  }
}

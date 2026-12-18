import { afterEach, expect, it, vi } from 'vitest';
import { MessageSender } from './message-sender.js';
import type { BrowserSession } from './browser-session.js';
afterEach(() => vi.useRealTimers());

it('waits for the send button to mount and enable after a composer update', async () => {
  vi.useFakeTimers();
  let mounted = false; let enabled = false;
  setTimeout(() => { mounted = true; }, 250);
  setTimeout(() => { enabled = true; }, 500);
  const clicked = vi.fn(); const enter = vi.fn();
  const input = { isVisible: async () => true };
  const button = { isVisible: async () => true, evaluate: async () => enabled };
  const session = {
    waitForSelector: async () => {}, typeInto: async () => {},
    $: async (selector: string) => selector === 'textarea' ? input : mounted ? button : null,
    click: clicked, pressKey: enter,
  } as unknown as BrowserSession;
  const pending = new MessageSender('textarea', 'button').send(session, 'IDE request');
  await vi.advanceTimersByTimeAsync(800); await pending;
  expect(clicked).toHaveBeenCalledOnce();
  expect(enter).not.toHaveBeenCalled();
});

it('sends through a ready fallback input without waiting for missing selectors', async () => {
  vi.useFakeTimers();
  const visible = { isVisible: async () => true, evaluate: async () => true };
  const typed = vi.fn(); const clicked = vi.fn();
  const session = {
    waitForSelector: (selector: string) => selector === '.missing'
      ? new Promise((_resolve, reject) => setTimeout(() => reject(new Error('missing')), 10000)) : Promise.resolve(),
    $: async (selector: string) => selector === '.missing' ? null : visible,
    typeInto: typed, click: clicked,
  } as unknown as BrowserSession;
  const pending = new MessageSender(['.missing', 'textarea'], 'button').send(session, 'Hello');
  await vi.advanceTimersByTimeAsync(200);
  await pending;
  expect(typed).toHaveBeenCalledWith('textarea', 'Hello');
  expect(clicked).toHaveBeenCalledOnce();
});

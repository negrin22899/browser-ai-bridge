import { afterEach, expect, it, vi } from 'vitest';
import { ResponseReader } from './response-reader.js';
import type { BrowserSession } from './browser-session.js';

afterEach(() => vi.useRealTimers());

it('waits for a new answer and accepts an appended answer identical to the previous one', async () => {
  vi.useFakeTimers();
  const answers = ['Hello back'];
  const session = { isActive: true, $$: async (selector: string) => selector === '.answer'
    ? answers.map((text) => ({ textContent: async () => text })) : [] } as unknown as BrowserSession;
  const reader = new ResponseReader({ responseSelectors: '.answer', pollInterval: 100, timeout: 5000 });
  await reader.captureBaseline(session);
  let completed = false;
  const pending = reader.waitForResponse(session).then((text) => { completed = true; return text; });
  await vi.advanceTimersByTimeAsync(1000);
  expect(completed).toBe(false);
  answers.push('Hello back');
  await vi.advanceTimersByTimeAsync(1000);
  expect(await pending).toBe('Hello back');
});

it('reads the fresh fallback instead of an unchanged preferred selector', async () => {
  vi.useFakeTimers();
  const answers: Record<string, string[]> = { '.old': ['Old title'], '.new': ['Old title'] };
  const session = { isActive: true, $$: async (s: string) => (answers[s] ?? []).map(text => ({ textContent: async () => text })) } as unknown as BrowserSession;
  const reader = new ResponseReader({ responseSelectors: ['.old', '.new'], pollInterval: 100 });
  await reader.captureBaseline(session);
  answers['.new'].push('Fresh answer');
  const pending = reader.waitForResponse(session);
  await vi.advanceTimersByTimeAsync(500);
  expect(await pending).toBe('Fresh answer');
});

it('does not stream a previous title while waiting for the new answer to finish', async () => {
  vi.useFakeTimers();
  const answers = ['Previous title']; let loading = false;
  const session = { isActive: true,
    $$: async (s: string) => s === '.answer' ? answers.map(text => ({ textContent: async () => text })) : [],
    $: async () => loading ? { isVisible: async () => true } : null,
  } as unknown as BrowserSession;
  const reader = new ResponseReader({ responseSelectors: '.answer', loadingSelectors: '.loading', pollInterval: 100 });
  await reader.captureBaseline(session);
  const chunks: string[] = [];
  const pending = (async () => { for await (const text of reader.streamResponse(session)) chunks.push(text); })();
  await vi.advanceTimersByTimeAsync(800); expect(chunks).toEqual([]);
  answers.push('New answer'); loading = true;
  await vi.advanceTimersByTimeAsync(800); expect(chunks).toEqual([]);
  loading = false;
  await vi.advanceTimersByTimeAsync(500); await pending;
  expect(chunks).toEqual(['New answer']);
});

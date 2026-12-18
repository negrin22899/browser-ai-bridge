import { createHash } from 'node:crypto';
import type { ChatCompletionRequest, Message } from '@bab/protocol';

export interface PromptDelivery {
  mode: 'full' | 'delta';
  sentChars: number;
  fullChars: number;
  savedChars: number;
}

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const stable = (value: unknown): unknown => Array.isArray(value) ? value.map(stable)
  : value !== null && typeof value === 'object' ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, stable(item)])) : value;

function matchesResponse(message: Message | undefined, response: string): boolean {
  if (message?.role !== 'assistant') return false;
  if (!message.tool_calls?.length) return message.content === response;
  try {
    const raw = JSON.parse(response.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''));
    if (!Array.isArray(raw.actions)) return false;
    return JSON.stringify(stable(raw.actions.map((action: { tool: string; params?: unknown }) => ({ tool: action.tool, params: action.params ?? {} }))))
      === JSON.stringify(stable(message.tool_calls.map((call) => ({ tool: call.function.name, params: JSON.parse(call.function.arguments) }))));
  } catch { return false; }
}

/** Only omit a prefix already delivered successfully to the unchanged chat. */
export class ConversationContext {
  private previous: { messages: string[]; signature: string; marker: string; response: string } | null = null;
  private revision = 0;

  clear(): void { this.previous = null; this.revision++; }

  prepare(request: ChatCompletionRequest, marker: string | null): { message: string; context?: string; revision: number; stats: PromptDelivery } {
    const signature = this.signature(request);
    const fingerprints = request.messages.map(hash);
    const previous = this.previous;
    const delta = !!(marker && previous && marker === previous.marker && signature === previous.signature
      && fingerprints.length > previous.messages.length
      && previous.messages.every((item, index) => fingerprints[index] === item)
      && matchesResponse(request.messages[previous.messages.length], previous.response));
    let messages = delta ? request.messages.slice(previous!.messages.length) : request.messages;
    // The browser has already produced this exact text; retain native tool-call
    // messages because their IDs may have been assigned by the calling client.
    if (delta && messages[0]?.role === 'assistant' && !messages[0].tool_calls?.length
      && messages[0].content === previous!.response && messages.length > 1) messages = messages.slice(1);
    const tools = request.tool_choice !== 'none' && !!request.tools?.length;
    const turn = this.render(messages, tools, delta);
    const full = delta ? this.render(request.messages, tools, false) : turn;
    const length = (item: typeof turn) => item.message.length + (item.context ? item.context.length + 2 : 0);
    const sentChars = length(turn); const fullChars = length(full);
    return { ...turn, revision: this.revision, stats: { mode: delta ? 'delta' : 'full', sentChars, fullChars, savedChars: fullChars - sentChars } };
  }

  commit(request: ChatCompletionRequest, marker: string | null, response: string, revision = this.revision): void {
    if (revision !== this.revision) return;
    this.previous = marker ? { messages: request.messages.map(hash), signature: this.signature(request), marker, response } : null;
  }

  private signature(request: ChatCompletionRequest): string {
    return hash({ model: request.model, tools: request.tools, tool_choice: request.tool_choice });
  }

  private render(messages: Message[], tools: boolean, delta: boolean): { message: string; context?: string } {
    const last = messages.at(-1);
    const parts = messages.slice(0, -1).map((message) => {
      if (message.role === 'assistant' && message.tool_calls?.length) return `[Assistant tool calls]: ${JSON.stringify(message.tool_calls)}`;
      if (message.role === 'tool') return `[Tool result ${message.tool_call_id ?? message.name ?? ''}]: ${message.content ?? ''}`;
      return `[${message.role[0].toUpperCase() + message.role.slice(1)}]: ${message.content ?? ''}`;
    });
    let message = last?.role === 'tool'
      ? `Tool result for ${last.tool_call_id ?? last.name ?? 'IDE tool'}:\n${last.content ?? ''}`
      : last?.content ?? '';
    if (tools) message = `${delta ? 'Continue the current IDE task' : 'Current IDE task'}:\n${message}\n\nReturn actions JSON for external tools, or the final answer when done.`;
    return { message, ...(parts.length ? { context: parts.join('\n') } : {}) };
  }
}

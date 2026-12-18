import type {
  ChatCompletionChunk,
  ChatCompletionRequest,
  ChatCompletionResponse,
  Message,
  ToolCall,
} from '@bab/protocol';
import type { Provider } from '@bab/protocol';
import type { Runtime } from '@bab/runtime';
import { randomUUID } from 'node:crypto';
import type { Logger, EventBus } from '@bab/core';

export interface ToolLoopOptions {
  maxIterations?: number;
  /** Called for every message the loop appends (for session recording). */
  onMessage?: (message: Message) => void;
  /** Emits loop.* lifecycle events for the dashboard debugger timeline. */
  eventBus?: EventBus;
}

interface Action {
  id?: string;
  tool: string;
  params?: Record<string, unknown>;
}

const DEFAULT_MAX_ITERATIONS = 4;
const MAX_JSON_REPAIRS = 2;

const REPAIR_PROMPT =
  'Your previous response contained a malformed or truncated JSON actions block. ' +
  'Reply with either valid JSON in the form {"actions":[{"tool":"...","params":{...}}]} ' +
  'or your final answer in plain text.';

/**
 * Execute a chat request with a real tool loop.
 *
 * The provider is asked repeatedly until it produces a final answer
 * without tool calls. Tool calls are resolved through the Runtime
 * (PermissionEngine + ToolDispatcher) and results are fed back.
 */
export async function runToolLoop(
  provider: Provider,
  runtime: Runtime | undefined,
  logger: Logger,
  request: ChatCompletionRequest,
  sessionId: string,
  options?: ToolLoopOptions
): Promise<ChatCompletionResponse> {
  const maxIterations = options?.maxIterations ?? DEFAULT_MAX_ITERATIONS;
  const messages: Message[] = [...request.messages];
  let lastResponse: ChatCompletionResponse | null = null;
  let repairs = 0;
  const startedAt = Date.now();

  options?.eventBus?.emit('loop.started', {
    sessionId,
    model: request.model,
    messageCount: messages.length,
  });

  for (let iteration = 0; iteration < maxIterations; iteration++) {
    const response = await provider.send({ ...request, messages });
    lastResponse = response;

    const choice = response.choices[0];
    if (!choice?.message) {
      options?.eventBus?.emit('loop.final', {
        sessionId,
        iterations: iteration + 1,
        duration: Date.now() - startedAt,
      });
      return response;
    }

    const calls = extractToolCalls(choice.message);
    // Explicit request tools belong to the IDE, even when a name happens to
    // match a tool in the bridge runtime. Browser actions need OpenAI encoding.
    if (request.tools?.length && calls.length) {
      const allowed = new Set(request.tools.map((tool) => tool.function.name));
      const unknown = calls.find((call) => !allowed.has(call.function.name));
      if (unknown) throw new Error(`Provider requested an unadvertised IDE tool: ${unknown.function.name}`);
      const clientCalls = choice.message.tool_calls?.length ? calls
        : calls.map((call) => ({ ...call, id: `call_${randomUUID().replace(/-/g, '')}` }));
      const normalized: ChatCompletionResponse = { ...response, choices: response.choices.map((item, index) => index === 0
        ? { ...item, message: { ...item.message, content: null, tool_calls: clientCalls }, finish_reason: 'tool_calls' } : item) };
      options?.onMessage?.(normalized.choices[0].message);
      options?.eventBus?.emit('loop.final', { sessionId, iterations: iteration + 1, duration: Date.now() - startedAt });
      return normalized;
    }
    if (calls.length === 0) {
      // The provider sometimes returns truncated/malformed actions JSON (common
      // on long code edits). Detect it and ask for a clean retry instead of
      // silently treating it as the final answer.
      const content = choice.message.content ?? '';
      if (repairs < MAX_JSON_REPAIRS && looksLikeBrokenActions(content)) {
        repairs++;
        logger.warn('Malformed actions JSON detected; requesting a retry', {
          sessionId,
          iteration,
          repairs,
        });
        options?.eventBus?.emit('loop.repair', { sessionId, iteration, repairs });
        messages.push({ ...choice.message });
        const repairMessage: Message = { role: 'user', content: REPAIR_PROMPT };
        messages.push(repairMessage);
        options?.onMessage?.({ ...choice.message });
        options?.onMessage?.(repairMessage);
        continue;
      }

      options?.onMessage?.({ ...choice.message });
      options?.eventBus?.emit('loop.final', {
        sessionId,
        iterations: iteration + 1,
        duration: Date.now() - startedAt,
      });
      return response;
    }

    logger.info('Executing tool calls', {
      sessionId,
      iteration,
      tools: calls.map((c) => c.function.name),
    });
    if (!runtime) throw new Error('No runtime available to execute tool calls');
    options?.eventBus?.emit('loop.iteration', {
      sessionId,
      iteration,
      toolCount: calls.length,
      tools: calls.map((c) => c.function.name),
    });

    // Record the assistant tool-call message.
    messages.push({ ...choice.message });
    options?.onMessage?.({ ...choice.message });

    const results: Array<{
      id: string;
      tool: string;
      success: boolean;
      output: string;
      error?: string;
    }> = [];

    for (const call of calls) {
      const params = parseArguments(call.function.arguments);
      const result = await runtime.executeTool(call.function.name, params, sessionId);

      results.push({
        id: call.id,
        tool: call.function.name,
        success: result.success,
        output: result.output,
        error: result.error,
      });
    }

    const resultsMessage: Message = {
      role: 'user',
      content:
        JSON.stringify(
          {
            results,
            summary: `Executed ${results.length} tool(s)`,
          },
          null,
          2
        ) +
        '\n\nContinue using these results. If the task is now complete, reply with your final answer in plain text (no JSON, no actions).',
    };

    const followups: Message[] = provider.type === 'api' && choice.message.tool_calls?.length
      ? results.map((result) => ({ role: 'tool', tool_call_id: result.id, content: JSON.stringify({ results: [result] }) }))
      : [resultsMessage];
    messages.push(...followups);
    for (const message of followups) options?.onMessage?.(message);
  }

  // Maximum iterations reached — return the last response with a note.
  const response = lastResponse as ChatCompletionResponse;
  const message = response.choices[0]?.message;
  if (message) {
    message.content =
      (message.content ?? '') +
      '\n\n[Note: tool execution reached the maximum number of iterations.]';
  }
  options?.eventBus?.emit('loop.final', {
    sessionId,
    iterations: maxIterations,
    duration: Date.now() - startedAt,
  });
  return response;
}

/**
 * Run the tool loop and stream only the final answer as OpenAI-style chunks.
 *
 * Tool iterations execute non-streaming (same as `runToolLoop`); once the
 * provider returns a final answer without tool calls, that answer is emitted
 * as `chat.completion.chunk` deltas followed by a `finish_reason: "stop"` chunk.
 */
export async function* runToolLoopStream(
  provider: Provider,
  runtime: Runtime | undefined,
  logger: Logger,
  request: ChatCompletionRequest,
  sessionId: string,
  options?: ToolLoopOptions
): AsyncIterable<ChatCompletionChunk> {
  const response = await runToolLoop(provider, runtime, logger, request, sessionId, options);

  const id = response.id || `stream-${Date.now()}`;
  const created = Math.floor(Date.now() / 1000);
  const content = response.choices[0]?.message?.content ?? '';
  const toolCalls = response.choices[0]?.message?.tool_calls;
  if (toolCalls?.length) {
    yield { id, object: 'chat.completion.chunk', created, model: response.model,
      choices: [{ index: 0, delta: { role: 'assistant', tool_calls: toolCalls.map((call, index) => ({ ...call, index })) }, finish_reason: null }] };
    yield { id, object: 'chat.completion.chunk', created, model: response.model,
      choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] };
    return;
  }

  yield {
    id,
    object: 'chat.completion.chunk',
    created,
    model: response.model,
    choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }],
  };

  for (const piece of splitIntoChunks(content)) {
    yield {
      id,
      object: 'chat.completion.chunk',
      created,
      model: response.model,
      choices: [{ index: 0, delta: { content: piece }, finish_reason: null }],
    };
  }

  yield {
    id,
    object: 'chat.completion.chunk',
    created,
    model: response.model,
    choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
  };
}

const STREAM_CHUNK_SIZE = 120;

function splitIntoChunks(text: string): string[] {
  if (!text) return [];
  if (text.length <= STREAM_CHUNK_SIZE) return [text];

  const chunks: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + STREAM_CHUNK_SIZE, text.length);
    if (end < text.length) {
      const space = text.lastIndexOf(' ', end);
      if (space > start) {
        end = space + 1;
      }
    }
    chunks.push(text.slice(start, end));
    start = end;
  }
  return chunks;
}

/**
 * Extract tool calls from an assistant message.
 *
 * Supports both the OpenAI `tool_calls` shape and the prompt-negotiation
 * `{"actions": [...]}` JSON shape produced by browser providers.
 */
export function extractToolCalls(message: Message): ToolCall[] {
  if (message.tool_calls && message.tool_calls.length > 0) {
    return message.tool_calls;
  }

  const actions = parseActionsJson(message.content ?? '');
  return actions.map((action, index) => ({
    id: action.id ?? `action-${index}`,
    type: 'function' as const,
    function: {
      name: action.tool,
      arguments: JSON.stringify(action.params ?? {}),
    },
  }));
}

/**
 * Parse the `{"actions": [...]}` negotiation format from raw text,
 * tolerating markdown code fences and surrounding prose.
 */
export function parseActionsJson(text: string): Action[] {
  let candidate = text.trim();

  const fence = candidate.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) {
    candidate = fence[1].trim();
  }

  const parsed = tryParseJson(candidate) ?? tryParseJson(findJsonObject(candidate));
  if (parsed === undefined) return [];

  return extractActions(parsed);
}

function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function findJsonObject(text: string): string {
  const match = text.match(/\{[\s\S]*\}/);
  return match ? match[0] : '';
}

function extractActions(parsed: unknown): Action[] {
  if (Array.isArray(parsed)) {
    return parsed.filter(isAction);
  }
  if (parsed && typeof parsed === 'object' && 'actions' in parsed) {
    const actions = (parsed as { actions: unknown }).actions;
    if (Array.isArray(actions)) {
      return actions.filter(isAction);
    }
  }
  return [];
}

function isAction(value: unknown): value is Action {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { tool?: unknown }).tool === 'string'
  );
}

/**
 * Heuristic for a response that was *trying* to produce an actions JSON block
 * but failed to parse (truncated, malformed, or quoted badly). Only used to
 * trigger a corrective retry, never as a hard signal.
 */
export function looksLikeBrokenActions(text: string): boolean {
  if (!text) return false;
  if (parseActionsJson(text).length > 0) return false;
  return text.includes('"actions"') || text.includes('"tool"') || text.includes('{"');
}

function parseArguments(args: string): Record<string, unknown> {
  if (!args) return {};
  try {
    const parsed = JSON.parse(args);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Invalid JSON arguments
  }
  return {};
}

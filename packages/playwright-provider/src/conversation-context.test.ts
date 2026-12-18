import { expect, it } from 'vitest';
import type { ChatCompletionRequest } from '@bab/protocol';
import { ConversationContext } from './conversation-context.js';

const initial: ChatCompletionRequest = { model: 'browser', messages: [
  { role: 'system', content: 'Keep project constraints. '.repeat(200) },
  { role: 'user', content: 'Read marker.txt' },
] };
const next: ChatCompletionRequest = { ...initial, messages: [...initial.messages,
  { role: 'assistant', content: 'Done reading' }, { role: 'user', content: 'Continue the task' },
] };

it('omits only history and the exact answer already delivered to this unchanged chat', () => {
  const context = new ConversationContext();
  expect(context.prepare(initial, 'before').stats.mode).toBe('full');
  context.commit(initial, 'after', 'Done reading');
  const turn = context.prepare(next, 'after');
  expect(turn.stats.mode).toBe('delta');
  expect(turn.context).toBeUndefined();
  expect(turn.message).toBe('Continue the task');
  expect(turn.stats.sentChars).toBeLessThan(turn.stats.fullChars / 50);
});

it.each(['other-chat', null])('resends all history if browser state is different or unverified: %s', (marker) => {
  const context = new ConversationContext(); context.commit(initial, 'after', 'Done reading');
  const turn = context.prepare(next, marker);
  expect(turn.stats.mode).toBe('full');
  expect(turn.context).toContain('Keep project constraints.');
});

it('resends full context after an edited history, fork, compaction, or identical retry', () => {
  const context = new ConversationContext(); context.commit(initial, 'after', 'Done reading');
  for (const request of [initial,
    { ...next, messages: [{ role: 'system' as const, content: 'New policy' }, ...next.messages.slice(1)] },
    { ...next, messages: [...initial.messages, { role: 'assistant' as const, content: 'Different branch answer' }, next.messages[3]] },
    { ...next, messages: next.messages.slice(2) },
  ]) expect(context.prepare(request, 'after').stats.mode).toBe('full');
});

it('preserves complete tool results, schemas, and client-assigned call IDs across turns', () => {
  const context = new ConversationContext();
  const tools: ChatCompletionRequest['tools'] = [{ type: 'function', function: { name: 'read', parameters: { type: 'object', required: ['path'] } } }];
  const request = { ...initial, tools };
  context.commit(request, 'after', '{"actions":[{"id":"model-id","tool":"read","params":{"path":"marker.txt"}}]}');
  const result = 'EXACT RESULT\n'.repeat(300);
  const continuation: ChatCompletionRequest = { ...request, messages: [...request.messages,
    { role: 'assistant', content: null, tool_calls: [{ id: 'client-id', type: 'function', function: { name: 'read', arguments: '{"path":"marker.txt"}' } }] },
    { role: 'tool', tool_call_id: 'client-id', content: result },
  ] };
  const turn = context.prepare(continuation, 'after');
  expect(turn.stats.mode).toBe('delta');
  expect(turn.context).toContain('client-id');
  expect(turn.context).not.toContain('Keep project constraints.');
  expect(turn.message).toContain(result);
  expect(context.prepare({ ...continuation, tools: [] }, 'after').stats.mode).toBe('full');
});

it('cannot remember a failed or cancelled in-flight request after its context was cleared', () => {
  const context = new ConversationContext(); const turn = context.prepare(initial, 'before');
  context.clear(); context.commit(initial, 'after', 'Done reading', turn.revision);
  expect(context.prepare(next, 'after').stats.mode).toBe('full');
});

it('does not request actions when the caller disables tool use', () => {
  const context = new ConversationContext();
  const turn = context.prepare({ ...initial, tool_choice: 'none', tools: [{ type: 'function', function: { name: 'read', parameters: {} } }] }, 'chat');
  expect(turn.message).toBe('Read marker.txt');
  expect(turn.message).not.toContain('actions JSON');
});

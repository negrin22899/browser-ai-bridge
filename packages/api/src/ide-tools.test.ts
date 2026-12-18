import { describe, expect, it } from 'vitest';
import { EventBus, Logger, ProviderManager, SessionManager } from '@bab/core';
import { PromptEngine } from '@bab/prompt-engine';
import type { ChatCompletionRequest, Provider } from '@bab/protocol';
import { createServer } from './server.js';
import { LocalAuth } from './local-auth.js';

const token = 'ide-local-test-token';
function fixture(withRuntime: boolean, unknownTool = false) {
  const events = new EventBus(); const manager = new ProviderManager(events);
  const received: ChatCompletionRequest[] = [];
  let runtimeAccesses = 0;
  const provider: Provider = {
    id: 'browser-ide', name: 'Browser IDE fixture', type: 'browser', status: 'connected',
    connect: async () => {}, disconnect: async () => {}, cancel: () => {},
    health: async () => ({ healthy: true }), getCapabilities: () => ({}),
    getTools: () => [{ name: 'fs.read', description: 'Bridge-only runtime description', parameters: { type: 'object' } }],
    async send(request) {
      received.push(request);
      const last = request.messages.at(-1)!;
      return { id: 'browser-result', object: 'chat.completion', created: 1, model: this.id,
        choices: [{ index: 0, message: { role: 'assistant', content: last.role === 'tool'
          ? `IDE result received: ${last.content}`
          : JSON.stringify({ actions: [{ id: 'read-1', tool: unknownTool ? 'unadvertised_tool' : 'fs.read', params: { path: 'client.txt' } }] }) }, finish_reason: 'stop' }] };
    },
    async *stream() { throw new Error('IDE tool responses must be normalized before streaming'); },
  };
  manager.register(provider);
  const app = createServer({ providerManager: manager, sessionManager: new SessionManager(events),
    logger: new Logger({ level: 'error' }), promptEngine: new PromptEngine(), localAuth: new LocalAuth({ token }),
    ...(withRuntime ? { runtime: new Proxy({}, { get: () => { runtimeAccesses++; throw new Error('IDE owns the tools'); } }) as any } : {}) });
  return { app, received, runtimeAccesses: () => runtimeAccesses };
}
const tools = [{ type: 'function', function: { name: 'fs.read', description: 'IDE-owned file reader',
  parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false } } }];
const messages = [{ role: 'developer', content: 'You are OpenCode.' },
  { role: 'user', content: [{ type: 'text', text: 'Read client.txt' }] }];
const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'X-Client': 'opencode' };

describe('OpenCode-compatible browser tools', () => {
  it('does not inject or execute bridge tools when the client explicitly supplies an empty tool list', async () => {
    const f = fixture(true);
    const response = await f.app.request('/v1/chat/completions', { method: 'POST', headers,
      body: JSON.stringify({ model: 'browser-ide', messages, tools: [] }) });
    expect(response.status).toBe(200);
    expect(f.runtimeAccesses()).toBe(0);
    expect(f.received[0].messages[0].content).toBe('You are OpenCode.');
  });
  it.each([true, false])('returns browser actions as IDE-owned tool calls (runtime present: %s)', async (runtime) => {
    const f = fixture(runtime);
    const response = await f.app.request('/v1/chat/completions', { method: 'POST', headers,
      body: JSON.stringify({ model: 'browser-ide', messages, tools }) });
    expect(response.status).toBe(200);
    const first = await response.json();
    const message = first.choices[0].message;
    expect(first.choices[0].finish_reason).toBe('tool_calls');
    expect(message.content).toBeNull();
    expect(message.tool_calls[0].id).toMatch(/^call_/);
    expect(message.tool_calls[0].function).toEqual({ name: 'fs.read', arguments: '{"path":"client.txt"}' });
    expect(f.runtimeAccesses()).toBe(0);
    const prompt = f.received[0].messages[0].content!;
    expect(prompt).toContain('IDE-owned file reader');
    expect(prompt).toContain('"required"');
    expect(prompt).not.toContain('Bridge-only runtime description');
    expect(f.received[0].messages.some((m) => m.role === 'system' && m.content === 'You are OpenCode.')).toBe(true);
    expect(f.received[0].messages.at(-1)?.content).toBe('Read client.txt');
    const next = await f.app.request('/v1/chat/completions', { method: 'POST', headers,
      body: JSON.stringify({ model: 'browser-ide', session_id: first.session_id, tools, messages: [...messages, message,
        { role: 'tool', tool_call_id: message.tool_calls[0].id, content: [{ type: 'text', text: 'fixture-content' }] }] }) });
    expect(next.status).toBe(200);
    expect((await next.json()).choices[0].message.content).toBe('IDE result received: fixture-content');
    expect(f.runtimeAccesses()).toBe(0);
  });
  it('streams native tool deltas and the tool_calls finish reason', async () => {
    const f = fixture(false);
    const response = await f.app.request('/v1/chat/completions', { method: 'POST', headers,
      body: JSON.stringify({ model: 'browser-ide', messages, tools, stream: true }) });
    const stream = await response.text();
    expect(response.status).toBe(200);
    expect(stream).toContain('"tool_calls"');
    expect(stream).toContain('"finish_reason":"tool_calls"');
    expect(stream).toContain('[DONE]');
    expect(stream).not.toContain('\\"actions\\"');
  });
  it('refuses unadvertised tools without executing them in the bridge', async () => {
    const f = fixture(true, true);
    const response = await f.app.request('/v1/chat/completions', { method: 'POST', headers,
      body: JSON.stringify({ model: 'browser-ide', messages, tools }) });
    expect(response.status).toBe(500);
    expect(f.runtimeAccesses()).toBe(0);
  });
});

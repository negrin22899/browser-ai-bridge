import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EventBus, Logger, SessionManager, ProviderManager } from '@bab/core';
import { PromptEngine } from '@bab/prompt-engine';
import type {
  Provider,
  ChatCompletionRequest,
  ChatCompletionResponse,
  ChatCompletionChunk,
  HealthCheckResult,
} from '@bab/protocol';
import { createServer } from './server.js';
import { LocalAuth } from './local-auth.js';
import { TeamAuth } from './team-auth.js';
import { RateLimiter } from './rate-limiter.js';

class EchoProvider implements Provider {
  readonly id = 'echo';
  readonly name = 'Echo';
  readonly type = 'api' as const;

  get status() {
    return 'connected' as const;
  }

  async connect(): Promise<void> {}
  async disconnect(): Promise<void> {}

  async send(request: ChatCompletionRequest): Promise<ChatCompletionResponse> {
    return {
      id: `echo-${Date.now()}`,
      object: 'chat.completion',
      created: Date.now(),
      model: request.model,
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: 'echo' },
          finish_reason: 'stop',
        },
      ],
    };
  }

  async *stream(): AsyncIterable<ChatCompletionChunk> {
    // Not used here.
  }

  async health(): Promise<HealthCheckResult> {
    return { healthy: true };
  }

  getCapabilities() {
    return {};
  }

  getTools() {
    return [];
  }

  cancel(): void {}
}

/** Collects everything the server logs, so tests can assert secrets stay out. */
class RecordingLogger extends Logger {
  readonly lines: string[] = [];

  constructor() {
    super({ level: 'debug', format: 'text', context: 'Test' });
  }

  override debug(message: string, data?: Record<string, unknown>): void {
    this.lines.push(`${message} ${JSON.stringify(data ?? {})}`);
  }

  override info(message: string, data?: Record<string, unknown>): void {
    this.lines.push(`${message} ${JSON.stringify(data ?? {})}`);
  }

  override warn(message: string, data?: Record<string, unknown>): void {
    this.lines.push(`${message} ${JSON.stringify(data ?? {})}`);
  }

  override error(message: string, data?: Record<string, unknown>): void {
    this.lines.push(`${message} ${JSON.stringify(data ?? {})}`);
  }
}

const TOKEN = 'bab_test_local_token_0123456789abcdef';
const ADMIN_KEY = 'team-admin-key-value';
const MEMBER_KEY = 'team-member-key-value';

it('keeps readiness polling separate from the model request limit', async () => {
  const events = new EventBus();
  const providers = new ProviderManager(events);
  providers.register(new EchoProvider());
  const app = createServer({ providerManager: providers, sessionManager: new SessionManager(events),
    logger: new Logger({ level: 'error' }), promptEngine: new PromptEngine(),
    localAuth: new LocalAuth({ token: TOKEN }), rateLimiter: new RateLimiter({ maxRequests: 1 }) });
  const headers = { Authorization: `Bearer ${TOKEN}` };
  for (let i = 0; i < 65; i++) expect((await app.request('/health', { headers })).status).toBe(200);
  expect((await app.request('/v1/models', { headers })).status).toBe(200);
  expect((await app.request('/v1/models', { headers })).status).toBe(429);
});

it('requires authentication for a probe and sends only Hello without tool negotiation', async () => {
  const events = new EventBus();
  const providers = new ProviderManager(events);
  const echo = new EchoProvider();
  let received: ChatCompletionRequest | undefined;
  const original = echo.send.bind(echo);
  echo.send = async (request) => { received = request; return original(request); };
  providers.register(echo);
  const app = createServer({ providerManager: providers, sessionManager: new SessionManager(events),
    logger: new Logger({ level: 'error' }), promptEngine: new PromptEngine(), localAuth: new LocalAuth({ token: TOKEN }) });
  expect((await app.request('/v1/providers/echo/probe', { method: 'POST' })).status).toBe(401);
  expect(received).toBeUndefined();
  const reply = await app.request('/v1/providers/echo/probe', { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}` } });
  expect(reply.status).toBe(200);
  expect(received?.messages).toEqual([{ role: 'user', content: 'Hello' }]);
  expect((await reply.json()).response).toBe('echo');
  const second = await app.request('/v1/providers/echo/probe', { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ prompt: 'Second connection check' }) });
  expect(second.status).toBe(200);
  expect(received?.messages).toEqual([{ role: 'user', content: 'Second connection check' }]);
  received = undefined;
  expect((await app.request('/v1/providers/echo/probe', { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}` }, body: '{"prompt":""}' })).status).toBe(400);
  expect(received).toBeUndefined();
});

it('honors tool_choice none on the normal chat route without injecting or running tools', async () => {
  const events = new EventBus(); const providers = new ProviderManager(events);
  let received: ChatCompletionRequest | undefined;
  const echo: Provider = new EchoProvider();
  echo.getTools = () => [{ name: 'never_execute', description: 'Test tool', parameters: { type: 'object', properties: {} } }];
  echo.send = async (request) => {
    received = request;
    return { id: 'tool-disabled', object: 'chat.completion', created: 1, model: 'echo', choices: [{ index: 0,
      message: { role: 'assistant', content: null, tool_calls: [{ id: 'call', type: 'function', function: { name: 'never_execute', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] };
  };
  providers.register(echo);
  const app = createServer({ providerManager: providers, sessionManager: new SessionManager(events),
    logger: new Logger({ level: 'error' }), promptEngine: new PromptEngine(), localAuth: new LocalAuth({ token: TOKEN }),
    runtime: new Proxy({}, { get: () => { throw new Error('Runtime tools must remain unused'); } }) as any });
  const response = await app.request('/v1/chat/completions', { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ model: 'echo', messages: [{ role: 'user', content: 'Connection check' }], tool_choice: 'none' }) });
  expect(response.status).toBe(200);
  expect(received?.messages).toEqual([{ role: 'user', content: 'Connection check' }]);
});

describe('API authentication (local token)', () => {
  let dir: string;
  let app: ReturnType<typeof createServer>;
  let sessionManager: SessionManager;
  let logger: RecordingLogger;

  const auth = { Authorization: `Bearer ${TOKEN}` };

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bab-auth-'));
    const eventBus = new EventBus();
    logger = new RecordingLogger();
    sessionManager = new SessionManager(eventBus);
    const providerManager = new ProviderManager(eventBus);

    const provider = new EchoProvider();
    await provider.connect();
    providerManager.register(provider);

    app = createServer({
      providerManager,
      sessionManager,
      logger,
      promptEngine: new PromptEngine(),
      eventBus,
      localAuth: new LocalAuth({ token: TOKEN, tokenFile: path.join(dir, 'api-token') }),
      rateLimiter: new RateLimiter({ maxRequests: 100_000 }),
    });
  });

  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    logger.lines.length = 0;
  });

  // ── Token enforcement on every route ──────────────────────────

  it('rejects requests without a token', async () => {
    const res = await app.request('/v1/providers');
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toContain('Bearer');

    const body = (await res.json()) as any;
    expect(body.error.type).toBe('unauthorized');
    expect(JSON.stringify(body)).not.toContain(TOKEN);
  });

  it('rejects a wrong token', async () => {
    const res = await app.request('/v1/providers', {
      headers: { Authorization: 'Bearer bab_wrong_token_value_000000' },
    });
    expect(res.status).toBe(401);
  });

  it('rejects a non-Bearer authorization scheme', async () => {
    const res = await app.request('/v1/providers', {
      headers: { Authorization: `Basic ${TOKEN}` },
    });
    expect(res.status).toBe(401);
  });

  it('accepts the correct token', async () => {
    const res = await app.request('/v1/providers', { headers: auth });
    expect(res.status).toBe(200);
  });

  it('protects every API route, not just chat completions', async () => {
    const routes: Array<[string, RequestInit?]> = [
      ['/v1/providers'],
      ['/v1/models'],
      ['/models'],
      ['/v1/tools'],
      ['/v1/sessions'],
      ['/v1/cache'],
      ['/v1/config'],
      ['/v1/audit'],
      ['/v1/extensions'],
      ['/v1/permissions/pending'],
      ['/v1/metrics'],
      ['/metrics'],
      ['/v1/events'],
      ['/v1/chat/completions', { method: 'POST', body: '{}' }],
      ['/v1/responses', { method: 'POST', body: '{}' }],
    ];

    for (const [route, init] of routes) {
      const res = await app.request(route, init);
      expect(res.status, `${init?.method ?? 'GET'} ${route} must require auth`).toBe(401);
    }
  });

  it('never accepts the token through the URL', async () => {
    const res = await app.request(`/v1/providers?token=${encodeURIComponent(TOKEN)}`);
    expect(res.status).toBe(401);
  });

  it('serves authenticated business routes with the token', async () => {
    const chat = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...auth },
      body: JSON.stringify({
        model: 'echo',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(chat.status).toBe(200);

    const sessions = await app.request('/v1/sessions', { headers: auth });
    expect(sessions.status).toBe(200);
  });

  // ── Public health ─────────────────────────────────────────────

  it('exposes only a minimal health payload to unauthenticated callers', async () => {
    const res = await app.request('/health');
    expect(res.status).toBe(200);

    const body = (await res.json()) as any;
    expect(body.status).toBe('ok');
    expect(body.authRequired).toBe(true);
    expect(body.providers).toBeUndefined();
    expect(Object.keys(body).sort()).toEqual(['authRequired', 'service', 'status', 'timestamp']);
    expect(JSON.stringify(body)).not.toContain(TOKEN);
  });

  it('returns provider details to authenticated callers', async () => {
    const res = await app.request('/health', { headers: auth });
    const body = (await res.json()) as any;

    expect(res.status).toBe(200);
    expect(body.providers).toBeDefined();
    expect(body.providers.echo).toBeDefined();
  });

  // ── Browser vectors ───────────────────────────────────────────

  it('rejects null-origin requests (file://, sandboxed frames)', async () => {
    const noToken = await app.request('/v1/providers', { headers: { Origin: 'null' } });
    expect(noToken.status).toBe(403);

    const withToken = await app.request('/v1/providers', {
      headers: { ...auth, Origin: 'null' },
    });
    expect(withToken.status).toBe(403);
  });

  it('rejects foreign origins', async () => {
    const res = await app.request('/v1/providers', {
      headers: { ...auth, Origin: 'https://evil.example' },
    });
    expect(res.status).toBe(403);
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('rejects cross-site browser requests even with a valid token', async () => {
    const res = await app.request('/v1/providers', {
      headers: { ...auth, 'Sec-Fetch-Site': 'cross-site' },
    });
    expect(res.status).toBe(403);
  });

  it('rejects a foreign Host header (DNS rebinding)', async () => {
    const res = await app.request('/v1/providers', {
      headers: { ...auth, Host: 'rebind.evil.example' },
    });
    expect(res.status).toBe(403);
  });

  it('allows loopback origins with CORS and answers preflight', async () => {
    const res = await app.request('/v1/providers', {
      headers: { ...auth, Origin: 'http://localhost:5173' },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBe('http://localhost:5173');
    expect(res.headers.get('access-control-expose-headers')).toContain('X-Session-Id');

    const preflight = await app.request('/v1/chat/completions', {
      method: 'OPTIONS',
      headers: {
        Origin: 'http://localhost:5173',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'authorization,content-type',
        'Sec-Fetch-Site': 'same-site',
      },
    });
    expect(preflight.status).toBeGreaterThanOrEqual(200);
    expect(preflight.status).toBeLessThan(300);
    expect(preflight.headers.get('access-control-allow-origin')).toBe('http://localhost:5173');
    expect(preflight.headers.get('access-control-allow-headers')?.toLowerCase()).toContain(
      'authorization'
    );
  });

  it('refuses a simple cross-site POST (no preflight involved)', async () => {
    const res = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain', Origin: 'https://evil.example' },
      body: JSON.stringify({ model: 'echo', messages: [{ role: 'user', content: 'x' }] }),
    });
    expect(res.status).toBe(403);
  });

  it('keeps accepting non-browser clients without Origin or Sec-Fetch-Site', async () => {
    const res = await app.request('/v1/providers', { headers: auth });
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });

  // ── Logging ───────────────────────────────────────────────────

  it('never logs the token', async () => {
    await app.request('/v1/providers');
    await app.request('/v1/providers', { headers: { Authorization: 'Bearer bab_wrong_000000' } });
    await app.request('/v1/providers', { headers: auth });
    await app.request('/health');
    // A handled request that the server does log.
    await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...auth },
      body: JSON.stringify({ model: 'echo', messages: [{ role: 'user', content: 'hi' }] }),
    });

    expect(logger.lines.length).toBeGreaterThan(0);
    for (const line of logger.lines) {
      expect(line).not.toContain(TOKEN);
    }
  });
});

describe('TeamAuth and LocalAuth together', () => {
  let dir: string;
  let app: ReturnType<typeof createServer>;

  const auth = { Authorization: `Bearer ${TOKEN}` };

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bab-auth-team-'));
    const eventBus = new EventBus();
    const providerManager = new ProviderManager(eventBus);
    const provider = new EchoProvider();
    await provider.connect();
    providerManager.register(provider);

    app = createServer({
      providerManager,
      sessionManager: new SessionManager(eventBus),
      logger: new Logger({ level: 'error', format: 'text' }),
      promptEngine: new PromptEngine(),
      eventBus,
      teamAuth: new TeamAuth({
        filePath: path.join(dir, 'team.json'),
        clients: [
          { name: 'admin', role: 'admin', key: ADMIN_KEY },
          { name: 'alice', role: 'member', key: MEMBER_KEY },
        ],
      }),
      localAuth: new LocalAuth({ token: TOKEN, tokenFile: path.join(dir, 'api-token') }),
      rateLimiter: new RateLimiter({ maxRequests: 100_000 }),
    });
  });

  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('accepts team keys and the local token side by side', async () => {
    const admin = await app.request('/v1/providers', {
      headers: { Authorization: `Bearer ${ADMIN_KEY}` },
    });
    const member = await app.request('/v1/providers', {
      headers: { Authorization: `Bearer ${MEMBER_KEY}` },
    });
    const local = await app.request('/v1/providers', { headers: auth });

    expect(admin.status).toBe(200);
    expect(member.status).toBe(200);
    expect(local.status).toBe(200);
  });

  it('does not weaken team session isolation', async () => {
    const chat = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${MEMBER_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'echo', messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(chat.status).toBe(200);
    const sessionId = chat.headers.get('X-Session-Id');
    expect(sessionId).toBeTruthy();

    const memberList = await app.request('/v1/sessions', {
      headers: { Authorization: `Bearer ${MEMBER_KEY}` },
    });
    expect(((await memberList.json()) as any).data).toHaveLength(1);

    // The local token is an admin identity: it sees team sessions too,
    // which is what the desktop dashboard needs.
    const localList = await app.request('/v1/sessions', { headers: auth });
    expect(((await localList.json()) as any).data).toHaveLength(1);
  });

  it('still rejects unknown keys and the removed query token', async () => {
    const unknown = await app.request('/v1/providers', {
      headers: { Authorization: 'Bearer nope' },
    });
    expect(unknown.status).toBe(401);

    const query = await app.request(`/v1/events?token=${encodeURIComponent(ADMIN_KEY)}`);
    expect(query.status).toBe(401);
  });
});

describe('Explicitly disabled authentication', () => {
  let dir: string;
  let app: ReturnType<typeof createServer>;

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bab-auth-off-'));
    const eventBus = new EventBus();
    const providerManager = new ProviderManager(eventBus);
    const provider = new EchoProvider();
    await provider.connect();
    providerManager.register(provider);

    app = createServer({
      providerManager,
      sessionManager: new SessionManager(eventBus),
      logger: new Logger({ level: 'error', format: 'text' }),
      promptEngine: new PromptEngine(),
      eventBus,
      localAuth: LocalAuth.disabled(),
      rateLimiter: new RateLimiter({ maxRequests: 100_000 }),
    });
  });

  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('allows tokenless local calls when auth is off (CLI --no-auth)', async () => {
    const res = await app.request('/v1/providers');
    expect(res.status).toBe(200);

    const health = await app.request('/health');
    const body = (await health.json()) as any;
    expect(body.authRequired).toBe(false);
    expect(body.providers).toBeDefined();
  });

  it('still refuses browser cross-origin requests', async () => {
    const res = await app.request('/v1/providers', { headers: { Origin: 'https://evil.example' } });
    expect(res.status).toBe(403);
  });
});

describe('Default server configuration', () => {
  it('enables authentication when no LocalAuth is supplied', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bab-auth-default-'));
    const eventBus = new EventBus();
    const providerManager = new ProviderManager(eventBus);
    const provider = new EchoProvider();
    await provider.connect();
    providerManager.register(provider);

    const app = createServer({
      providerManager,
      sessionManager: new SessionManager(eventBus),
      logger: new Logger({ level: 'error', format: 'text' }),
      promptEngine: new PromptEngine(),
      eventBus,
      rateLimiter: new RateLimiter({ maxRequests: 100_000 }),
    });

    const res = await app.request('/v1/providers');
    expect(res.status).toBe(401);

    fs.rmSync(dir, { recursive: true, force: true });
  });
});

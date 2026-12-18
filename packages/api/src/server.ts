import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { randomUUID } from 'node:crypto';
import type { EventBus, ProviderManager, SessionManager, Session, Logger } from '@bab/core';
import { detectIde } from '@bab/prompt-engine';
import type { PromptEngine } from '@bab/prompt-engine';
import type { Runtime } from '@bab/runtime';
import type {
  ChatCompletionChunk,
  ChatCompletionRequest,
  ChatCompletionResponse,
  Message,
  Provider,
  ToolScope,
} from '@bab/protocol';
import { RateLimiter } from './rate-limiter.js';
import { redactString } from './redaction.js';
import { RequestValidator } from './validation.js';
import { runToolLoop, runToolLoopStream } from './tool-loop.js';
import { ConfigStore } from './config-store.js';
import { ResponseCache } from './response-cache.js';
import { computeReliability } from './provider-reliability.js';
import { MetricsCollector, createRequestMetrics } from './metrics.js';
import { TeamAuth, type ClientIdentity } from './team-auth.js';
import { LocalAuth } from './local-auth.js';
import {
  isAllowedHostHeader,
  isAllowedOrigin,
  isCrossSiteBrowserRequest,
  isPublicRoute,
} from './network-guard.js';

type ServerEnv = {
  Variables: {
    client?: ClientIdentity;
  };
};

interface ServerDeps {
  providerManager: ProviderManager;
  sessionManager: SessionManager;
  logger: Logger;
  promptEngine: PromptEngine;
  eventBus?: EventBus;
  runtime?: Runtime;
  configStore?: ConfigStore;
  metrics?: MetricsCollector;
  rateLimiter?: RateLimiter;
  validator?: RequestValidator;
  responseCache?: ResponseCache;
  teamAuth?: TeamAuth;
  /**
   * Machine token used to authorise local clients. When omitted a default
   * LocalAuth is created (token in ~/.browser-ai-bridge/api-token), so every
   * server requires a token unless it was explicitly disabled.
   */
  localAuth?: LocalAuth;
  /** Allow requests whose Host is not loopback (explicit network mode). */
  allowRemoteHosts?: boolean;
  /** Extra browser origins allowed in addition to loopback ones. */
  allowedOrigins?: string[];
}

export function createServer(deps: ServerDeps): Hono<ServerEnv> {
  const app = new Hono<ServerEnv>();
  const { providerManager, sessionManager, logger, promptEngine } = deps;
  const teamAuth = deps.teamAuth;
  const localAuth = deps.localAuth ?? new LocalAuth();
  // Team mode implies authentication even if the local token was disabled.
  const authRequired = localAuth.enabled || teamAuth?.enabled === true;
  const allowRemoteHosts = deps.allowRemoteHosts === true;
  const allowedOrigins = deps.allowedOrigins ?? [];
  const rateLimiter = deps.rateLimiter ?? new RateLimiter();
  // Status polling must not consume the model/tool request budget, or hide
  // a connection error behind HTTP 429 while the desktop waits for readiness.
  const healthRateLimiter = new RateLimiter({ maxRequests: 300 });
  const validator = deps.validator ?? new RequestValidator();
  const configStore = deps.configStore ?? new ConfigStore();
  const metrics = deps.metrics ?? new MetricsCollector();
  const metricsHelpers = createRequestMetrics(metrics);
  const responseCache = deps.responseCache ?? new ResponseCache();

  // RBAC helpers — used only when team mode is enabled.
  const getClient = (c: any): ClientIdentity | null =>
    (c.get('client') as ClientIdentity | undefined) ?? null;
  const canAccessSession = (client: ClientIdentity | null, session: Session): boolean => {
    if (!client || !teamAuth?.enabled) return true;
    if (client.role === 'admin') return true;
    return session.getMetadata<string>('clientId') === client.id;
  };
  const visibleSessions = (client: ClientIdentity | null): Session[] => {
    const sessions = sessionManager.list();
    if (!client || !teamAuth?.enabled || client.role === 'admin') return sessions;
    return sessions.filter((s) => s.getMetadata<string>('clientId') === client.id);
  };

  // ── Network guards ───────────────────────────────────────────
  //
  // These run before any handler and are NOT authentication. They make sure a
  // random web page or a DNS-rebinding domain cannot reach the API surface at
  // all; the bearer token is verified further down.

  // 1. Host header — blocks DNS rebinding (evil.com resolving to 127.0.0.1).
  app.use('*', async (c, next) => {
    if (allowRemoteHosts) return next();
    if (!isAllowedHostHeader(c.req.header('host'))) {
      return c.json(
        { error: { message: 'Forbidden: unexpected Host header', type: 'forbidden' } },
        403
      );
    }
    return next();
  });

  // 2. Browser origin and fetch metadata. `Origin: null` (file://, sandboxed
  //    iframes, data: URLs) is rejected outright: it proves nothing about
  //    who is calling and is the classic bypass for localhost APIs.
  app.use('*', async (c, next) => {
    if (isCrossSiteBrowserRequest(c.req.header('sec-fetch-site'))) {
      return c.json(
        { error: { message: 'Forbidden: cross-site browser request', type: 'forbidden' } },
        403
      );
    }

    if (!isAllowedOrigin(c.req.header('origin'), allowedOrigins)) {
      return c.json(
        { error: { message: 'Forbidden: origin not allowed', type: 'forbidden' } },
        403
      );
    }

    return next();
  });

  // 3. CORS — reflects only origins the guard already accepted.
  app.use('*', cors({
    origin: (origin: string) =>
      origin && isAllowedOrigin(origin, allowedOrigins) ? origin : '',
    allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowHeaders: ['Content-Type', 'Authorization'],
    exposeHeaders: ['X-Session-Id', 'X-Request-Id'],
    maxAge: 600,
  }));

  // Rate limiting (local clients share one bucket: the peer address is not
  // trustworthy behind proxies, and spoofable headers must not bypass limits).
  app.use('*', async (c, next) => {
    const limiter = c.req.method === 'GET' && c.req.path === '/health' ? healthRateLimiter : rateLimiter;
    const { allowed, info } = limiter.check('local');

    c.header('X-RateLimit-Limit', info.total.toString());
    c.header('X-RateLimit-Remaining', info.remaining.toString());
    c.header('X-RateLimit-Reset', info.reset.toString());

    if (!allowed) {
      return c.json({ error: { message: 'Rate limit exceeded', type: 'rate_limit_error' } }, 429);
    }
    return next();
  });

  // ── Authentication ───────────────────────────────────────────
  //
  // Every route except CORS preflight and liveness needs a bearer token.
  // TeamAuth (RBAC) wins when it knows the key; otherwise the machine token
  // from LocalAuth is accepted and acts as a local admin.
  app.use('*', async (c, next) => {
    const authHeader = c.req.header('authorization');
    const identity = teamAuth?.authenticate(authHeader) ?? localAuth.authenticate(authHeader);
    if (identity) {
      c.set('client', identity);
    }

    if (isPublicRoute(c.req.method, c.req.path)) {
      return next();
    }

    if (!authRequired) {
      return next();
    }

    if (!identity) {
      c.header('WWW-Authenticate', 'Bearer realm="browser-ai-bridge"');
      return c.json(
        {
          error: {
            message: 'Unauthorized: send Authorization: Bearer <api-token>',
            type: 'unauthorized',
          },
        },
        401
      );
    }

    return next();
  });

  // ── Health ───────────────────────────────────────────────────
  //
  // Liveness is public so the desktop app can tell whether the server is up,
  // but provider state, error strings and account hints are only returned to
  // authenticated callers.

  app.get('/health', async (c) => {
    const authenticated = !authRequired || getClient(c) !== null;

    if (!authenticated) {
      return c.json({
        status: 'ok',
        service: 'browser-ai-bridge',
        authRequired: true,
        timestamp: Date.now(),
      });
    }

    const healthResults = await providerManager.healthCheckAll();
    const providerEntries = Array.from(healthResults.entries());
    // No providers at all is not "ok" — an empty bridge can't answer anything.
    const allHealthy = providerEntries.length > 0 && providerEntries.every(([, r]) => r.healthy);

    return c.json({
      status: allHealthy ? 'ok' : 'degraded',
      timestamp: Date.now(),
      authRequired,
      providers: Object.fromEntries(healthResults),
    });
  });

  // ── Models ───────────────────────────────────────────────────

  const listModels = (c: any) => {
    const providers = providerManager.list();
    return c.json({
      object: 'list',
      data: providers.map((p) => ({
        id: p.id,
        object: 'model',
        created: 0,
        owned_by: p.name,
      })),
    });
  };

  app.get('/models', listModels);
  app.get('/v1/models', listModels);

  // ── Providers ────────────────────────────────────────────────

  app.post('/v1/providers/:id/probe', async (c) => {
    let prompt = 'Hello';
    try {
      const raw = await c.req.text();
      if (raw.length > 8192) return c.json({ error: { message: 'Test message is too long' } }, 413);
      const body = raw.trim() ? JSON.parse(raw) : {};
      if (!body || typeof body !== 'object' || Array.isArray(body)) return c.json({ error: { message: 'Message JSON must be an object' } }, 400);
      if (body.prompt !== undefined) {
        if (typeof body.prompt !== 'string' || !body.prompt.trim() || body.prompt.length > 4000) {
          return c.json({ error: { message: 'Enter a message of 1–4000 characters' } }, 400);
        }
        prompt = body.prompt.trim();
      }
    } catch { return c.json({ error: { message: 'Invalid message JSON' } }, 400); }
    const provider = providerManager.get(c.req.param('id'));
    if (!provider) return c.json({ error: { message: 'Provider not found' } }, 404);
    if (provider.status !== 'connected') return c.json({ error: { message: 'Chat is not ready or is busy' } }, 409);
    try {
      // Only a greeting: no tool prompt, tool execution, workspace context,
      // fallback model or automatic re-submission.
      const result = provider.probe ? await provider.probe(prompt)
        : await provider.send({ model: provider.id, messages: [{ role: 'user', content: prompt }] });
      const response = result.choices?.[0]?.message?.content;
      if (!response?.trim()) throw new Error('Chat returned an empty response');
      return c.json({ prompt, response });
    } catch (error) {
      return c.json({ error: { message: error instanceof Error ? error.message : String(error) } }, 502);
    }
  });

  app.get('/v1/providers', (c) => {
    const providers = providerManager.list();
    return c.json({
      object: 'list',
      data: providers.map((p) => ({
        id: p.id,
        name: p.name,
        type: p.type,
        status: p.status,
        capabilities: p.getCapabilities?.() ?? {},
        reliability: computeReliability(metrics, p.id),
      })),
    });
  });

  // ── Response cache ───────────────────────────────────────────

  app.get('/v1/cache', (c) => {
    return c.json(responseCache.stats());
  });

  app.delete('/v1/cache', (c) => {
    responseCache.clear();
    return c.json({ cleared: true });
  });

  // ── Chat Completions ─────────────────────────────────────────

  app.post('/v1/chat/completions', async (c) => {
    const bodyText = await c.req.text();
    const sizeValidation = validator.validateBodySize(bodyText);
    if (!sizeValidation.valid) {
      return c.json({ error: { message: sizeValidation.error } }, 400);
    }

    let body: ChatCompletionRequest;
    try {
      body = JSON.parse(bodyText);
    } catch {
      return c.json({ error: { message: 'Invalid JSON body' } }, 400);
    }

    const validation = validator.validateChatRequest(body);
    if (!validation.valid) {
      return c.json({ error: { message: validation.error } }, 400);
    }
    body.messages = body.messages.map((message) => ({ ...message,
      role: (message.role as string) === 'developer' ? 'system' : message.role,
      content: Array.isArray(message.content) ? message.content.map((part: { text: string }) => part.text).join('\n') : message.content,
    }));

    logger.info('Chat completion request', { model: body.model });
    const useRuntimeTools = body.tool_choice !== 'none' && (!Array.isArray(body.tools) || body.tools.length > 0);
    const useToolLoop = useRuntimeTools && (!!deps.runtime || !!body.tools?.length);

    const finishRequest = metricsHelpers.startRequest();
    const eventBus = deps.eventBus;
    const requestId = randomUUID();
    const startedAt = Date.now();
    let providerId = body.model;

    try {
      let provider: Provider;
      try {
        provider = providerManager.get(body.model) ?? providerManager.getActive();
      } catch {
        return c.json({ error: { message: 'No provider available' } }, 503);
      }

      // Auto-select: if the requested provider is in an error state, route to
      // the most reliable connected provider instead of failing the request.
      if (provider.status === 'error') {
        const healthy = providerManager
          .list()
          .filter((p) => p.status === 'connected')
          .sort((a, b) => computeReliability(metrics, b.id).score - computeReliability(metrics, a.id).score);
        if (healthy.length > 0) {
          logger.warn('Provider in error state, auto-selecting a healthy provider', {
            requested: provider.id,
            selected: healthy[0].id,
          });
          provider = healthy[0];
        }
      }

      providerId = provider.id;
      metricsHelpers.recordProviderRequest(provider.id);
      eventBus?.emit('request.received', { requestId, model: body.model });

      // Inject system prompt with tool negotiation if tools available.
      // Tailor the prompt to the calling IDE when it identifies itself.
      const clientTools = body.tools ?? [];
      const tools = clientTools.length
        ? clientTools.map((tool) => ({ name: tool.function.name, description: tool.function.description ?? '', parameters: tool.function.parameters }))
        : provider.getTools?.() ?? [];
      if (useRuntimeTools && tools.length > 0
        && (clientTools.length ? provider.type === 'browser' : !body.messages.some((m) => m.role === 'system'))) {
        const clientHint = c.req.header('user-agent') ?? c.req.header('x-client') ?? c.req.header('x-ide');
        let systemPrompt = provider.type === 'browser'
          ? promptEngine.generateCompactSystemPrompt(tools)
          : promptEngine.generateSystemPrompt(tools, undefined, detectIde(clientHint));
        if (clientTools.length) {
          systemPrompt += '\nTools belong to the calling IDE; do not execute them in this chat.';
          if (body.tool_choice === 'required') systemPrompt += '\nYou must call at least one of the listed tools.';
          else if (typeof body.tool_choice === 'object') systemPrompt += `\nCall the tool ${JSON.stringify(body.tool_choice.function.name)}.`;
        }
        body.messages.unshift({ role: 'system', content: systemPrompt });
      }

      // Create or get session. Clients may pass `session_id` to continue
      // an existing conversation history.
      const client = getClient(c);
      let session;
      const requestedSessionId = (body as { session_id?: string; sessionId?: string }).session_id
        ?? (body as { sessionId?: string }).sessionId;
      if (requestedSessionId) {
        session = sessionManager.get(requestedSessionId);
        if (!session || !canAccessSession(client, session)) {
          return c.json({ error: { message: 'Session not found' } }, 404);
        }
        sessionManager.setActive(requestedSessionId);
      } else {
        // OpenAI-compatible clients send their own history. Only an explicit
        // session_id may bind a request to a previous conversation/provider.
        session = sessionManager.create(provider.id, body.model);
      }

      // Tag sessions with their owning client so members only see their own.
      if (client && teamAuth?.enabled && !session.getMetadata('clientId')) {
        session.setMetadata('clientId', client.id);
      }

      // Expose the session id so clients can continue the conversation.
      c.header('X-Session-Id', session.id);

      // Session Fabric: continue on the provider the conversation started with
      // (if it is still registered), regardless of which model id the client sent.
      const boundProvider = providerManager.get(session.providerId);
      if (boundProvider) {
        provider = boundProvider;
        providerId = provider.id;
        metricsHelpers.recordProviderRequest(provider.id);
      }

      // A browser provider can only run one conversation at a time. Return a
      // retryable 429 instead of interleaving requests into the same DOM session.
      if (provider.status === 'busy') {
        c.header('Retry-After', '1');
        return c.json({ error: { message: 'Provider is busy, retry shortly', type: 'provider_busy' } }, 429);
      }

      const userMessage = body.messages[body.messages.length - 1];
      if (userMessage) {
        session.addMessage(userMessage);
      }

      if (body.stream) {
        if (useToolLoop) {
          return streamToolLoopResponse(
            provider,
            deps.runtime,
            logger,
            body,
            session.id,
            (m) => session.addMessage(m),
            eventBus
          );
        }
        return streamResponse(provider, body, logger);
      }

      // Verbatim cache is only valid for stateless API providers — browser
      // providers keep conversation state in the DOM, so caching them would
      // return stale answers.
      const cacheKey = !body.stream && provider.type === 'api'
        ? responseCache.keyFor(provider.id, body.model, body.messages)
        : null;

      if (cacheKey) {
        const hit = responseCache.get(cacheKey);
        if (hit) {
          eventBus?.emit('request.completed', { requestId, duration: Date.now() - startedAt });
          return c.json({ ...hit, session_id: session.id, cached: true });
        }
      }

      try {
        const response = useToolLoop
          ? await runToolLoop(provider, deps.runtime, logger, body, session.id, {
              onMessage: (m) => session.addMessage(m),
              eventBus,
            })
          : await provider.send(body);

        if (response.choices[0]?.message && !useToolLoop) {
          session.addMessage(response.choices[0].message);
        }

        if (cacheKey && !hasToolCalls(response) && responseCache.shouldCache(body.messages)) {
          responseCache.set(cacheKey, response);
        }

        eventBus?.emit('request.completed', { requestId, duration: Date.now() - startedAt });
        return c.json({ ...response, session_id: session.id });
      } catch (error) {
        // Fallback: if the browser provider failed and a native API provider is
        // available, retry once on the API instead of failing the request.
        const apiProviders = providerManager
          .getByType('api')
          .filter((p) => p.status === 'connected' || p.status === 'busy');

        if (provider.type === 'browser' && apiProviders.length > 0) {
          const fallbackProvider = apiProviders[0];
          logger.warn('Browser provider failed, falling back to native API', {
            providerId: provider.id,
            fallback: fallbackProvider.id,
            error: error instanceof Error ? redactString(error.message) : String(error),
          });
          provider = fallbackProvider;
          providerId = fallbackProvider.id;
          metricsHelpers.recordProviderRequest(fallbackProvider.id);

          const fallbackCacheKey = responseCache.keyFor(provider.id, body.model, body.messages);
          const cachedHit = responseCache.get(fallbackCacheKey);
          if (cachedHit) {
            eventBus?.emit('request.completed', { requestId, duration: Date.now() - startedAt });
            return c.json({ ...cachedHit, session_id: session.id, cached: true });
          }

          const fallbackResponse = useToolLoop
            ? await runToolLoop(provider, deps.runtime, logger, body, session.id, {
                onMessage: (m) => session.addMessage(m),
                eventBus,
              })
            : await provider.send(body);

          if (fallbackResponse.choices[0]?.message && !useToolLoop) {
            session.addMessage(fallbackResponse.choices[0].message);
          }

          if (!hasToolCalls(fallbackResponse) && responseCache.shouldCache(body.messages)) {
            responseCache.set(fallbackCacheKey, fallbackResponse);
          }

          eventBus?.emit('request.completed', { requestId, duration: Date.now() - startedAt });
          return c.json({ ...fallbackResponse, session_id: session.id });
        }

        throw error;
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Internal server error';
      metricsHelpers.recordError(errorMessage);
      metricsHelpers.recordProviderError(providerId, errorMessage);
      eventBus?.emit('request.error', { requestId, error: redactString(errorMessage) });
      logger.error('Request failed', { error: redactString(errorMessage) });
      return c.json({ error: { message: redactString(errorMessage), type: 'server_error' } }, 500);
    } finally {
      finishRequest();
    }
  });

  // ── Responses API ────────────────────────────────────────────

  app.post('/v1/responses', async (c) => {
    let body: { model: string; input: Array<{ role: string; content: string }> };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: { message: 'Invalid JSON body' } }, 400);
    }

    if (!body.model || !body.input) {
      return c.json({ error: { message: 'model and input are required' } }, 400);
    }

    logger.info('Responses request', { model: body.model });

    try {
      const request: ChatCompletionRequest = {
        model: body.model,
        messages: body.input.map((m) => ({
          role: m.role as 'system' | 'user' | 'assistant',
          content: m.content,
        })),
      };

      let provider: Provider;
      try {
        provider = providerManager.get(body.model) ?? providerManager.getActive();
      } catch {
        return c.json({ error: { message: 'No provider available' } }, 503);
      }

      const response = await provider.send(request);

      return c.json({
        id: response.id,
        object: 'response',
        created: response.created,
        model: response.model,
        output: response.choices.map((choice, i) => ({
          id: `${response.id}-${i}`,
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: choice.message.content ?? '' }],
        })),
      });
    } catch (error) {
      logger.error('Responses request failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      return c.json({
        error: {
          message: error instanceof Error ? error.message : 'Internal server error',
          type: 'server_error',
        },
      }, 500);
    }
  });

  // ── Sessions ─────────────────────────────────────────────────

  app.get('/v1/sessions', (c) => {
    const sessions = visibleSessions(getClient(c));
    return c.json({ object: 'list', data: sessions.map((s) => s.toJSON()) });
  });

  app.post('/v1/sessions', async (c) => {
    const body = await c.req.json();
    if (!body.providerId) {
      return c.json({ error: { message: 'providerId is required' } }, 400);
    }
    const session = sessionManager.create(body.providerId, body.model);
    return c.json(session.toJSON());
  });

  app.get('/v1/sessions/:id', (c) => {
    const id = c.req.param('id');
    const session = sessionManager.get(id);
    if (!session || !canAccessSession(getClient(c), session)) {
      return c.json({ error: { message: 'Session not found' } }, 404);
    }
    // Include the full message history in the detail view.
    return c.json(session.toJSON(true));
  });

  // Export a session's history as markdown or JSON.
  app.get('/v1/sessions/:id/export', (c) => {
    const id = c.req.param('id');
    const session = sessionManager.get(id);
    if (!session || !canAccessSession(getClient(c), session)) {
      return c.json({ error: { message: 'Session not found' } }, 404);
    }

    const format = (c.req.query('format') ?? 'markdown').toLowerCase();
    const safeId = id.replace(/[^a-zA-Z0-9_-]/g, '');

    if (format === 'json') {
      return c.text(JSON.stringify(session.toJSON(true), null, 2), 200, {
        'Content-Type': 'application/json',
        'Content-Disposition': `attachment; filename="bab-session-${safeId}.json"`,
      });
    }

    return c.text(session.toMarkdown(), 200, {
      'Content-Type': 'text/markdown',
      'Content-Disposition': `attachment; filename="bab-session-${safeId}.md"`,
    });
  });

  app.delete('/v1/sessions/:id', (c) => {
    const id = c.req.param('id');
    const session = sessionManager.get(id);
    if (!session || !canAccessSession(getClient(c), session)) {
      return c.json({ error: { message: 'Session not found' } }, 404);
    }
    sessionManager.close(id);
    return c.json({ deleted: true, id });
  });

  app.delete('/v1/sessions/:id', (c) => {
    const id = c.req.param('id');
    if (!sessionManager.has(id)) {
      return c.json({ error: { message: 'Session not found' } }, 404);
    }
    sessionManager.close(id);
    return c.json({ deleted: true, id });
  });

  // ── Tools ────────────────────────────────────────────────────

  app.get('/v1/tools', (c) => {
    // Runtime tools are the real, executable tools (fs/git/shell).
    // Provider tools are only a fallback for runtimes that don't register tools.
    if (deps.runtime) {
      return c.json(
        deps.runtime.getToolDescriptions().map((tool) => ({
          ...tool,
          permission: deps.runtime!.getToolPermissionMode(tool.name),
        }))
      );
    }

    try {
      const provider = providerManager.getActive();
      const tools = provider.getTools?.() ?? [];
      return c.json(tools);
    } catch {
      return c.json({ error: { message: 'No active provider' } }, 503);
    }
  });

  // ── Permissions ──────────────────────────────────────────────

  app.get('/v1/permissions/pending', (c) => {
    if (!deps.runtime) {
      return c.json({ error: { message: 'Runtime not available' } }, 503);
    }
    return c.json({ object: 'list', data: deps.runtime.getPendingPermissions() });
  });

  app.post('/v1/permissions/:id/approve', async (c) => {
    if (!deps.runtime) {
      return c.json({ error: { message: 'Runtime not available' } }, 503);
    }

    const id = c.req.param('id');
    let body: { mode?: string; scope?: ToolScope } = {};
    try {
      body = await c.req.json();
    } catch {
      // Empty body: approve once by default.
    }

    const persist = body.mode === 'session' || body.mode === 'always';
    const ok = deps.runtime.approvePermission(id, {
      persist,
      scope: body.scope,
    });

    if (!ok) {
      return c.json({ error: { message: 'Permission request not found' } }, 404);
    }
    return c.json({ approved: true, id });
  });

  app.post('/v1/permissions/:id/deny', (c) => {
    if (!deps.runtime) {
      return c.json({ error: { message: 'Runtime not available' } }, 503);
    }

    const id = c.req.param('id');
    const ok = deps.runtime.denyPermission(id);

    if (!ok) {
      return c.json({ error: { message: 'Permission request not found' } }, 404);
    }
    return c.json({ denied: true, id });
  });

  // ── Config ──────────────────────────────────────────────────

  app.get('/v1/config', (c) => {
    return c.json(configStore.get());
  });

  app.get('/v1/runtime/config', (c) => {
    return deps.runtime ? c.json(deps.runtime.getConfig()) : c.json({ error: { message: 'Runtime unavailable' } }, 503);
  });

  app.put('/v1/config', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: { message: 'Invalid JSON body' } }, 400);
    }

    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ error: { message: 'Config must be an object' } }, 400);
    }

    return c.json(configStore.set(body as Partial<import('./config-store.js').AppConfig>));
  });

  // ── Extensions ───────────────────────────────────────────────

  app.get('/v1/extensions', (c) => {
    const data: Array<Record<string, unknown>> = [];

    for (const provider of providerManager.list()) {
      data.push({
        id: `provider-${provider.id}`,
        name: provider.name,
        type: 'provider',
        providerId: provider.id,
        enabled: true,
        status: provider.status,
      });
    }

    if (deps.runtime) {
      for (const tool of deps.runtime.getToolDescriptions()) {
        data.push({
          id: `tool-${tool.name}`,
          name: tool.name,
          type: 'tool',
          enabled: true,
          description: tool.description,
        });
      }
    }

    return c.json({ object: 'list', data });
  });

  // ── Audit ───────────────────────────────────────────────────

  app.get('/v1/audit', (c) => {
    const entries: Array<Record<string, unknown>> = [];

    if (deps.runtime) {
      for (const session of sessionManager.list()) {
        for (const entry of deps.runtime.getAuditLog(session.id)) {
          entries.push({
            id: `${entry.timestamp}-${entry.toolName}-${entries.length}`,
            timestamp: entry.timestamp,
            sessionId: entry.sessionId,
            toolName: entry.toolName,
            result: entry.result,
            reason: entry.reason,
          });
        }
      }
    }

    entries.sort((a, b) => (b.timestamp as number) - (a.timestamp as number));
    return c.json({ object: 'list', data: entries });
  });

  // ── Metrics ──────────────────────────────────────────────────

  app.get('/metrics', (c) => {
    const providers = providerManager.list();
    const lines: string[] = [];

    for (const metric of metrics.getMetrics()) {
      const name = metric.name.replace(/\./g, '_');
      const labelStr = metric.labels
        ? '{' + Object.entries(metric.labels).map(([k, v]) => `${k}="${v}"`).join(',') + '}'
        : '';
      lines.push(`# TYPE ${name} ${metric.name.endsWith('total') ? 'counter' : 'gauge'}`);
      lines.push(`${name}${labelStr} ${metric.value}`);
    }

    lines.push('# TYPE bab_providers_total gauge');
    lines.push(`bab_providers_total ${providers.length}`);

    for (const provider of providers) {
      lines.push('# TYPE bab_provider_status gauge');
      lines.push(`bab_provider_status{provider="${provider.id}"} ${provider.status === 'connected' ? 1 : 0}`);
    }

    return c.text(lines.join('\n'), 200, { 'Content-Type': 'text/plain' });
  });

  // ── Metrics (JSON) ────────────────────────────────────────────

  app.get('/v1/metrics', (c) => {
    const sum = (name: string) =>
      metrics
        .getMetrics()
        .filter((m) => m.name === name)
        .reduce((acc, m) => acc + m.value, 0);

    return c.json({
      requestsTotal: sum('bab.requests.total'),
      requestsErrors: sum('bab.requests.errors'),
      providerRequests: sum('bab.provider.requests'),
      providerErrors: sum('bab.provider.errors'),
      toolExecutions: sum('bab.tool.executions'),
    });
  });

  // ── Events (SSE) ─────────────────────────────────────────────

  app.get('/v1/events', (c) => {
    if (!deps.eventBus) {
      return c.json({ error: { message: 'Event bus not available' } }, 503);
    }

    const encoder = new TextEncoder();
    let unsubscribe: (() => void) | null = null;
    let heartbeat: ReturnType<typeof setInterval> | null = null;

    const stream = new ReadableStream({
      start(controller) {
        const send = (type: string, data: unknown) => {
          try {
            controller.enqueue(
              encoder.encode(`data: ${JSON.stringify({ type, data })}\n\n`)
            );
          } catch {
            // Stream already closed.
          }
        };

        unsubscribe = deps.eventBus!.onAny((event, data) => send(event, data));
        send('connected', { timestamp: Date.now() });

        heartbeat = setInterval(() => {
          send('heartbeat', { timestamp: Date.now() });
        }, 15000);
      },
      cancel() {
        unsubscribe?.();
        if (heartbeat) clearInterval(heartbeat);
      },
    });

    return new Response(stream, {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
      },
    });
  });

  return app;
}

function hasToolCalls(response: ChatCompletionResponse): boolean {
  const message = response.choices[0]?.message;
  return !!message?.tool_calls && message.tool_calls.length > 0;
}

// ── Streaming ──────────────────────────────────────────────────

function streamResponse(provider: Provider, request: ChatCompletionRequest, logger: Logger): Response {
  return sseResponse(provider.stream(request), provider, logger);
}

function streamToolLoopResponse(
  provider: Provider,
  runtime: Runtime | undefined,
  logger: Logger,
  request: ChatCompletionRequest,
  sessionId: string,
  onMessage: (message: Message) => void,
  eventBus?: EventBus
): Response {
  const chunks = runToolLoopStream(provider, runtime, logger, request, sessionId, { onMessage, eventBus });
  return sseResponse(chunks, provider, logger);
}

function sseResponse(
  chunks: AsyncIterable<ChatCompletionChunk>,
  provider: Provider,
  logger: Logger
): Response {
  const encoder = new TextEncoder();

  const stream = new ReadableStream({
    async start(controller) {
      try {
        for await (const chunk of chunks) {
          const data = `data: ${JSON.stringify(chunk)}\n\n`;
          controller.enqueue(encoder.encode(data));
        }
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      } catch (error) {
        logger.error('Stream error', {
          error: error instanceof Error ? error.message : String(error),
        });
        controller.error(error);
      }
    },
    cancel() {
      try {
        provider.cancel();
      } catch {
        // Ignore cancel errors
      }
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
    },
  });
}

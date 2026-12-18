#!/usr/bin/env node

import { Command } from 'commander';
import * as os from 'node:os';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  createServer,
  runToolLoop,
  StatePersistence,
  TeamAuth,
  ResponseCache,
  LocalAuth,
  defaultTokenFile,
  isLoopbackHostname,
} from '@bab/api';
import { ProviderManager, SessionManager, EventBus, Logger, ProviderRotation } from '@bab/core';
import { PromptEngine } from '@bab/prompt-engine';
import { Runtime } from '@bab/runtime';
import { PlaywrightProvider, openBrowserLogin, validateCdpUrl } from '@bab/playwright-provider';
import { ApiProvider } from '@bab/api-provider';
import { PluginLoader, PluginMarketplace } from '@bab/plugin-sdk';
import {
  FsReadTool,
  FsWriteTool,
  FsEditTool,
  FsSearchTool,
  FsGlobTool,
  FsExistsTool,
  FsDeleteTool,
} from '@bab/tools-fs';
import { GitStatusTool, GitDiffTool, GitCommitTool } from '@bab/tools-git';
import { ShellExecTool } from '@bab/tools-shell';
import { serve } from '@hono/node-server';
import { runDoctor, printDoctorResults } from './doctor.js';
import { runDiagnose, saveDiagnostic, printDiagnosticSummary } from './diagnose.js';
import { runSetup } from './setup.js';
import { runSmokeTest } from './smoke-test.js';
import { runInit } from './init.js';
import { resolveProvider, listProviders } from './providers.js';
import { loadCustomSite } from './custom-site.js';
import { resolveRuntimeConfig } from './runtime-config.js';

const program = new Command();

program
  .name('bab')
  .description('Browser AI Bridge - Use browser AI in your local environment')
  .version(require('../package.json').version);

// ── Helpers ──────────────────────────────────────────────────────

function registerTools(runtime: Runtime): void {
  runtime.tools.register(new FsReadTool());
  runtime.tools.register(new FsWriteTool());
  runtime.tools.register(new FsEditTool());
  runtime.tools.register(new FsSearchTool());
  runtime.tools.register(new FsGlobTool());
  runtime.tools.register(new FsExistsTool());
  runtime.tools.register(new FsDeleteTool());
  runtime.tools.register(new GitStatusTool());
  runtime.tools.register(new GitDiffTool());
  runtime.tools.register(new GitCommitTool());
  runtime.tools.register(new ShellExecTool());
}

function parseAllowList(value?: string): string[] {
  if (!value) return [];
  return value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function createRuntime(eventBus: EventBus, allow: string[], interactive = false, workspace?: string, settingsFile?: string): Runtime {
  const config = resolveRuntimeConfig({ workspace, settingsFile, allow, interactive });
  const runtime = new Runtime(eventBus, config);

  registerTools(runtime);
  return runtime;
}

// ── Commands ─────────────────────────────────────────────────────

program
  .command('setup')
  .description('First-time setup wizard')
  .action(async () => {
    await runSetup();
  });

program
  .command('init')
  .description('Quick setup - install, build, and start')
  .action(async () => {
    await runInit();
  });

program
  .command('doctor')
  .description('Check system requirements and configuration')
  .action(async () => {
    console.log('\nChecking system requirements...\n');
    const results = await runDoctor();
    printDoctorResults(results);
    if (results.some((r) => r.status === 'error')) process.exit(1);
  });

program
  .command('test')
  .description('Run smoke test to verify everything works')
  .option('--site <url>', 'AI site URL or provider name', 'gemini')
  .action(async (options) => {
    const success = await runSmokeTest(options.site);
    process.exit(success ? 0 : 1);
  });

program
  .command('diagnose')
  .description('Collect diagnostic information for bug reports')
  .option('-o, --output <file>', 'Output file path (single self-contained JSON)')
  .action(async (options) => {
    console.log('\nCollecting diagnostic information...\n');
    const info = await runDiagnose();
    printDiagnosticSummary(info);
    const filepath = await saveDiagnostic(info, options.output);
    console.log(`\nDiagnostic saved to: ${filepath}`);
    console.log('Attach this file to your bug report.\n');
  });

program
  .command('providers')
  .description('List available AI providers')
  .action(() => {
    const ids = listProviders();
    console.log('\nAvailable AI Providers:');
    console.log('='.repeat(50));
    console.log('');
    for (const id of ids) {
      console.log(`  ${id}`);
    }
    console.log('');
    console.log('Usage:');
    console.log('  bab serve --site gemini');
    console.log('  bab serve --site https://chatgpt.com');
    console.log('');
    console.log('='.repeat(50));
  });

program
  .command('token')
  .description('Show the local API token (for IDE / external client setup)')
  .option('--path', 'Print the token file path instead of the token')
  .action((options) => {
    if (options.path) {
      console.log(defaultTokenFile());
      return;
    }

    const token = LocalAuth.readPersistedToken();
    if (!token) {
      console.error('No API token found yet.');
      console.error('Start the server once (bab serve) to generate one, or set BAB_API_TOKEN.');
      console.error('If the server was started from the desktop app, copy the token there (tray > Copy API token).');
      process.exit(1);
    }

    console.log(token);
  });

// ── Serve ────────────────────────────────────────────────────────

program.command('login')
  .description('Sign in using a dedicated browser profile, then close the window')
  .option('--site <name>', 'Built-in provider name', 'gemini')
  .option('--site-config <file>', 'Custom chat JSON adapter')
  .option('--browser <name>', 'Browser to open', 'chrome')
  .option('--profile-dir <dir>', 'Dedicated profile directory')
  .option('--cdp-port <port>', 'Expose this sign-in window on a local debugging port for an interactive check')
  .option('--url <url>', 'Reopen a conversation belonging to the selected provider')
  .action(async (options) => {
    const { id, adapter } = options.siteConfig ? loadCustomSite(options.siteConfig) : resolveProvider(options.site);
    if (options.url && new URL(options.url).origin !== new URL(adapter.siteUrl).origin) throw new Error('Chat URL must belong to the selected provider');
    await openBrowserLogin({ browser: options.browser,
      profileDir: options.profileDir ?? path.join(os.homedir(), '.browser-ai-bridge', 'profiles', options.browser, id),
      url: options.url || adapter.siteUrl, cdpPort: options.cdpPort === undefined ? undefined : Number(options.cdpPort) });
  });

function logFilePath(): string {
  const date = new Date().toISOString().slice(0, 10);
  return path.join(process.env.BAB_DATA_DIR ?? path.join(os.homedir(), '.browser-ai-bridge'), 'logs', `bab-${date}.log`);
}

function crashDir(): string {
  return path.join(process.env.BAB_DATA_DIR ?? path.join(os.homedir(), '.browser-ai-bridge'), 'crashes');
}

function writeCrashReport(kind: 'exception' | 'rejection', error: unknown): string {
  try {
    const dir = crashDir();
    fs.mkdirSync(dir, { recursive: true });
    const err = error instanceof Error ? error : new Error(String(error));
    const report = {
      kind,
      timestamp: new Date().toISOString(),
      name: err.name,
      message: err.message,
      stack: err.stack,
      node: process.version,
      platform: process.platform,
      arch: process.arch,
    };
    const filepath = path.join(dir, `crash-${Date.now()}.json`);
    fs.writeFileSync(filepath, JSON.stringify(report, null, 2));
    return filepath;
  } catch {
    return '';
  }
}

program
  .command('serve')
  .description('Start the API server')
  .option('-p, --port <port>', 'Port to listen on', '3000')
  .option('-h, --host <host>', 'Host to bind to', '127.0.0.1')
  .option('--site <url>', 'AI site URL or provider name (google-ai, gemini, chatgpt, claude, deepseek)')
  .option('--site-config <file>', 'JSON DOM adapter for a user-owned or permitted chat interface')
  .option('--connection <mode>', 'Connection method: api | managed (dedicated profile) | cdp (open browser)')
  .option('--workspace <dir>', 'Project directory available to tools')
  .option('--settings-file <file>', 'Desktop runtime settings (workspace, confirmation, audit, shell and timeout)')
  .option('--cdp-url <url>', 'Local debugging endpoint for an open browser', 'http://127.0.0.1:9222')
  .option('--tab-url <url>', 'Exact open tab URL for CDP, or conversation URL to reopen in managed mode')
  .option('--headless', 'Run browser in headless mode (no visible window)', true)
  .option('--no-headless', 'Show browser window')
  .option('--profile', 'Use existing browser profile (for logged-in sessions)', true)
  .option('--no-profile', 'Use new browser profile')
  .option('--profile-dir <dir>', 'Chrome user-data-dir for the app login profile')
  .option('--browser <name>', 'Browser to drive: chrome | edge | brave | opera | vivaldi | chromium', 'chrome')
  .option('--allow <tools>', 'Comma-separated tools to allow without confirmation (e.g. fs.write,shell.exec)')
  .option('--interactive', 'Prompt for permission decisions via the API instead of denying immediately')
  .option('--api <format>', 'Register a native API provider as fallback (openai, anthropic, google)')
  .option('--api-key <key>', 'API key for the native API provider (or use OPENAI_API_KEY / ANTHROPIC_API_KEY / GOOGLE_API_KEY)')
  .option('--api-model <model>', 'Model for the native API provider (default: provider id)')
  .option('--api-base-url <url>', 'Base URL for the native API provider')
  .option('--api-no-key', 'Use an explicit OpenAI-compatible endpoint without upstream authentication')
  .option('--accounts <n>', 'Number of browser accounts/profiles to rotate between (default: 1)')
  .option('--team', 'Enable team mode: require API keys on every request (multi-client RBAC)')
  .option('--team-admin-key <key>', 'Admin API key for team mode (or use BAB_ADMIN_KEY)')
  .option('--api-token <token>', 'API token for local clients (prefer the BAB_API_TOKEN env var)')
  .option('--api-token-file <path>', 'File that stores the API token (default: ~/.browser-ai-bridge/api-token)')
  .option('--no-auth', 'Disable API authentication. Unsafe: any local process can use the bridge')
  .option('--allow-remote', 'Allow binding / requests from non-loopback hosts (requires a token)')
  .option('--cache <dir>', 'Persist verbatim response cache to a directory (repeats answered instantly)')
  .action(async (options) => {
    const bindHost = options.host || '127.0.0.1';
    if (options.connection && !['api', 'managed', 'cdp'].includes(options.connection)) {
      program.error('--connection must be api, managed, or cdp');
    }
    if (options.connection === 'api' && (!options.api || options.site || options.siteConfig)) {
      program.error('--connection api requires --api and cannot include a browser site');
    }
    if (options.api && !options.apiModel) program.error('Specify the upstream model with --api-model');
    if (['managed', 'cdp'].includes(options.connection) && !options.site && !options.siteConfig) {
      program.error('Browser connections require --site or --site-config');
    }
    if (options.connection === 'cdp') validateCdpUrl(options.cdpUrl);
    if (options.tabUrl && !['cdp', 'managed'].includes(options.connection)) program.error('--tab-url requires --connection cdp or managed');
    if (options.site && options.siteConfig) {
      program.error('Use either --site or --site-config');
    }
    // Validate before starting runtime timers or opening a browser.
    const customSite = options.siteConfig ? loadCustomSite(options.siteConfig) : undefined;
    if (options.apiNoKey && (options.api !== 'openai' || !options.apiBaseUrl)) {
      program.error('--api-no-key requires --api openai and --api-base-url');
    }

    // Binding to a network interface exposes the bridge beyond this machine.
    // That is only allowed when the user asks for it explicitly, and it always
    // still requires a bearer token.
    if (!isLoopbackHostname(bindHost) && !options.allowRemote) {
      console.error(`\nRefusing to bind ${bindHost}: this would expose the API to the network.`);
      console.error('Use --allow-remote if that is intended (a bearer token is still required).');
      console.error('For local use keep the default --host 127.0.0.1.\n');
      process.exit(1);
    }

    const eventBus = new EventBus();
    const logger = new Logger({
      level: 'info',
      format: 'text',
      context: 'CLI',
      filePath: logFilePath(),
    });
    const sessionManager = new SessionManager(eventBus);
    const providerManager = new ProviderManager(eventBus);
    const pendingConnections: Array<() => Promise<void>> = [];
    const promptEngine = new PromptEngine();
    const runtime = createRuntime(eventBus, parseAllowList(options.allow), options.interactive, options.workspace, options.settingsFile);

    await runtime.start();

    // Persistence: restore sessions/audit from disk and save periodically.
    const persistence = new StatePersistence(
      path.join(process.env.BAB_DATA_DIR ?? path.join(os.homedir(), '.browser-ai-bridge'), 'state.json')
    );
    const savedState = persistence.load();
    if (savedState) {
      for (const s of savedState.sessions) {
        sessionManager.restore(
          { id: s.id, providerId: s.providerId, model: s.model, createdAt: s.createdAt },
          s.messages
        );
      }
      if (savedState.activeSessionId && sessionManager.has(savedState.activeSessionId)) {
        sessionManager.setActive(savedState.activeSessionId);
      }
      if (savedState.audit && Object.keys(savedState.audit).length > 0) {
        runtime.restoreAudit(new Map(Object.entries(savedState.audit)));
      }
      logger.info(`Restored ${savedState.sessions.length} session(s) from disk`);
    }

    const captureState = () => ({
      sessions: sessionManager.list().map((s) => ({
        id: s.id,
        providerId: s.providerId,
        model: s.model,
        createdAt: s.createdAt,
        messages: s.getMessages(),
      })),
      audit: Object.fromEntries(runtime.getAllAuditEntries()),
      activeSessionId: sessionManager.getActiveId(),
    });
    const saveState = () => persistence.save(captureState());
    const saveInterval = setInterval(saveState, 5000);

    if (options.site || customSite) {
      const { id: providerId } = customSite ?? resolveProvider(options.site);
      const siteName = customSite?.adapter.displayName ?? options.site;
      const accountCount = Math.max(1, parseInt(options.accounts ?? '1', 10) || 1);

      // Multi-account rotation: each account gets its own browser profile so the
      // user can be logged into a different AI account in each one. Account 0
      // reuses the existing logged-in profile; the rest use dedicated profiles
      // that the user can sign into once.
      const accounts: PlaywrightProvider[] = [];
      for (let i = 0; i < accountCount; i++) {
        const { adapter } = options.siteConfig ? loadCustomSite(options.siteConfig) : resolveProvider(options.site);
        const account = new PlaywrightProvider({
          id: accountCount > 1 ? `${providerId}-account-${i + 1}` : providerId,
          name: accountCount > 1 ? `${siteName} (account ${i + 1})` : siteName,
          adapter,
          connectionMode: options.connection === 'managed' || options.connection === 'cdp' ? options.connection : 'auto',
          cdpUrl: options.cdpUrl,
          tabUrl: options.tabUrl,
          headless: options.headless,
          useExistingProfile: i === 0 ? options.profile : false,
          browser: options.browser,
          // Distinct profile dir + CDP port keep accounts from colliding on the
          // same browser instance.
          userDataDir: i === 0
            ? (options.profileDir ?? (options.connection === 'managed'
              ? path.join(os.homedir(), '.browser-ai-bridge', 'profiles', options.browser, providerId) : undefined))
            : path.join(os.homedir(), '.browser-ai-bridge', 'profiles', `${providerId}-account-${i + 1}`),
          cdpPort: 9222 + i,
        });
        account.setTools(runtime.getToolDescriptions());
        accounts.push(account);
      }

      const provider = accountCount > 1
        ? new ProviderRotation(providerId, accounts, { name: siteName })
        : accounts[0];

      providerManager.register(provider);
      providerManager.setActive(providerId);

      logger.info(
        accountCount > 1
          ? `Connecting to ${siteName} across ${accountCount} accounts...`
          : `Connecting to ${siteName} via ${options.browser}...`
      );
      pendingConnections.push(async () => { try {
        await provider.connect();
        logger.info('Connected to browser AI');
      } catch (error) {
        logger.error('Failed to connect (API stays available): ' + (error instanceof Error ? error.message : String(error)));
        // Do NOT exit — the HTTP API must stay up so the dashboard can talk
        // to us and the user can retry sign-in / switch provider.
      } });
    }

    if (options.api) {
      const format = options.api.toLowerCase();
      if (!['openai', 'anthropic', 'google'].includes(format)) {
        logger.error(`Unknown API format: ${options.api}. Use openai, anthropic, or google.`);
        process.exit(1);
      }

      const apiProvider = new ApiProvider({
        id: `api-${format}`,
        name: `Native ${format}`,
        format: format as 'openai' | 'anthropic' | 'google',
        apiKey: options.apiKey ?? process.env.BAB_UPSTREAM_API_KEY,
        allowUnauthenticated: options.apiNoKey,
        model: options.apiModel,
        baseUrl: options.apiBaseUrl,
      });
      apiProvider.setTools(runtime.getToolDescriptions());
      providerManager.register(apiProvider);

      try {
        await apiProvider.connect();
        logger.info(`Native ${format} API provider registered (fallback)`);
      } catch (error) {
        logger.error('Failed to initialize API provider:', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    // Team mode: multi-client RBAC. Requires a key on every request except
    // /health. Admin key comes from --team-admin-key / BAB_ADMIN_KEY, or is
    // generated once and printed.
    let teamAuth: TeamAuth | undefined;
    if (options.team) {
      teamAuth = new TeamAuth();
      const adminKey = options.teamAdminKey ?? process.env.BAB_ADMIN_KEY;
      if (adminKey) {
        teamAuth.ensure('admin', 'admin', adminKey);
      } else if (teamAuth.list().length === 0) {
        const created = teamAuth.create('admin', 'admin');
        console.log('');
        console.log('Team mode enabled. Admin API key (store it now):');
        console.log(`  ${created.key}`);
        console.log('');
      }
      logger.info(`Team mode enabled (${teamAuth.list().length} client(s))`);
    }

    const responseCache = options.cache ? new ResponseCache({ cacheDir: options.cache }) : undefined;

    // Machine token: taken from --api-token / BAB_API_TOKEN, else from the token
    // file, else generated and persisted with 0600 permissions. Each request
    // must carry it as `Authorization: Bearer <token>`.
    const localAuth = LocalAuth.fromEnv({
      token: options.apiToken,
      tokenFile: options.apiTokenFile,
      disabled: options.auth === false,
    });
    localAuth.ensureToken();
    const authStatus = localAuth.status;

    if (!authStatus.enabled) {
      logger.warn('API authentication is DISABLED (--no-auth): any process on this machine can drive the bridge');
    } else if (authStatus.ephemeral) {
      logger.info('API authentication: token supplied by flag/environment (not stored on disk)');
    } else if (authStatus.persisted) {
      logger.info('API authentication: bearer token required');
      logger.info(`  Token file: ${authStatus.tokenFile}`);
      logger.info('  Show it with: bab token');
    } else {
      logger.warn(`Could not persist the API token to ${authStatus.tokenFile}.`);
      logger.warn('Set BAB_API_TOKEN explicitly so clients can authenticate.');
    }

    if (!isLoopbackHostname(bindHost)) {
      logger.warn(`Binding ${bindHost}: the API is reachable from the network (token required)`);
    }

    const app = createServer({
      providerManager,
      sessionManager,
      logger,
      promptEngine,
      runtime,
      eventBus,
      teamAuth,
      responseCache,
      localAuth,
      allowRemoteHosts: options.allowRemote === true,
    });
    const port = parseInt(options.port);

    const httpServer = serve({ fetch: app.fetch, port, hostname: bindHost }, (info) => {
      logger.info(`Browser AI Bridge running at http://${bindHost}:${info.port}`);
      logger.info('Endpoints:');
      logger.info('  POST /v1/chat/completions - Chat completions');
      logger.info('  POST /v1/responses - Responses API');
      logger.info('  GET  /models - List models');
      logger.info('  GET  /health - Health check (public, minimal)');
      if (authStatus.enabled) {
        logger.info('Clients must send: Authorization: Bearer <api-token>');
      }
    });

    // Graceful shutdown: close browser and stop runtime.
    let shuttingDown = false;
    const shutdown = async (code = 0) => {
      if (shuttingDown) return;
      shuttingDown = true;
      logger.info('Shutting down...');
      clearInterval(saveInterval);
      for (const provider of providerManager.list()) provider.cancel?.();
      await runtime.stop();
      saveState();
      httpServer.close();
      await Promise.race([providerManager.shutdownAll(), new Promise((resolve) => setTimeout(resolve, 3000))]);
      process.exit(code);
    };

    process.on('SIGINT', () => void shutdown());
    process.on('SIGTERM', () => void shutdown());
    process.on('message', (message: any) => {
      if (message?.type === 'shutdown') void shutdown();
      if (message?.type === 'cancel') for (const provider of providerManager.list()) provider.cancel?.();
    });
    if (process.connected) process.once('disconnect', () => void shutdown());
    process.on('uncaughtException', (error) => {
      logger.error('Uncaught exception', { error: error.message });
      const report = writeCrashReport('exception', error);
      if (report) logger.info('Crash report saved', { path: report });
      void shutdown(1);
    });
    process.on('unhandledRejection', (reason) => {
      logger.error('Unhandled rejection', {
        error: reason instanceof Error ? reason.message : String(reason),
      });
      const report = writeCrashReport('rejection', reason);
      if (report) logger.info('Crash report saved', { path: report });
    });
    // Expose health/status and install shutdown handlers before a slow browser
    // navigation. The desktop must be able to observe and cancel startup.
    for (const connect of pendingConnections) void connect();
  });

// ── Chat ─────────────────────────────────────────────────────────

program
  .command('chat')
  .description('Send a chat message to browser AI')
  .argument('<message>', 'Message to send')
  .option('--site <url>', 'AI site URL or provider name', 'gemini')
  .option('--headless', 'Run browser in headless mode (no visible window)', true)
  .option('--no-headless', 'Show browser window')
  .option('--profile', 'Use existing browser profile', true)
  .option('--no-profile', 'Use new browser profile')
  .option('--profile-dir <dir>', 'Chrome user-data-dir for the app login profile')
  .option('--browser <name>', 'Browser to drive: chrome | edge | brave | opera | vivaldi | chromium', 'chrome')
  .option('--allow <tools>', 'Comma-separated tools to allow without confirmation (e.g. fs.write,shell.exec)')
  .action(async (message, options) => {
    const logger = new Logger({ level: 'info', format: 'text', context: 'Chat' });
    const eventBus = new EventBus();
    const runtime = createRuntime(eventBus, parseAllowList(options.allow));

    await runtime.start();

    const { id: providerId, adapter } = resolveProvider(options.site);
    const provider = new PlaywrightProvider({
      id: providerId,
      name: options.site,
      adapter,
      headless: options.headless,
      useExistingProfile: options.profile,
      browser: options.browser,
      userDataDir: options.profileDir,
    });

    provider.setTools(runtime.getToolDescriptions());

    logger.info(`Connecting to ${options.site} via ${options.browser}...`);
    try {
      await provider.connect();
      logger.info('Connected!');
    } catch (error) {
      logger.error('Failed to connect:', {
        error: error instanceof Error ? error.message : String(error),
      });
      process.exit(1);
    }

    const promptEngine = new PromptEngine();
    const systemPrompt = promptEngine.generateSystemPrompt(runtime.getToolDescriptions());
    const sessionManager = new SessionManager(eventBus);
    const session = sessionManager.create(providerId);

    const response = await runToolLoop(
      provider,
      runtime,
      logger,
      {
        model: providerId,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: message },
        ],
      },
      session.id,
      { onMessage: (m) => session.addMessage(m) }
    );

    console.log('\nAI Response:');
    console.log('='.repeat(50));
    console.log(response.choices[0].message.content);
    console.log('='.repeat(50));

    await provider.disconnect();
    await runtime.stop();
  });

// ── Team ─────────────────────────────────────────────────────────

const team = program
  .command('team')
  .description('Manage team-mode API keys (multi-client RBAC)');

team
  .command('list')
  .description('List team clients')
  .action(() => {
    const auth = new TeamAuth();
    const clients = auth.list();
    if (clients.length === 0) {
      console.log('No team clients. Add one with: bab team add <name>');
      return;
    }
    for (const client of clients) {
      console.log(`${client.id}  ${client.role.padEnd(6)}  ${client.name}  (${client.keyHint})`);
    }
  });

team
  .command('add <name>')
  .description('Add a team client (key is printed once)')
  .option('--role <role>', 'Role: admin or member', 'member')
  .action((name: string, options: { role?: string }) => {
    const role = options.role === 'admin' ? 'admin' : 'member';
    const auth = new TeamAuth();
    const { credential, key } = auth.create(name, role);
    console.log(`Created ${role} client "${name}" (${credential.id})`);
    console.log(`API key (store it now): ${key}`);
  });

team
  .command('revoke <id>')
  .description('Revoke a team client key')
  .action((id: string) => {
    const auth = new TeamAuth();
    const ok = auth.revoke(id);
    console.log(ok ? `Revoked ${id}` : `Client ${id} not found`);
  });

// ── Plugin ────────────────────────────────────────────────────────

const plugin = program
  .command('plugin')
  .description('Manage BAB plugins (marketplace + installed)');

plugin
  .command('list')
  .description('List installed and available plugins')
  .action(async () => {
    const eventBus = new EventBus();
    const loader = new PluginLoader(eventBus);
    const manifests = await loader.discover();

    console.log('\nInstalled plugins:');
    if (manifests.length === 0) {
      console.log('  (none discovered)');
    } else {
      for (const manifest of manifests) {
        console.log(`  ${manifest.name}@${manifest.version} — ${manifest.description ?? ''}`);
      }
    }

    const marketplace = new PluginMarketplace();
    console.log('\nAvailable in marketplace:');
    for (const entry of marketplace.available()) {
      console.log(`  ${entry.id}@${entry.version} — ${entry.description}`);
    }

    console.log('\nInstall with: bab plugin install <id | local-dir | git-url>\n');
  });

plugin
  .command('install <source>')
  .description('Install a plugin from the marketplace, a local directory, or a git URL')
  .action(async (source: string) => {
    const marketplace = new PluginMarketplace();
    console.log(`Installing ${source}...`);
    try {
      const result = await marketplace.install(source);
      console.log(`Installed to ${result.installedTo}`);
    } catch (error) {
      console.error(`Install failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
  });

// Electron (even under ELECTRON_RUN_AS_NODE) still sets process.versions.electron,
// which makes Commander treat argv differently and report the script path as an
// unknown command. Normalize to plain user args before parsing.
const userArgs = process.argv.slice(2);
if (
  userArgs.length > 0 &&
  (userArgs[0] === __filename ||
    userArgs[0] === process.argv[1] ||
    /[\\/]cli[\\/]index\.(js|mjs|cjs)$/.test(userArgs[0]))
) {
  userArgs.shift();
}
program.parseAsync(userArgs, { from: 'user' }).catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(message.includes('ERR_NAME_NOT_RESOLVED')
    ? 'Cannot resolve the chat address. Check DNS, proxy or VPN settings and try again.'
    : message);
  process.exitCode = 1;
});

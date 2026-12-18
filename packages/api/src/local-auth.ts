import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { parseBearerHeader, type ClientIdentity } from './team-auth.js';

/**
 * LocalAuth — the "this machine" bearer token of a Browser AI Bridge instance.
 *
 * Every API route except liveness (`GET /health`) and CORS preflight requires
 * this token. It is deliberately separate from TeamAuth:
 *
 * - TeamAuth answers "which person/agent is this" (RBAC, many keys, roles).
 * - LocalAuth answers "is this the local caller the user authorised"
 *   (one machine secret, verified in constant time).
 *
 * Both are accepted: when team mode is on, the local token acts as `admin`
 * so the dashboard keeps working, while team keys keep their role limits.
 */

export const TOKEN_PREFIX = 'bab_';
const TOKEN_BYTES = 32;
/** Tokens shorter than this are rejected when loaded from an env/flag value. */
export const MIN_TOKEN_LENGTH = 16;

export function defaultTokenFile(): string {
  return path.join(os.homedir(), '.browser-ai-bridge', 'api-token');
}

export interface LocalAuthOptions {
  /** Explicit token (CLI flag / env). Takes precedence over the file. */
  token?: string;
  /** Where a generated token is persisted. Defaults to ~/.browser-ai-bridge/api-token */
  tokenFile?: string;
  /** Explicitly turn authentication off (`bab serve --no-auth`). */
  disabled?: boolean;
  /** Identity reported for the local token. */
  clientName?: string;
}

export interface LocalAuthStatus {
  enabled: boolean;
  /** True when the token came from an explicit flag/env value (not persisted). */
  ephemeral: boolean;
  /** True when the token is currently stored on disk. */
  persisted: boolean;
  /** Where the token is (or would be) stored; null when auth is disabled. */
  tokenFile: string | null;
  /** True when a token exists in memory right now. */
  hasToken: boolean;
}

/** Generate a cryptographically strong token (`bab_` + 256 bits, base64url). */
export function generateToken(): string {
  return `${TOKEN_PREFIX}${randomBytes(TOKEN_BYTES).toString('base64url')}`;
}

/** Constant-time digest comparison; hashing first hides length differences. */
function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function readTokenFile(filePath: string): string | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf-8').trim();
    return raw.length > 0 ? raw : null;
  } catch {
    return null;
  }
}

/**
 * Windows has no POSIX modes. Replace inherited ACLs on the token file so only
 * the current user (plus SYSTEM/Administrators implicitly removed) can read it.
 * Best effort: failures are ignored, the file still lives in the user profile.
 */
function restrictWindowsAcl(filePath: string): void {
  if (process.platform !== 'win32') return;
  try {
    const user = os.userInfo().username;
    if (!user) return;
    spawnSync('icacls', [filePath, '/inheritance:r', '/grant:r', `${user}:F`], {
      stdio: 'ignore',
      windowsHide: true,
      timeout: 5000,
    });
  } catch {
    // Ignore: ACL hardening must never break server startup.
  }
}

function writeTokenFile(filePath: string, token: string): boolean {
  try {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // Best effort: Windows uses ACL inheritance instead of POSIX modes.
    }

    const tmp = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, token, { encoding: 'utf-8', mode: 0o600 });
    fs.renameSync(tmp, filePath);
    try {
      fs.chmodSync(filePath, 0o600);
    } catch {
      // Windows ignores POSIX modes; `restrictWindowsAcl` below covers it.
    }
    restrictWindowsAcl(filePath);
    return true;
  } catch {
    return false;
  }
}

export class LocalAuth {
  private readonly explicitToken: string | null;
  private readonly disabled: boolean;
  private readonly filePath: string | null;
  private readonly clientName: string;
  private resolvedToken: string | null = null;
  private persisted = false;
  private initialised = false;

  constructor(options: LocalAuthOptions = {}) {
    this.disabled = options.disabled === true;
    this.explicitToken = options.token?.trim() ? options.token.trim() : null;
    this.filePath = this.disabled || this.explicitToken
      ? (options.tokenFile ?? null)
      : (options.tokenFile ?? defaultTokenFile());
    this.clientName = options.clientName ?? 'Local (this machine)';
  }

  /** Authentication is enforced unless it was explicitly disabled. */
  get enabled(): boolean {
    return !this.disabled;
  }

  /**
   * Load the token from the explicit value or the token file, generating and
   * persisting a new one when neither exists. Returns null when disabled.
   */
  ensureToken(): string | null {
    if (this.disabled) return null;
    if (this.initialised) return this.resolvedToken;
    this.initialised = true;

    if (this.explicitToken) {
      // Explicit secrets are never written to disk by us: the caller (CLI flag,
      // env var, Electron) owns their storage.
      this.resolvedToken = this.explicitToken;
      return this.resolvedToken;
    }

    if (this.filePath) {
      const existing = readTokenFile(this.filePath);
      if (existing) {
        this.resolvedToken = existing;
        this.persisted = true;
        return this.resolvedToken;
      }
    }

    const token = generateToken();
    this.resolvedToken = token;
    if (this.filePath) {
      this.persisted = writeTokenFile(this.filePath, token);
    }
    return this.resolvedToken;
  }

  /**
   * The token usable right now, without generating one.
   *
   * Verification never creates a token: otherwise any unauthenticated probe
   * with a random bearer value would make the server write a secret file.
   * Generation belongs to `ensureToken()`, called at startup.
   */
  private currentToken(): string | null {
    if (this.resolvedToken) return this.resolvedToken;
    if (this.explicitToken) return this.explicitToken;
    return this.filePath ? readTokenFile(this.filePath) : null;
  }

  /** Constant-time verification of a presented token. */
  verify(presented: string | null | undefined): boolean {
    if (this.disabled) return true;
    if (!presented) return false;
    const expected = this.currentToken();
    if (!expected) return false;
    return timingSafeEqual(digest(presented), digest(expected));
  }

  /** Authenticate an `Authorization: Bearer <token>` header. */
  authenticate(authHeader: string | undefined): ClientIdentity | null {
    if (this.disabled) return null;
    const token = parseBearerHeader(authHeader);
    if (!token || !this.verify(token)) return null;
    return { id: 'local', name: this.clientName, role: 'admin' };
  }

  get status(): LocalAuthStatus {
    return {
      enabled: this.enabled,
      ephemeral: this.explicitToken !== null,
      persisted: this.persisted,
      tokenFile: this.filePath,
      hasToken: this.resolvedToken !== null,
    };
  }

  /** For `bab token`: read the persisted token without generating a new one. */
  static readPersistedToken(filePath: string = defaultTokenFile()): string | null {
    return readTokenFile(filePath);
  }

  /** Authentication explicitly turned off (tests, `--no-auth`). */
  static disabled(): LocalAuth {
    return new LocalAuth({ disabled: true });
  }

  /** Build from environment variables, used by the CLI. */
  static fromEnv(options: { token?: string; tokenFile?: string; disabled?: boolean } = {}): LocalAuth {
    return new LocalAuth({
      token: options.token ?? process.env.BAB_API_TOKEN,
      tokenFile: options.tokenFile ?? process.env.BAB_API_TOKEN_FILE,
      disabled: options.disabled,
    });
  }
}

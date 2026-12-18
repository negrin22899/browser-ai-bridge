import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { LocalAuth, generateToken, TOKEN_PREFIX } from './local-auth.js';

describe('LocalAuth', () => {
  let dir: string;
  let tokenFile: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bab-token-'));
    tokenFile = path.join(dir, 'api-token');
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('generates high-entropy tokens with the bab_ prefix', () => {
    const a = generateToken();
    const b = generateToken();

    expect(a.startsWith(TOKEN_PREFIX)).toBe(true);
    // 32 random bytes as base64url ≈ 43 characters.
    expect(a.length).toBeGreaterThanOrEqual(43);
    expect(a).not.toBe(b);
  });

  it('creates and persists a token, then reuses it', () => {
    const first = new LocalAuth({ tokenFile });
    const token = first.ensureToken();

    expect(token).toBeTruthy();
    expect(fs.existsSync(tokenFile)).toBe(true);
    expect(fs.readFileSync(tokenFile, 'utf-8').trim()).toBe(token);
    expect(first.status.persisted).toBe(true);

    const second = new LocalAuth({ tokenFile });
    expect(second.ensureToken()).toBe(token);
  });

  it('stores the token with owner-only permissions on POSIX', () => {
    if (process.platform === 'win32') return;

    const auth = new LocalAuth({ tokenFile });
    auth.ensureToken();

    const mode = fs.statSync(tokenFile).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it('never writes an explicitly supplied token to disk', () => {
    const auth = new LocalAuth({ token: 'bab_explicit_token_value_123456', tokenFile });
    const token = auth.ensureToken();

    expect(token).toBe('bab_explicit_token_value_123456');
    expect(fs.existsSync(tokenFile)).toBe(false);
    expect(auth.status.ephemeral).toBe(true);
    expect(auth.status.persisted).toBe(false);
  });

  it('verifies correct tokens and rejects everything else', () => {
    const auth = new LocalAuth({ tokenFile });
    const token = auth.ensureToken()!;

    expect(auth.verify(token)).toBe(true);
    expect(auth.verify(`${token}x`)).toBe(false);
    expect(auth.verify(token.slice(0, -1))).toBe(false);
    expect(auth.verify('')).toBe(false);
    expect(auth.verify(null)).toBe(false);
    expect(auth.verify(undefined)).toBe(false);
    expect(auth.verify(generateToken())).toBe(false);
  });

  it('authenticates only a Bearer header carrying the token', () => {
    const auth = new LocalAuth({ tokenFile });
    const token = auth.ensureToken()!;

    expect(auth.authenticate(`Bearer ${token}`)).toMatchObject({ id: 'local', role: 'admin' });
    expect(auth.authenticate(`bearer ${token}`)).toMatchObject({ id: 'local' });
    expect(auth.authenticate(token)).toBeNull();
    expect(auth.authenticate(`Bearer wrong`)).toBeNull();
    expect(auth.authenticate(undefined)).toBeNull();
  });

  it('uses an existing token file, trimming whitespace', () => {
    fs.writeFileSync(tokenFile, '  bab_preexisting_token_abcdef123456  \n');

    const auth = new LocalAuth({ tokenFile });
    expect(auth.ensureToken()).toBe('bab_preexisting_token_abcdef123456');
    expect(auth.verify('bab_preexisting_token_abcdef123456')).toBe(true);
  });

  it('regenerates when the token file is empty', () => {
    fs.writeFileSync(tokenFile, '   \n');

    const auth = new LocalAuth({ tokenFile });
    const token = auth.ensureToken();

    expect(token).toBeTruthy();
    expect(token!.length).toBeGreaterThan(20);
    expect(fs.readFileSync(tokenFile, 'utf-8').trim()).toBe(token);
  });

  it('keeps the token in memory when it cannot be persisted', () => {
    // A path whose parent is a regular file can never be created.
    const notADirectory = path.join(dir, 'not-a-dir');
    fs.writeFileSync(notADirectory, 'x');
    const blocked = path.join(notADirectory, 'nested', 'api-token');
    const auth = new LocalAuth({ tokenFile: blocked });

    const token = auth.ensureToken();
    expect(token).toBeTruthy();
    expect(auth.verify(token)).toBe(true);
    expect(auth.status.persisted).toBe(false);
    expect(auth.status.tokenFile).toBe(blocked);
  });

  it('is a no-op when disabled', () => {
    const auth = LocalAuth.disabled();

    expect(auth.enabled).toBe(false);
    expect(auth.ensureToken()).toBeNull();
    expect(auth.verify('anything')).toBe(true);
    expect(auth.authenticate('Bearer anything')).toBeNull();
    expect(auth.status.enabled).toBe(false);
  });

  it('reads a persisted token without generating one', () => {
    expect(LocalAuth.readPersistedToken(tokenFile)).toBeNull();

    fs.writeFileSync(tokenFile, 'bab_read_only_value_1234567890\n');
    expect(LocalAuth.readPersistedToken(tokenFile)).toBe('bab_read_only_value_1234567890');
  });
});

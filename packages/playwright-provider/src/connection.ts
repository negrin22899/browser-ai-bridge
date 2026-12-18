import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { getBrowserInfo, type BrowserId } from './browsers.js';

export function validateCdpUrl(value: string): string {
  const url = new URL(value);
  if (url.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('CDP address must be a local HTTP endpoint, e.g. http://127.0.0.1:9222');
  }
  return url.origin;
}

/** A dedicated persistent profile shared by interactive login and background inference. */
export async function openBrowserLogin(options: { browser: BrowserId; profileDir: string; url: string; cdpPort?: number }): Promise<void> {
  const executablePath = getBrowserInfo(options.browser)?.executablePath;
  if (!executablePath) throw new Error(`Browser ${options.browser} is not installed`);
  const url = new URL(options.url);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw new Error('Invalid sign-in URL');
  const profile = resolve(options.profileDir);
  mkdirSync(profile, { recursive: true });
  // Interactive sign-in is a normal browser launch, not an automation session.
  // Keep the dedicated profile so background inference can reuse the login.
  if (options.cdpPort !== undefined && (!Number.isInteger(options.cdpPort) || options.cdpPort < 1 || options.cdpPort > 65535)) {
    throw new Error('Invalid local debugging port');
  }
  const child = spawn(executablePath, [`--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
    ...(options.cdpPort ? [`--remote-debugging-address=127.0.0.1`, `--remote-debugging-port=${options.cdpPort}`] : []),
    '--new-window', url.href], {
    stdio: 'ignore', windowsHide: false,
  });
  const close = () => { child.kill(); };
  const message = (value: any) => { if (value?.type === 'shutdown') close(); };
  process.once('SIGTERM', close);
  process.on('message', message);
  try {
    console.log(options.cdpPort ? 'Sign in and keep this window open to check the chat from the app.'
      : 'Sign in, then close this browser window. The profile will be reused in background mode.');
    console.log('If the site cannot be reached, check DNS, proxy or VPN settings. Signing in in your everyday browser does not transfer its session to this profile.');
    await new Promise<void>((done, reject) => {
      child.once('error', reject);
      child.once('exit', (code, signal) => code && !signal
        ? reject(new Error(`Sign-in browser exited with code ${code}`)) : done());
    });
  } finally {
    process.removeListener('SIGTERM', close);
    process.removeListener('message', message);
  }
}

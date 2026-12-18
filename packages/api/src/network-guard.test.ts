import { describe, it, expect } from 'vitest';
import {
  isAllowedHostHeader,
  isAllowedOrigin,
  isCrossSiteBrowserRequest,
  isLoopbackHostname,
  isPublicRoute,
  isWildcardBindHostname,
  splitHostHeader,
} from './network-guard.js';

describe('network guards', () => {
  it('separates loopback from wildcard binds', () => {
    expect(isLoopbackHostname('localhost')).toBe(true);
    expect(isLoopbackHostname('LOCALHOST')).toBe(true);
    expect(isLoopbackHostname('127.0.0.1')).toBe(true);
    expect(isLoopbackHostname('127.0.0.53')).toBe(true);
    expect(isLoopbackHostname('::1')).toBe(true);
    expect(isLoopbackHostname('[::1]')).toBe(true);

    // Binding these exposes the server to the network.
    expect(isLoopbackHostname('0.0.0.0')).toBe(false);
    expect(isLoopbackHostname('::')).toBe(false);
    expect(isLoopbackHostname('192.168.1.5')).toBe(false);
    expect(isLoopbackHostname('example.com')).toBe(false);
    expect(isLoopbackHostname('')).toBe(false);
    expect(isLoopbackHostname(undefined)).toBe(false);

    expect(isWildcardBindHostname('0.0.0.0')).toBe(true);
    expect(isWildcardBindHostname('::')).toBe(true);
    expect(isWildcardBindHostname('127.0.0.1')).toBe(false);
  });

  it('parses host headers with ports and IPv6 literals', () => {
    expect(splitHostHeader('localhost:3000')).toBe('localhost');
    expect(splitHostHeader('[::1]:3000')).toBe('::1');
    expect(splitHostHeader('example.com')).toBe('example.com');
    expect(splitHostHeader('')).toBeNull();
    expect(splitHostHeader(undefined)).toBeNull();
  });

  it('blocks foreign Host headers (DNS rebinding) but allows local ones', () => {
    expect(isAllowedHostHeader(undefined)).toBe(true);
    expect(isAllowedHostHeader('localhost:3000')).toBe(true);
    expect(isAllowedHostHeader('127.0.0.1:3000')).toBe(true);
    expect(isAllowedHostHeader('[::1]:3000')).toBe(true);
    expect(isAllowedHostHeader('0.0.0.0:3000')).toBe(true);

    expect(isAllowedHostHeader('rebind.attacker.test')).toBe(false);
    expect(isAllowedHostHeader('192.168.1.5:3000')).toBe(false);
    expect(isAllowedHostHeader('localhost.attacker.test:3000')).toBe(false);
  });

  it('rejects opaque and foreign origins, allows loopback and the allow-list', () => {
    // Non-browser clients send no Origin at all.
    expect(isAllowedOrigin(undefined)).toBe(true);
    expect(isAllowedOrigin(null)).toBe(true);

    expect(isAllowedOrigin('null')).toBe(false);
    expect(isAllowedOrigin('NULL')).toBe(false);

    expect(isAllowedOrigin('http://localhost:5173')).toBe(true);
    expect(isAllowedOrigin('http://127.0.0.1:3000')).toBe(true);
    expect(isAllowedOrigin('https://127.0.0.1')).toBe(true);

    expect(isAllowedOrigin('https://evil.example')).toBe(false);
    expect(isAllowedOrigin('file:///C:/app/index.html')).toBe(false);
    expect(isAllowedOrigin('data:text/html,<h1>x')).toBe(false);
    expect(isAllowedOrigin('not a url')).toBe(false);

    expect(isAllowedOrigin('https://ide.example', ['https://ide.example'])).toBe(true);
  });

  it('detects cross-site browser requests', () => {
    expect(isCrossSiteBrowserRequest('cross-site')).toBe(true);
    expect(isCrossSiteBrowserRequest('CROSS-SITE')).toBe(true);
    expect(isCrossSiteBrowserRequest('same-origin')).toBe(false);
    expect(isCrossSiteBrowserRequest('none')).toBe(false);
    expect(isCrossSiteBrowserRequest(undefined)).toBe(false);
  });

  it('only treats liveness and preflight as public', () => {
    expect(isPublicRoute('GET', '/health')).toBe(true);
    expect(isPublicRoute('OPTIONS', '/v1/chat/completions')).toBe(true);

    expect(isPublicRoute('POST', '/health')).toBe(false);
    expect(isPublicRoute('GET', '/v1/providers')).toBe(false);
    expect(isPublicRoute('GET', '/v1/events')).toBe(false);
    expect(isPublicRoute('DELETE', '/v1/sessions/x')).toBe(false);
  });
});

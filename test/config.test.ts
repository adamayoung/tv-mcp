import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

const KEY = Buffer.alloc(32, 7).toString('base64');
const ACCOUNT = '0123456789abcdef01234567';
const BASE = {
  PUBLIC_URL: 'https://mcp.example.com',
  OAUTH_TOKEN_KEY: KEY,
  TMDB_ACCESS_TOKEN: 'tmdb-read-token',
  ALLOWED_USERS: ACCOUNT,
};

describe('loadConfig', () => {
  it('uses container-friendly defaults', () => {
    const config = loadConfig(BASE);
    expect(config).toMatchObject({
      host: '0.0.0.0',
      port: 3000,
      logLevel: 'info',
      allowedHosts: [],
      allowedUsers: [ACCOUNT],
      authFailureLimit: 10,
      authFailureWindowMs: 900_000,
      callLimits: { perMinute: 60, perHour: 600 },
      trustProxy: 'loopback',
      tmdbAccessToken: 'tmdb-read-token',
      defaults: { region: 'GB', language: 'en-GB', tvRegion: 'East Midlands HD' },
    });
    expect(config.oauth.publicUrl.href).toBe('https://mcp.example.com/');
    expect(config.oauth.tokenKey).toEqual(Buffer.alloc(32, 7));
    expect(config.oauth).not.toHaveProperty('signInPassphrase');
    expect(config.oauth.accessTokenTtlSeconds).toBe(3600);
    expect(config.oauth.refreshTokenTtlSeconds).toBe(30 * 86_400);
    expect(config.oauth.redirectUris).toEqual([
      'https://claude.ai/api/mcp/auth_callback',
      'https://chatgpt.com/connector_platform_oauth_redirect',
    ]);
  });

  it('requires the TMDb token, without echoing an unresolved one', () => {
    expect(() => loadConfig({ ...BASE, TMDB_ACCESS_TOKEN: '' })).toThrow(/TMDB_ACCESS_TOKEN/);
    const ref = '@Microsoft.KeyVault(SecretUri=https://kv.example/secrets/tmdb)';
    expect(() => loadConfig({ ...BASE, TMDB_ACCESS_TOKEN: ref })).toThrow(/Key Vault/);
  });

  it('overrides the defaults', () => {
    const config = loadConfig({
      ...BASE,
      DEFAULT_REGION: 'us',
      DEFAULT_LANGUAGE: 'en-US',
      DEFAULT_TV_REGION: 'London HD',
    });
    expect(config.defaults).toEqual({ region: 'US', language: 'en-US', tvRegion: 'London HD' });
    // ISO 3166-1, and TMDb, say GB; people say UK.
    expect(loadConfig({ ...BASE, DEFAULT_REGION: 'uk' }).defaults.region).toBe('GB');
    expect(() => loadConfig({ ...BASE, DEFAULT_REGION: 'GBR' })).toThrow(/DEFAULT_REGION/);
  });

  it('requires the public URL, token key and at least one allowed TMDb account', () => {
    expect(() => loadConfig({})).toThrow(/PUBLIC_URL/);
    expect(() => loadConfig({ ...BASE, OAUTH_TOKEN_KEY: '' })).toThrow(/OAUTH_TOKEN_KEY/);
    expect(() => loadConfig({ ...BASE, ALLOWED_USERS: '' })).toThrow(/ALLOWED_USERS/);
    expect(() => loadConfig({ ...BASE, ALLOWED_USERS: ' , ' })).toThrow(/ALLOWED_USERS/);
  });

  it('no longer reads a sign-in passphrase', () => {
    expect(() => loadConfig({ ...BASE, SIGNIN_PASSPHRASE: 'short' })).not.toThrow();
  });

  it('parses lists and treats empty values as unset', () => {
    const config = loadConfig({
      ...BASE,
      PORT: '',
      ALLOWED_HOSTS: 'mcp.example.com, localhost',
      ALLOWED_USERS: '1A2B3C4D5E6F7A8B9C0D1E2F, 0123456789abcdef01234567',
      AUTH_FAILURE_WINDOW_SECONDS: '60',
    });
    expect(config.port).toBe(3000);
    expect(config.allowedHosts).toEqual(['mcp.example.com', 'localhost']);
    expect(config.allowedUsers).toEqual(['1a2b3c4d5e6f7a8b9c0d1e2f', '0123456789abcdef01234567']);
    expect(config.authFailureWindowMs).toBe(60_000);
  });

  it('refuses ALLOWED_USERS entries that are not TMDb account ids', () => {
    expect(() => loadConfig({ ...BASE, ALLOWED_USERS: 'me' })).toThrow(/account ids/);
    expect(() => loadConfig({ ...BASE, ALLOWED_USERS: 'me@example.com' })).toThrow(/account ids/);
  });

  it('reads tool call limits and rejects zero', () => {
    const config = loadConfig({ ...BASE, READ_CALLS_PER_MINUTE: '5', READ_CALLS_PER_HOUR: '50' });
    expect(config.callLimits).toEqual({ perMinute: 5, perHour: 50 });
    expect(() => loadConfig({ ...BASE, READ_CALLS_PER_HOUR: '0' })).toThrow(/READ_CALLS_PER_HOUR/);
  });

  it('parses TRUST_PROXY as loopback or a hop count', () => {
    expect(loadConfig({ ...BASE, TRUST_PROXY: 'loopback' }).trustProxy).toBe('loopback');
    expect(loadConfig({ ...BASE, TRUST_PROXY: '1' }).trustProxy).toBe(1);
    expect(() => loadConfig({ ...BASE, TRUST_PROXY: 'true' })).toThrow(/TRUST_PROXY/);
  });

  it('rejects invalid values', () => {
    expect(() => loadConfig({ ...BASE, PORT: 'abc' })).toThrow(/PORT/);
    expect(() => loadConfig({ ...BASE, LOG_LEVEL: 'loud' })).toThrow(/LOG_LEVEL/);
  });

  it('rejects a bad PUBLIC_URL', () => {
    expect(() => loadConfig({ ...BASE, PUBLIC_URL: 'http://mcp.example.com' })).toThrow(/https/);
    expect(() => loadConfig({ ...BASE, PUBLIC_URL: 'https://mcp.example.com/mcp' })).toThrow(
      /origin/,
    );
    expect(loadConfig({ ...BASE, PUBLIC_URL: 'http://localhost:3000' }).oauth).toBeDefined();
  });

  it('rejects a key that is not 32 base64 bytes, without echoing it', () => {
    const short = Buffer.alloc(16, 1).toString('base64');
    try {
      loadConfig({ ...BASE, OAUTH_TOKEN_KEY: short });
      expect.unreachable();
    } catch (error) {
      expect(String(error)).toMatch(/OAUTH_TOKEN_KEY/);
      expect(String(error)).not.toContain(short);
    }
  });

  it('rejects an unresolved Key Vault reference for the token key, without echoing it', () => {
    const ref = '@Microsoft.KeyVault(SecretUri=https://x/)';
    try {
      loadConfig({ ...BASE, OAUTH_TOKEN_KEY: ref });
      expect.unreachable();
    } catch (error) {
      expect(String(error)).toMatch(/Key Vault/);
      expect(String(error)).not.toContain('https://x/');
    }
  });

  it('rejects non-https extra redirect URIs', () => {
    expect(() => loadConfig({ ...BASE, OAUTH_REDIRECT_URIS: 'http://app.example.com/cb' })).toThrow(
      /OAUTH_REDIRECT_URIS/,
    );
  });
});

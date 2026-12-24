import { createHash, randomBytes } from 'node:crypto';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';
import { createApp } from '../../src/http/app.js';
import { fingerprint, TokenSealer } from '../../src/oauth/sealer.js';
import { createLogger } from '../../src/util/logger.js';
import { TMDB_TOKEN } from '../fakeTmdb.js';
import { ACCOUNT_ID, fakeTmdbAuth } from './fakeTmdbAuth.js';

/**
 * The OAuth endpoints as clients see them: /register, /authorize, /token and the metadata. These
 * were written against the MCP SDK's own router, which our handlers replaced, so clients that
 * worked with that keep working. The TMDb sign-in in the middle is tested in flow.test.ts.
 */
const BASE = 'https://mcp.example.com';
const CLAUDE = 'https://claude.ai/api/mcp/auth_callback';
const LOOPBACK = 'http://127.0.0.1:4000/callback';
const NOW = Date.parse('2026-12-09T12:00:00Z');

function setup() {
  const lines: string[] = [];
  const config = loadConfig({
    PUBLIC_URL: BASE,
    OAUTH_TOKEN_KEY: randomBytes(32).toString('base64'),
    TMDB_ACCESS_TOKEN: TMDB_TOKEN,
    ALLOWED_USERS: ACCOUNT_ID,
  });
  const app = createApp(config, {
    logger: createLogger({ level: 'debug', sink: (line) => lines.push(line) }),
    fetch: fakeTmdbAuth().fetch,
    now: () => NOW,
  });
  const sealer = new TokenSealer(config.oauth.tokenKey);
  const register = async (redirectUris: string[]) => {
    const res = await request(app)
      .post('/register')
      .send({ redirect_uris: redirectUris, token_endpoint_auth_method: 'none' });
    return res.body.client_id as string;
  };
  const token = (form: Record<string, string>) =>
    request(app).post('/token').type('form').send(form);
  /** A code as the TMDb callback would issue it, for `client`. */
  const code = (client: string, challenge: string) =>
    sealer.seal('code', {
      cid: fingerprint(client),
      r: CLAUDE,
      cc: challenge,
      jti: randomBytes(8).toString('hex'),
      exp: NOW / 1000 + 60,
      sub: ACCOUNT_ID,
    });
  return { app, lines, register, token, code };
}

function pkce() {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

const authorizeParams = (clientId: string, overrides: Record<string, string | undefined> = {}) => ({
  response_type: 'code',
  client_id: clientId,
  redirect_uri: CLAUDE,
  code_challenge: pkce().challenge,
  code_challenge_method: 'S256',
  state: 'xyz',
  ...overrides,
});

describe('metadata', () => {
  it('serves the authorization server metadata', async () => {
    const res = await request(setup().app).get('/.well-known/oauth-authorization-server');
    expect(res.status).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBe('*');
    expect(res.body).toEqual({
      issuer: `${BASE}/`,
      authorization_endpoint: `${BASE}/authorize`,
      token_endpoint: `${BASE}/token`,
      registration_endpoint: `${BASE}/register`,
      response_types_supported: ['code'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['client_secret_post', 'none'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      authorization_response_iss_parameter_supported: true,
    });
  });

  it.each(['', '/mcp'])('serves the protected resource metadata at %s', async (path) => {
    const res = await request(setup().app).get(`/.well-known/oauth-protected-resource${path}`);
    expect(res.status).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBe('*');
    expect(res.body).toEqual({
      resource: `${BASE}/mcp`,
      authorization_servers: [`${BASE}/`],
      resource_name: 'TV MCP: movies, TV and streaming',
    });
  });
});

describe('methods and CORS', () => {
  it.each([
    ['get', '/register', 'POST'],
    ['get', '/token', 'POST'],
    ['delete', '/authorize', 'GET, POST'],
    ['post', '/.well-known/oauth-authorization-server', 'GET, OPTIONS'],
    ['post', '/.well-known/oauth-protected-resource/mcp', 'GET, OPTIONS'],
  ] as const)('refuses %s %s', async (method, path, allow) => {
    const res = await request(setup().app)[method](path);
    expect(res.status).toBe(405);
    expect(res.headers.allow).toBe(allow);
    expect(res.body.error).toBe('method_not_allowed');
  });

  it.each(['/register', '/token', '/.well-known/oauth-authorization-server'])(
    'answers a browser preflight for %s',
    async (path) => {
      const res = await request(setup().app)
        .options(path)
        .set('Origin', 'https://app.example.com')
        .set('Access-Control-Request-Method', 'POST')
        .set('Access-Control-Request-Headers', 'content-type,mcp-protocol-version');
      expect(res.status).toBe(204);
      expect(res.headers['access-control-allow-origin']).toBe('*');
      expect(res.headers['access-control-allow-headers']).toBe('content-type,mcp-protocol-version');
      expect(res.headers['access-control-allow-methods']).toContain('POST');
    },
  );
});

describe('POST /register', () => {
  it('registers a public client: no secret, never cached, readable by browsers', async () => {
    const res = await request(setup().app)
      .post('/register')
      .send({ redirect_uris: [CLAUDE], client_name: 'Claude', scope: 'ignored' });
    expect(res.status).toBe(201);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['access-control-allow-origin']).toBe('*');
    expect(res.body).toEqual({
      client_id: expect.any(String),
      client_id_issued_at: NOW / 1000,
      client_name: 'Claude',
      redirect_uris: [CLAUDE],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    });
  });

  it.each([
    ['nothing', {}],
    ['a bad URI', { redirect_uris: ['not a url'] }],
    ['a script URI', { redirect_uris: ['javascript:alert(1)'] }],
    ['no URIs', { redirect_uris: [] }],
    ['too many URIs', { redirect_uris: Array<string>(6).fill(CLAUDE) }],
  ])('refuses %s', async (_name, body) => {
    const res = await request(setup().app).post('/register').send(body);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_client_metadata');
    expect(res.body.error_description).toBeTypeOf('string');
  });

  it('limits how often one IP can register', async () => {
    const { app } = setup();
    const statuses = [];
    for (let i = 0; i < 31; i += 1) {
      statuses.push((await request(app).post('/register').send({})).status);
    }
    expect(statuses.slice(0, 30)).toEqual(Array(30).fill(400));
    const res = await request(app).post('/register').send({});
    expect(res.status).toBe(429);
    expect(res.body.error).toBe('too_many_requests');
  });
});

describe('/authorize', () => {
  it('takes the request by GET or POST', async () => {
    const s = setup();
    const params = authorizeParams(await s.register([CLAUDE]));
    const get = await request(s.app).get('/authorize').query(params);
    const post = await request(s.app).post('/authorize').type('form').send(params);
    for (const res of [get, post]) {
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.text).toContain('Continue to TMDb');
    }
  });

  // Until the redirect URI is known to belong to the client, nothing may be redirected to it.
  it('answers an unknown client or redirect URI itself, never with a redirect', async () => {
    const s = setup();
    const client = await s.register([CLAUDE]);
    const two = await s.register([CLAUDE, LOOPBACK]);
    const cases: [Record<string, string | undefined>, string][] = [
      [authorizeParams('forged'), 'invalid_client'],
      [authorizeParams(client, { client_id: undefined }), 'invalid_request'],
      [authorizeParams(client, { redirect_uri: 'https://evil.example/cb' }), 'invalid_request'],
      [authorizeParams(client, { redirect_uri: `${CLAUDE}/x` }), 'invalid_request'],
      [authorizeParams(client, { redirect_uri: 'not a url' }), 'invalid_request'],
      [authorizeParams(two, { redirect_uri: undefined }), 'invalid_request'],
    ];
    for (const [query, error] of cases) {
      const res = await request(s.app).get('/authorize').query(query);
      expect(res.status, JSON.stringify(query)).toBe(400);
      expect(res.headers.location).toBeUndefined();
      expect(res.body.error).toBe(error);
    }
  });

  it('uses the only registered redirect URI when none is sent', async () => {
    const s = setup();
    const client = await s.register([CLAUDE]);
    const res = await request(s.app)
      .get('/authorize')
      .query(authorizeParams(client, { redirect_uri: undefined }));
    expect(res.status).toBe(200);
  });

  it('lets a loopback client change port, and nothing else', async () => {
    const s = setup();
    const client = await s.register([LOOPBACK]);
    const status = async (redirect_uri: string) =>
      (await request(s.app).get('/authorize').query(authorizeParams(client, { redirect_uri })))
        .status;
    expect(await status('http://127.0.0.1:51234/callback')).toBe(200);
    expect(await status('http://127.0.0.1:51234/other')).toBe(400);
    expect(await status('http://localhost:4000/callback')).toBe(400);
    expect(await status('https://127.0.0.1:4000/callback')).toBe(400);
    expect(await status('http://127.0.0.1:4000/callback?x=1')).toBe(400);
  });

  it.each([
    ['response_type', { response_type: 'token' }],
    ['no challenge', { code_challenge: undefined }],
    ['a plain challenge', { code_challenge_method: 'plain' }],
    ['a short challenge', { code_challenge: 'short' }],
    ['a bad resource', { resource: 'nope' }],
  ])('sends other errors back to the client: %s', async (_name, overrides) => {
    const s = setup();
    const res = await request(s.app)
      .get('/authorize')
      .query(authorizeParams(await s.register([CLAUDE]), overrides));
    expect(res.status).toBe(302);
    const location = new URL(res.headers.location as string);
    expect(location.origin + location.pathname).toBe(CLAUDE);
    expect(location.searchParams.get('error')).toBe('invalid_request');
    expect(location.searchParams.get('error_description')).toBeTruthy();
    expect(location.searchParams.get('iss')).toBe(`${BASE}/`);
  });
});

describe('POST /token', () => {
  it('exchanges a code once, for the verifier that matches', async () => {
    const s = setup();
    const client = await s.register([CLAUDE]);
    const { verifier, challenge } = pkce();
    const form = {
      grant_type: 'authorization_code',
      client_id: client,
      code: s.code(client, challenge),
    };
    // A wrong verifier doesn't use the code up.
    const wrong = await s.token({ ...form, code_verifier: pkce().verifier });
    expect(wrong.status).toBe(400);
    expect(wrong.body.error).toBe('invalid_grant');

    const res = await s.token({ ...form, code_verifier: verifier });
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['access-control-allow-origin']).toBe('*');
    expect(res.body).toEqual({
      access_token: expect.any(String),
      refresh_token: expect.any(String),
      token_type: 'Bearer',
      expires_in: expect.any(Number),
    });

    const again = await s.token({ ...form, code_verifier: verifier });
    expect(again.body.error).toBe('invalid_grant');
  });

  it('refuses a code issued to another client or redirect URI', async () => {
    const s = setup();
    const client = await s.register([CLAUDE]);
    const other = await s.register([LOOPBACK]);
    const { verifier, challenge } = pkce();
    const form = {
      grant_type: 'authorization_code',
      code: s.code(client, challenge),
      code_verifier: verifier,
    };
    const cases: Record<string, string>[] = [
      { client_id: other },
      { client_id: client, redirect_uri: LOOPBACK },
    ];
    for (const extra of cases) {
      const res = await s.token({ ...form, ...extra });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('invalid_grant');
    }
  });

  it('names what is wrong with a request', async () => {
    const s = setup();
    const client_id = await s.register([CLAUDE]);
    const cases: [Record<string, string>, string][] = [
      [{}, 'invalid_request'],
      [{ client_id: 'forged', grant_type: 'refresh_token' }, 'invalid_client'],
      [{ client_id }, 'invalid_request'],
      [{ client_id, grant_type: 'password' }, 'unsupported_grant_type'],
      [{ client_id, grant_type: 'authorization_code' }, 'invalid_request'],
      [{ client_id, grant_type: 'refresh_token' }, 'invalid_request'],
      [{ client_id, grant_type: 'refresh_token', refresh_token: 'forged' }, 'invalid_grant'],
      [
        { client_id, grant_type: 'refresh_token', refresh_token: 'x', resource: 'nope' },
        'invalid_request',
      ],
    ];
    for (const [form, error] of cases) {
      const res = await s.token(form);
      expect(res.status, JSON.stringify(form)).toBe(400);
      expect(res.body.error, JSON.stringify(form)).toBe(error);
    }
  });
});

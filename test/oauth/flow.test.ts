import { createHash, randomBytes } from 'node:crypto';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';
import { createApp } from '../../src/http/app.js';
import { createLogger } from '../../src/util/logger.js';
import { TMDB_TOKEN } from '../fakeTmdb.js';
import { ACCOUNT_ID, fakeTmdbAuth, REQUEST_TOKEN, USER_ACCESS_TOKEN } from './fakeTmdbAuth.js';

const BASE = 'https://mcp.example.com';
const RESOURCE = `${BASE}/mcp`;
const CLAUDE = 'https://claude.ai/api/mcp/auth_callback';
const CHATGPT = 'https://chatgpt.com/connector_platform_oauth_redirect';
const MUSE = 'https://agent.meta.ai/api/hatch/oauth/callback';
const KEY = randomBytes(32).toString('base64');
const MCP_HEADERS = { Accept: 'application/json, text/event-stream' };
const OTHER_ACCOUNT = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const SECRETS = [TMDB_TOKEN, REQUEST_TOKEN, USER_ACCESS_TOKEN];

function setup(env: NodeJS.ProcessEnv = {}, clock = { now: Date.parse('2026-12-09T12:00:00Z') }) {
  const lines: string[] = [];
  const tmdb = fakeTmdbAuth();
  const app = createApp(
    loadConfig({
      PUBLIC_URL: BASE,
      OAUTH_TOKEN_KEY: KEY,
      TMDB_ACCESS_TOKEN: TMDB_TOKEN,
      ALLOWED_USERS: ACCOUNT_ID,
      AUTH_FAILURE_LIMIT: '3',
      ...env,
    }),
    {
      logger: createLogger({ level: 'debug', sink: (line) => lines.push(line) }),
      fetch: tmdb.fetch,
      now: () => clock.now,
    },
  );
  return { app, lines, clock, tmdb };
}

type Setup = ReturnType<typeof setup>;
type App = Setup['app'];

function pkce() {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

async function register(app: App, redirectUris = [CLAUDE]) {
  return request(app).post('/register').send({
    redirect_uris: redirectUris,
    client_name: 'Claude',
    token_endpoint_auth_method: 'none',
  });
}

function authorizeQuery(
  clientId: string,
  challenge: string,
  overrides: Record<string, string> = {},
) {
  return {
    response_type: 'code',
    client_id: clientId,
    redirect_uri: CLAUDE,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'xyz',
    resource: RESOURCE,
    ...overrides,
  };
}

function hidden(html: string, name: string): string {
  const value = new RegExp(`name="${name}" value="([^"]+)"`).exec(html)?.[1];
  if (value === undefined) throw new Error(`no ${name} field`);
  return value;
}

/** The `name=value` part of each Set-Cookie header, ready to send back. */
function cookies(res: request.Response): string {
  const set = res.headers['set-cookie'] as unknown as string[] | undefined;
  return (set ?? []).map((cookie) => cookie.split(';')[0]).join('; ');
}

/** Register, authorize and press "Continue to TMDb": the trip to TMDb and its callback URL. */
async function start(s: Setup) {
  const client = (await register(s.app)).body.client_id as string;
  const { verifier, challenge } = pkce();
  const page = await request(s.app).get('/authorize').query(authorizeQuery(client, challenge));
  const login = await request(s.app)
    .post('/login')
    .type('form')
    .send({ request: hidden(page.text, 'request') });
  const sent = s.tmdb.state.bodies.at(-1)?.body as { redirect_to?: string } | undefined;
  return {
    client,
    verifier,
    page,
    login,
    callback: sent?.redirect_to ?? '',
    cookie: cookies(login),
  };
}

/** Follow TMDb's redirect back to us, as the browser would. */
function callback(s: Setup, url: string, cookie: string) {
  const target = new URL(url);
  return request(s.app)
    .get(target.pathname + target.search)
    .set('Cookie', cookie);
}

/** The whole sign-in: start, approve on TMDb, callback, then exchange the code. */
async function signIn(s: Setup) {
  const started = await start(s);
  s.tmdb.approve();
  const back = await callback(s, started.callback, started.cookie);
  const code = new URL(back.headers.location as string).searchParams.get('code');
  const res = await request(s.app).post('/token').type('form').send({
    grant_type: 'authorization_code',
    client_id: started.client,
    code,
    code_verifier: started.verifier,
    redirect_uri: CLAUDE,
    resource: RESOURCE,
  });
  return { ...started, back, code, res };
}

const rpc = (method: string, params: Record<string, unknown> = {}) => ({
  jsonrpc: '2.0',
  id: 1,
  method,
  params,
});

function expectNoSecretsIn(s: Setup, ...texts: string[]) {
  const all = [s.lines.join('\n'), ...texts].join('\n');
  for (const secret of SECRETS) expect(all).not.toContain(secret);
}

describe('OAuth sign-in with TMDb v4 approval', () => {
  it('shows a Continue to TMDb page, not a passphrase', async () => {
    const s = setup();
    const { page } = await start(s);
    expect(page.status).toBe(200);
    expect(page.text).toContain('Continue to TMDb');
    expect(page.text).not.toMatch(/passphrase/i);
    // The form's POST redirects to TMDb, so form-action must allow it.
    expect(page.headers['content-security-policy']).toContain('https://www.themoviedb.org');
  });

  it('asks TMDb for a request token and sends the browser to approve it', async () => {
    const s = setup();
    const { login, callback: back, cookie } = await start(s);
    expect(login.status).toBe(303);
    const location = new URL(login.headers.location as string);
    expect(location.origin + location.pathname).toBe('https://www.themoviedb.org/auth/access');
    expect(location.searchParams.get('request_token')).toBe(REQUEST_TOKEN);
    expect(s.tmdb.tmdb.state.requests).toEqual(['POST /4/auth/request_token']);
    expect(back).toMatch(/^https:\/\/mcp\.example\.com\/login\/callback\/[A-Za-z0-9_-]+$/);
    // The request token rides in a short-lived cookie scoped to the callback, never the URL.
    expect(back).not.toContain(REQUEST_TOKEN);
    const setCookie = (login.headers['set-cookie'] as unknown as string[]).join('\n');
    expect(setCookie).toMatch(/Path=\/login\/callback/);
    expect(setCookie).toMatch(/HttpOnly/);
    expect(setCookie).toMatch(/Secure/);
    expect(setCookie).toMatch(/SameSite=Lax/);
    expect(cookie).not.toContain(REQUEST_TOKEN);
  });

  it('signs in once TMDb approves, lists the tools and logs no tokens', async () => {
    const s = setup();
    const { back, res } = await signIn(s);
    expect(back.status).toBe(303);
    const redirect = new URL(back.headers.location as string);
    expect(redirect.origin + redirect.pathname).toBe(CLAUDE);
    expect(redirect.searchParams.get('state')).toBe('xyz');
    expect(redirect.searchParams.get('iss')).toBe(`${BASE}/`);
    expect(s.tmdb.state.bodies.at(-1)).toEqual({
      path: '/4/auth/access_token',
      body: { request_token: REQUEST_TOKEN },
    });
    // The pending-sign-in cookie is cleared.
    expect((back.headers['set-cookie'] as unknown as string[]).join('\n')).toMatch(
      /Max-Age=0|Expires=Thu, 01 Jan 1970/,
    );

    expect(res.status).toBe(200);
    const token = res.body.access_token as string;
    const list = await request(s.app)
      .post('/mcp')
      .set(MCP_HEADERS)
      .set('Authorization', `Bearer ${token}`)
      .send(rpc('tools/list'));
    expect(list.status).toBe(200);
    const names = (list.body.result.tools as { name: string }[]).map((tool) => tool.name);
    expect(names).toContain('list_genres');
    expect(s.lines.join('\n')).toContain('"event":"login"');
    expectNoSecretsIn(s, JSON.stringify(res.body), back.headers.location as string);
  });

  it('still works when TMDb adds query parameters to the callback', async () => {
    const s = setup();
    const started = await start(s);
    s.tmdb.approve();
    const back = await callback(s, `${started.callback}?approved=true`, started.cookie);
    expect(back.status).toBe(303);
    expect(new URL(back.headers.location as string).searchParams.get('code')).toBeTruthy();
  });

  it('shows the same page when the user did not approve, and counts the failure', async () => {
    const s = setup();
    const started = await start(s);
    const back = await callback(s, started.callback, started.cookie);
    expect(back.status).toBe(403);
    expect(back.text).toContain('Sign-in didn');
    expect(back.headers.location).toBeUndefined();
    expect(back.text).not.toContain(ACCOUNT_ID);
    expect(s.lines.join('\n')).toContain('"event":"login_failed"');
    expectNoSecretsIn(s, back.text);
  });

  it('refuses an account not in ALLOWED_USERS and shows the user their account id', async () => {
    const s = setup({ ALLOWED_USERS: OTHER_ACCOUNT });
    const started = await start(s);
    s.tmdb.approve();
    const back = await callback(s, started.callback, started.cookie);
    expect(back.status).toBe(403);
    expect(back.text).toContain('Sign-in didn');
    expect(back.text).toContain(ACCOUNT_ID);
    expect(back.text).toContain('ALLOWED_USERS');
    expect(back.headers.location).toBeUndefined();
    expect(s.lines.join('\n')).toContain('"event":"login_not_allowed"');
    // The account id is personal: it goes on the user's own page, not in the logs.
    expect(s.lines.join('\n')).not.toContain(ACCOUNT_ID);
    expectNoSecretsIn(s, back.text);
  });

  it('refuses an expired sign-in', async () => {
    const s = setup();
    const started = await start(s);
    s.tmdb.approve();
    s.clock.now += 16 * 60 * 1000;
    const back = await callback(s, started.callback, started.cookie);
    expect(back.status).toBe(403);
    expect(back.text).toContain('Sign-in didn');
    expect(s.tmdb.state.bodies.map((b) => b.path)).not.toContain('/4/auth/access_token');
  });

  it('refuses a forged state', async () => {
    const s = setup();
    const started = await start(s);
    s.tmdb.approve();
    const forged = `${BASE}/login/callback/${randomBytes(120).toString('base64url')}`;
    const back = await callback(s, forged, started.cookie);
    expect(back.status).toBe(403);
    expect(back.text).toContain('Sign-in didn');
  });

  it('refuses a callback without the cookie from the browser that started it', async () => {
    const s = setup();
    const started = await start(s);
    s.tmdb.approve();
    const back = await callback(s, started.callback, '');
    expect(back.status).toBe(403);
    // A cookie from another sign-in doesn't match this one either.
    const other = await start(s);
    const crossed = await callback(s, started.callback, other.cookie);
    expect(crossed.status).toBe(403);
    expect(s.tmdb.state.bodies.map((b) => b.path)).not.toContain('/4/auth/access_token');
  });

  it("ends the sign-in when the approving user's browser isn't the one that started it", async () => {
    // Someone not on the allow list starts a sign-in and sends the TMDb link to someone who is.
    const s = setup();
    const attacker = await start(s);
    s.tmdb.approve();
    // The user approves, and TMDb sends their browser (which has no cookie) to the callback.
    expect((await callback(s, attacker.callback, '')).status).toBe(403);
    // The attacker's browser can't finish what the user approved.
    const back = await callback(s, attacker.callback, attacker.cookie);
    expect(back.status).toBe(403);
    expect(back.headers.location).toBeUndefined();
    expect(s.tmdb.state.bodies.map((b) => b.path)).not.toContain('/4/auth/access_token');
  });

  it('ends the sign-in even when the approving browser is rate limited', async () => {
    const s = setup();
    const attacker = await start(s);
    const forged = `${BASE}/login/callback/forged`;
    const from = (ip: string, url: string, cookie: string) =>
      callback(s, url, cookie).set('X-Forwarded-For', ip);
    for (let i = 0; i < 3; i += 1) await from('192.0.2.1', forged, '');
    s.tmdb.approve();
    expect((await from('192.0.2.1', attacker.callback, '')).status).toBe(429);
    const back = await from('192.0.2.2', attacker.callback, attacker.cookie);
    expect(back.status).toBe(403);
    expect(back.headers.location).toBeUndefined();
  });

  it("can't be polled until the user approves: a callback works once", async () => {
    const s = setup();
    const started = await start(s);
    expect((await callback(s, started.callback, started.cookie)).status).toBe(403);
    s.tmdb.approve();
    const back = await callback(s, started.callback, started.cookie);
    expect(back.status).toBe(403);
    expect(back.headers.location).toBeUndefined();
  });

  it('limits how often one IP can start a sign-in, so TMDb is not flooded', async () => {
    const s = setup();
    const { page } = await start(s);
    const press = () =>
      request(s.app)
        .post('/login')
        .type('form')
        .send({ request: hidden(page.text, 'request') });
    let last = await press();
    for (let i = 0; i < 40; i += 1) last = await press();
    expect(last.status).toBe(429);
    expect(last.headers['retry-after']).toBeDefined();
    expect(last.text).toContain('Too many attempts');
    expect(s.tmdb.tmdb.state.requests.length).toBeLessThanOrEqual(30);
  });

  it('returns a long state unchanged, and refuses one too long to carry', async () => {
    const s = setup();
    const client = (await register(s.app)).body.client_id as string;
    const authorize = (state: string) =>
      request(s.app)
        .get('/authorize')
        .query(authorizeQuery(client, pkce().challenge, { state }));

    const longest = 's'.repeat(1024);
    const page = await authorize(longest);
    expect(page.status).toBe(200);
    await request(s.app)
      .post('/login')
      .type('form')
      .send({ request: hidden(page.text, 'request') })
      .then(async (login) => {
        const sent = s.tmdb.state.bodies.at(-1)?.body as { redirect_to: string };
        s.tmdb.approve();
        const back = await callback(s, sent.redirect_to, cookies(login));
        expect(new URL(back.headers.location as string).searchParams.get('state')).toBe(longest);
      });

    // Cutting it short would fail the client's own state check after the user had approved.
    const refused = await authorize(`${longest}s`);
    expect(refused.status).toBe(302);
    const location = new URL(refused.headers.location as string);
    expect(location.searchParams.get('error')).toBe('invalid_request');
  });

  it('says TMDb is unavailable when it is down, at either step', async () => {
    const s = setup();
    s.tmdb.state.down = true;
    const client = (await register(s.app)).body.client_id as string;
    const page = await request(s.app)
      .get('/authorize')
      .query(authorizeQuery(client, pkce().challenge));
    const login = await request(s.app)
      .post('/login')
      .type('form')
      .send({ request: hidden(page.text, 'request') });
    expect(login.status).toBe(502);
    expect(login.text).toContain('TMDb');

    s.tmdb.state.down = false;
    const started = await start(s);
    s.tmdb.approve();
    s.tmdb.state.down = true;
    const back = await callback(s, started.callback, started.cookie);
    expect(back.status).toBe(502);
    expectNoSecretsIn(s, login.text, back.text);
  });

  it('refuses a forged or expired authorization request at /login without calling TMDb', async () => {
    const s = setup();
    const login = await request(s.app).post('/login').type('form').send({ request: 'forged' });
    expect(login.status).toBe(403);
    expect(s.tmdb.tmdb.state.requests).toEqual([]);
  });

  it('rate limits an IP after repeated failed sign-ins', async () => {
    const s = setup();
    for (let i = 0; i < 3; i += 1) {
      const started = await start(s);
      await callback(s, started.callback, started.cookie);
    }
    const started = await start(s);
    expect(started.login.status).toBe(429);
    expect(started.login.headers['retry-after']).toBeDefined();
  });

  it('refreshes tokens, and a refresh re-checks ALLOWED_USERS', async () => {
    const clock = { now: Date.parse('2026-12-09T12:00:00Z') };
    const s = setup({}, clock);
    const { client, res } = await signIn(s);
    const refresh = (app: App) =>
      request(app).post('/token').type('form').send({
        grant_type: 'refresh_token',
        client_id: client,
        refresh_token: res.body.refresh_token,
        resource: RESOURCE,
      });
    const refreshed = await refresh(s.app);
    expect(refreshed.status).toBe(200);
    expect(refreshed.body.access_token).toBeTypeOf('string');

    // The operator removes the account: same key, new allow-list.
    const removed = setup({ ALLOWED_USERS: OTHER_ACCOUNT }, clock);
    const refused = await refresh(removed.app);
    expect(refused.status).toBe(400);
    expect(refused.body.error).toBe('invalid_grant');
    const mcp = await request(removed.app)
      .post('/mcp')
      .set(MCP_HEADERS)
      .set('Authorization', `Bearer ${res.body.access_token as string}`)
      .send(rpc('tools/list'));
    expect(mcp.status).toBe(403);
  });

  it('challenges /mcp without a token', async () => {
    const s = setup();
    const res = await request(s.app).post('/mcp').set(MCP_HEADERS).send(rpc('tools/list'));
    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toContain('resource_metadata=');
  });
});

describe('Other OAuth clients (ChatGPT, Muse)', () => {
  it('advertises RFC 9207 iss, so ChatGPT uses its stable callback', async () => {
    const s = setup();
    const res = await request(s.app).get('/.well-known/oauth-authorization-server');
    expect(res.status).toBe(200);
    expect(res.body.authorization_response_iss_parameter_supported).toBe(true);
    expect(res.body.code_challenge_methods_supported).toContain('S256');
    expect(res.body.registration_endpoint).toBe(`${BASE}/register`);
  });

  it("registers ChatGPT's callback out of the box, and lookalikes never", async () => {
    const s = setup();
    expect((await register(s.app, [CHATGPT])).status).toBe(201);
    for (const uri of [
      'https://chatgpt.com.evil.example/connector_platform_oauth_redirect',
      'https://chatgpt.com/connector_platform_oauth_redirect/x',
      'http://chatgpt.com/connector_platform_oauth_redirect',
      MUSE,
    ]) {
      expect((await register(s.app, [uri])).status, uri).toBe(400);
    }
  });

  it('registers Muse (or any client) once its callback is in OAUTH_REDIRECT_URIS, exactly', async () => {
    const s = setup({
      OAUTH_REDIRECT_URIS: `${MUSE}, https://app.example.com/cb`,
    });
    expect((await register(s.app, [MUSE])).status).toBe(201);
    expect((await register(s.app, ['https://app.example.com/cb'])).status).toBe(201);
    expect((await register(s.app, [CHATGPT])).status).toBe(201);
    expect((await register(s.app, [`${MUSE}2`])).status).toBe(400);
  });

  it('sends iss on error redirects too', async () => {
    const s = setup();
    const client = (await register(s.app)).body.client_id as string;
    const res = await request(s.app)
      .get('/authorize')
      .query(authorizeQuery(client, pkce().challenge, { resource: 'https://other.example/mcp' }));
    expect(res.status).toBe(302);
    const location = new URL(res.headers.location as string);
    expect(location.searchParams.get('error')).toBe('invalid_target');
    expect(location.searchParams.get('iss')).toBe(`${BASE}/`);
  });

  it('accepts the bare origin as the resource, as some clients send', async () => {
    const s = setup();
    const client = (await register(s.app)).body.client_id as string;
    for (const resource of [BASE, `${BASE}/`, `${RESOURCE}/`]) {
      const res = await request(s.app)
        .get('/authorize')
        .query(authorizeQuery(client, pkce().challenge, { resource }));
      expect(res.status, resource).toBe(200);
    }
  });

  it('takes the client_id from a Basic header (client_secret_basic clients)', async () => {
    const s = setup();
    const started = await start(s);
    s.tmdb.approve();
    const back = await callback(s, started.callback, started.cookie);
    const code = new URL(back.headers.location as string).searchParams.get('code');
    const res = await request(s.app)
      .post('/token')
      .type('form')
      .set('Authorization', `Basic ${Buffer.from(`${started.client}:unused`).toString('base64')}`)
      .send({ grant_type: 'authorization_code', code, code_verifier: started.verifier });
    expect(res.status).toBe(200);
    expect(res.body.token_type).toBe('Bearer');
    expectNoSecretsIn(s, res.text);
  });
});

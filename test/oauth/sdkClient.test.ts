import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  Client,
  type OAuthClientInformationMixed,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
  type OAuthTokens,
  StreamableHTTPClientTransport,
  UnauthorizedError,
} from '@modelcontextprotocol/client';
import { expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';
import { createApp } from '../../src/http/app.js';
import { createLogger } from '../../src/util/logger.js';
import { TMDB_TOKEN } from '../fakeTmdb.js';
import { ACCOUNT_ID, fakeTmdbAuth } from './fakeTmdbAuth.js';

const CALLBACK = 'http://127.0.0.1:4000/callback';

/** An app's OAuth state, kept in memory. The "browser" only records where it was sent. */
function memoryAuth() {
  let client: OAuthClientInformationMixed | undefined;
  let tokens: OAuthTokens | undefined;
  let discovery: OAuthDiscoveryState | undefined;
  let verifier = '';
  const visited: URL[] = [];
  const provider: OAuthClientProvider = {
    redirectUrl: CALLBACK,
    clientMetadata: { client_name: 'SDK', redirect_uris: [CALLBACK] },
    state: () => 'xyz',
    clientInformation: () => client,
    saveClientInformation: (info) => void (client = info),
    tokens: () => tokens,
    saveTokens: (saved) => void (tokens = saved),
    saveCodeVerifier: (value) => void (verifier = value),
    codeVerifier: () => verifier,
    saveDiscoveryState: (state) => void (discovery = state),
    discoveryState: () => discovery,
    redirectToAuthorization: (url) => void visited.push(url),
  };
  /** Make the access token useless, so the next call has to refresh. */
  const spoilAccessToken = () => {
    if (tokens !== undefined) tokens = { ...tokens, access_token: 'expired' };
  };
  return { provider, visited, spoilAccessToken };
}

it("signs in the SDK's own client: discovery, registration, PKCE, iss and refresh", async () => {
  // PUBLIC_URL needs the port, so take one before building the app.
  const http = createServer();
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  const tmdb = fakeTmdbAuth();
  const app = createApp(
    loadConfig({
      PUBLIC_URL: origin,
      OAUTH_TOKEN_KEY: randomBytes(32).toString('base64'),
      TMDB_ACCESS_TOKEN: TMDB_TOKEN,
      ALLOWED_USERS: ACCOUNT_ID,
    }),
    { logger: createLogger({ level: 'silent' }), fetch: tmdb.fetch },
  );
  http.on('request', (req, res) => void app(req, res));

  const { provider, visited, spoilAccessToken } = memoryAuth();
  const url = new URL('/mcp', origin);
  const transport = () => new StreamableHTTPClientTransport(url, { authProvider: provider });
  const client = new Client(
    { name: 'test', version: '0' },
    { versionNegotiation: { mode: 'auto' } },
  );
  try {
    const first = transport();
    await expect(client.connect(first)).rejects.toBeInstanceOf(UnauthorizedError);

    // The user, in a browser: our page, TMDb's approval, then back to our callback.
    const page = await (await fetch(visited[0] ?? '')).text();
    const pressed = await fetch(`${origin}/login`, {
      method: 'POST',
      redirect: 'manual',
      body: new URLSearchParams({
        request: /name="request" value="([^"]+)"/.exec(page)?.[1] ?? '',
      }),
    });
    tmdb.approve();
    const back = tmdb.state.bodies.at(-1)?.body as { redirect_to: string };
    const done = await fetch(back.redirect_to, {
      redirect: 'manual',
      headers: { Cookie: pressed.headers.getSetCookie()[0]?.split(';')[0] ?? '' },
    });
    const callback = new URL(done.headers.get('location') ?? '');
    expect(callback.origin + callback.pathname).toBe(CALLBACK);
    expect(callback.searchParams.get('state')).toBe('xyz');

    await first.finishAuth(callback.searchParams);
    await client.connect(transport());
    expect(client.getProtocolEra()).toBe('modern');
    expect((await client.listTools()).tools).toHaveLength(13);

    spoilAccessToken();
    await client.listTools(undefined, { cacheMode: 'refresh' });
    expect(visited).toHaveLength(1); // refreshed, without sending the user to sign in again
  } finally {
    await client.close();
    http.closeAllConnections();
    http.close();
  }
});

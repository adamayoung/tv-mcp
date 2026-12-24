/**
 * Smoke test a running tv-mcp server against the real TMDb and EPG.
 *
 *   npm run smoke                                            # localhost, signs in in your browser
 *   MCP_URL=https://mcp.example.com/mcp npm run smoke        # a deployed server
 *   npm run smoke -- whats_on '{"at":"21:00","kind":"film"}' # call one tool
 *
 * MCP_URL defaults to http://127.0.0.1:3000/mcp. Without MCP_ACCESS_TOKEN it signs in the way an
 * MCP client does: registers a client, opens the sign-in page in your browser and catches the
 * redirect on a loopback port. With MCP_ACCESS_TOKEN (one of our OAuth access tokens) it uses
 * that as the bearer token instead. Tokens stay in memory; this script never prints them.
 *
 * Lists the tools (every one must be read-only), then makes one real call per tool and exits
 * non-zero if any call fails. A planned tool the server doesn't register yet is reported, not
 * failed, so the script works while tools are still landing.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  Client,
  UnauthorizedError,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import type {
  OAuthClientProvider,
  OAuthDiscoveryState,
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from '@modelcontextprotocol/client';

const out = (line = '') => process.stdout.write(`${line}\n`);
const fail = (message: string): never => {
  process.stderr.write(`smoke: ${message}\n`);
  process.exit(1);
};

const url = new URL(process.env.MCP_URL ?? 'http://127.0.0.1:3000/mcp');
const accessToken = process.env.MCP_ACCESS_TOKEN ?? '';
const SIGN_IN_TIMEOUT_MS = 5 * 60_000;

/**
 * One real call per tool, in README order. Ids are long-lived TMDb titles: Dune (2021),
 * Severance and Tom Hanks. Keep this in step with the registered tools: a registered tool with
 * no case here fails the run.
 */
const CASES: readonly (readonly [string, Record<string, unknown>])[] = [
  ['search', { query: 'Severance' }],
  ['title_details', { id: 438631, type: 'movie' }],
  ['where_to_watch', { id: 95396, type: 'tv' }],
  ['browse_provider', { providers: ['Netflix'], type: 'movie', sort_by: 'rating' }],
  ['trending', { type: 'all', window: 'week' }],
  ['recommendations', { id: 438631, type: 'movie' }],
  ['list_providers', { type: 'movie' }],
  ['list_genres', { type: 'tv' }],
  ['person', { id: 31 }],
  ['whats_on', { at: '21:00', kind: 'film' }],
  ['channel_schedule', { channel: 'BBC One' }],
  ['find_on_tv', { query: 'The Simpsons' }],
  ['list_channels', { query: 'BBC' }],
];

type CallResult = Awaited<ReturnType<Client['callTool']>>;

const textOf = (result: CallResult) =>
  (result.content as { type: string; text?: string }[])
    .map((part) => part.text ?? `[${part.type}]`)
    .join('\n');

const clip = (text: string, max = 1500) =>
  text.length > max ? `${text.slice(0, max)}\n… (${text.length - max} more chars)` : text;

let failures = 0;

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const started = Date.now();
  let ok = false;
  let text: string;
  try {
    const result = await client.callTool({ name, arguments: args });
    ok = result.isError !== true;
    text = textOf(result);
  } catch (error) {
    text = error instanceof Error ? error.message : String(error);
  }
  if (!ok) failures += 1;
  out(
    `\n## ${name} ${JSON.stringify(args)} -> ${ok ? 'ok' : 'ERROR'} (${Date.now() - started} ms)`,
  );
  out(clip(text));
}

/** Waits for the sign-in redirect on 127.0.0.1 and hands back its parameters (`code`, `iss`). */
async function loopbackListener() {
  const expectedState = randomBytes(16).toString('base64url');
  let resolveCallback: (params: URLSearchParams) => void = () => undefined;
  let rejectCallback: (error: Error) => void = () => undefined;
  const callback = new Promise<URLSearchParams>((resolve, reject) => {
    resolveCallback = resolve;
    rejectCallback = reject;
  });
  const server = createServer((req, res) => {
    const params = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams;
    const ok = params.has('code') && params.get('state') === expectedState;
    res.writeHead(ok ? 200 : 400, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(ok ? 'Signed in. You can close this tab.' : 'Sign-in failed. Check the terminal.');
    if (ok) resolveCallback(params);
    else rejectCallback(new Error(`sign-in failed: ${params.get('error') ?? 'bad redirect'}`));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const timer = setTimeout(
    () => rejectCallback(new Error('timed out waiting for sign-in')),
    SIGN_IN_TIMEOUT_MS,
  );
  return {
    redirectUrl: `http://127.0.0.1:${port}/callback`,
    state: expectedState,
    callback,
    close: () => {
      clearTimeout(timer);
      server.close();
    },
  };
}

function openInBrowser(target: URL) {
  const command =
    process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
  try {
    spawn(command, [target.href], { stdio: 'ignore', detached: true })
      .on('error', () => undefined)
      .unref();
  } catch {
    // Printed below too, for machines with no browser.
  }
}

/** An in-memory OAuth client, as an MCP app would be. Nothing is written to disk. */
class SmokeAuth implements OAuthClientProvider {
  #client: OAuthClientInformationMixed | undefined;
  #tokens: OAuthTokens | undefined;
  #verifier = '';
  #discovery: OAuthDiscoveryState | undefined;

  constructor(
    readonly redirectUrl: string,
    readonly stateValue: string,
  ) {}

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: 'tv-mcp smoke test',
      redirect_uris: [this.redirectUrl],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    };
  }
  state() {
    return this.stateValue;
  }
  clientInformation() {
    return this.#client;
  }
  saveClientInformation(info: OAuthClientInformationMixed) {
    this.#client = info;
  }
  tokens() {
    return this.#tokens;
  }
  saveTokens(tokens: OAuthTokens) {
    this.#tokens = tokens;
  }
  redirectToAuthorization(authorizationUrl: URL) {
    out(
      `Sign in to continue. Opening your browser; if it doesn't open, visit:\n  ${authorizationUrl.href}`,
    );
    openInBrowser(authorizationUrl);
  }
  saveCodeVerifier(verifier: string) {
    this.#verifier = verifier;
  }
  codeVerifier() {
    return this.#verifier;
  }
  saveDiscoveryState(state: OAuthDiscoveryState) {
    this.#discovery = state;
  }
  discoveryState() {
    return this.#discovery;
  }
}

async function connect(): Promise<Client> {
  // As a current client does: use the newest protocol revision the server speaks.
  const client = new Client(
    { name: 'tv-mcp-smoke', version: '0.0.0' },
    { versionNegotiation: { mode: 'auto' } },
  );
  if (accessToken !== '') {
    await client.connect(
      new StreamableHTTPClientTransport(url, {
        requestInit: { headers: { Authorization: `Bearer ${accessToken}` } },
      }),
    );
    return client;
  }

  const listener = await loopbackListener();
  const auth = new SmokeAuth(listener.redirectUrl, listener.state);
  try {
    const first = new StreamableHTTPClientTransport(url, { authProvider: auth });
    try {
      await client.connect(first);
      return client; // already authorised (shouldn't happen with a fresh client)
    } catch (error) {
      if (!(error instanceof UnauthorizedError)) throw error;
    }
    await first.finishAuth(await listener.callback);
    await client.connect(new StreamableHTTPClientTransport(url, { authProvider: auth }));
    out('Signed in.');
    return client;
  } finally {
    listener.close();
  }
}

async function main() {
  const client = await connect();
  try {
    const [tool, rawArgs] = process.argv.slice(2);
    if (tool !== undefined) {
      let args: Record<string, unknown> = {};
      try {
        args = rawArgs === undefined ? {} : (JSON.parse(rawArgs) as Record<string, unknown>);
      } catch {
        fail(`arguments must be a JSON object, got: ${rawArgs}`);
      }
      await call(client, tool, args);
    } else {
      const { tools } = await client.listTools();
      const registered = new Set(tools.map((t) => t.name));
      const planned = new Set(CASES.map(([name]) => name));
      out(
        `\nserver at ${url.origin} (${client.getNegotiatedProtocolVersion()}) exposes ${tools.length} tools:`,
      );
      for (const t of tools) {
        const readOnly = t.annotations?.readOnlyHint === true;
        if (!readOnly) failures += 1;
        const note = planned.has(t.name) ? '' : ', NO SMOKE CASE: add one to scripts/smoke.ts';
        if (!planned.has(t.name)) failures += 1;
        out(`  ${t.name} (${readOnly ? 'read-only' : 'NOT READ-ONLY'}${note})`);
      }
      const missing = CASES.filter(([name]) => !registered.has(name)).map(([name]) => name);
      if (missing.length > 0) out(`not registered yet (skipped): ${missing.join(', ')}`);

      for (const [name, args] of CASES) {
        if (registered.has(name)) await call(client, name, args);
      }
    }
  } finally {
    await client.close();
  }

  out(failures === 0 ? '\nsmoke: all checks passed' : `\nsmoke: ${failures} check(s) failed`);
  if (failures > 0) process.exitCode = 1;
}

main().catch((error: unknown) => {
  fail(error instanceof Error ? error.message : String(error));
});

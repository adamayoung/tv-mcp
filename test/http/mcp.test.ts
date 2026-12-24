import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';
import { createApp } from '../../src/http/app.js';
import { TokenSealer } from '../../src/oauth/sealer.js';
import { createLogger } from '../../src/util/logger.js';
import { fakeTmdb, TMDB_TOKEN } from '../fakeTmdb.js';
import { ACCOUNT_ID, audits, expectNoSecrets } from '../tools/harness.js';

/**
 * What an MCP client sees on the wire at POST /mcp: status, headers and JSON-RPC envelopes. The
 * tools themselves are tested in memory (test/tools).
 */
const BASE = 'https://mcp.example.com';
const NOW = Date.parse('2026-12-09T12:00:00Z');
const PROTOCOL_VERSION = '2025-06-18';

function setup(env: NodeJS.ProcessEnv = {}) {
  const lines: string[] = [];
  const tmdb = fakeTmdb();
  const config = loadConfig({
    PUBLIC_URL: BASE,
    OAUTH_TOKEN_KEY: randomBytes(32).toString('base64'),
    TMDB_ACCESS_TOKEN: TMDB_TOKEN,
    ALLOWED_USERS: ACCOUNT_ID,
    ...env,
  });
  const app = createApp(config, {
    logger: createLogger({ level: 'debug', sink: (line) => lines.push(line) }),
    fetch: tmdb.fetch,
    now: () => NOW,
  });
  // The shape access tokens have had since launch: tokens already issued must keep working.
  const token = new TokenSealer(config.oauth.tokenKey).seal('access', {
    cid: 'client-1',
    n: 'Claude',
    exp: NOW / 1000 + 3600,
    sub: ACCOUNT_ID,
  });
  const post = () =>
    request(app)
      .post('/mcp')
      .set('Accept', 'application/json, text/event-stream')
      .set('Authorization', `Bearer ${token}`);
  const rpc = (method: string, params: Record<string, unknown> = {}) =>
    post()
      .set('MCP-Protocol-Version', PROTOCOL_VERSION)
      .send({ jsonrpc: '2.0', id: 7, method, params });
  return { app, lines, tmdb, token, post, rpc };
}

describe('POST /mcp', () => {
  it('answers initialize as plain JSON, with no session', async () => {
    const s = setup();
    const res = await s.rpc('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'test', version: '0' },
    });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/^application\/json/);
    expect(res.headers['mcp-session-id']).toBeUndefined();
    expect(res.body).toMatchObject({
      jsonrpc: '2.0',
      id: 7,
      result: {
        protocolVersion: PROTOCOL_VERSION,
        serverInfo: { name: 'tv-mcp' },
        capabilities: { tools: { listChanged: false } },
      },
    });
    expect(res.body.result.instructions).toContain('where to watch');
  });

  it('accepts the initialized notification', async () => {
    const res = await setup().post().send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(res.status).toBe(202);
  });

  it('lists every tool as plain JSON, with an object input schema and field descriptions', async () => {
    const res = await setup().rpc('tools/list');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/^application\/json/);
    const tools = res.body.result.tools as {
      name: string;
      annotations: { readOnlyHint: boolean };
      inputSchema: { type: string; properties: Record<string, { description?: string }> };
    }[];
    expect(tools).toHaveLength(13);
    for (const tool of tools) {
      expect(tool.annotations.readOnlyHint, tool.name).toBe(true);
      expect(tool.inputSchema.type, tool.name).toBe('object');
      for (const [field, schema] of Object.entries(tool.inputSchema.properties)) {
        expect(schema.description, `${tool.name}.${field}`).toBeTruthy();
      }
    }
  });

  it('calls a tool, audits it with the client name and logs no secrets', async () => {
    const s = setup();
    s.tmdb.state.fixtures.set('GET /3/genre/tv/list', {
      genres: [{ id: 18, name: 'Drama' }],
    });
    const res = await s.rpc('tools/call', { name: 'list_genres', arguments: { type: 'tv' } });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/^application\/json/);
    expect(res.body.result.isError).toBeUndefined();
    expect(JSON.stringify(res.body.result.structuredContent)).toContain('Drama');
    expect(audits(s.lines)).toEqual([
      expect.objectContaining({
        tool: 'list_genres',
        outcome: 'ok',
        client: { auth: 'oauth', id: 'client-1', name: 'Claude' },
      }),
    ]);
    expectNoSecrets([...s.lines, res.text], [s.token]);
  });

  it('answers invalid arguments with a tool error the model can read', async () => {
    const res = await setup().rpc('tools/call', { name: 'list_genres', arguments: { type: 'x' } });
    expect(res.status).toBe(200);
    expect(res.body.result.isError).toBe(true);
  });

  it('answers an unknown tool with a protocol error', async () => {
    const res = await setup().rpc('tools/call', { name: 'nope', arguments: {} });
    expect(res.status).toBe(200);
    expect(res.body.error.code).toBe(-32602);
  });

  it('refuses other methods, content types and unparseable bodies', async () => {
    const s = setup();
    for (const method of ['get', 'delete'] as const) {
      const res = await request(s.app)[method]('/mcp').set('Authorization', `Bearer ${s.token}`);
      expect(res.status, method).toBe(405);
      expect(res.headers.allow, method).toBe('POST');
      expect(res.body.error.code, method).toBe(-32000);
    }
    const text = await s.post().set('Content-Type', 'text/plain').send('{}');
    expect(text.status).toBe(415);
    const broken = await s.post().set('Content-Type', 'application/json').send('{"jsonrpc":');
    expect(broken.status).toBe(400);
    expect(broken.body.error.code).toBe(-32700);
  });

  it('checks the Host header only when ALLOWED_HOSTS is set', async () => {
    const s = setup({ ALLOWED_HOSTS: 'mcp.example.com' });
    const refused = await s.rpc('tools/list').set('Host', 'evil.example');
    expect(refused.status).toBe(403);
    const allowed = await s.rpc('tools/list').set('Host', 'mcp.example.com');
    expect(allowed.status).toBe(200);
  });

  it('needs a valid token', async () => {
    const s = setup();
    const res = await request(s.app)
      .post('/mcp')
      .set('Authorization', 'Bearer nope')
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toContain('invalid_token');
  });
});

describe('POST /mcp on protocol revision 2026-07-28', () => {
  const MODERN = '2026-07-28';
  const envelope = {
    'io.modelcontextprotocol/protocolVersion': MODERN,
    'io.modelcontextprotocol/clientInfo': { name: 'test', version: '0' },
    'io.modelcontextprotocol/clientCapabilities': {},
  };
  const modern = (s: ReturnType<typeof setup>, method: string, params = {}, version = MODERN) =>
    s
      .post()
      .set('MCP-Protocol-Version', version)
      .set('Mcp-Method', method)
      .send({
        jsonrpc: '2.0',
        id: 7,
        method,
        params: {
          ...params,
          _meta: { ...envelope, 'io.modelcontextprotocol/protocolVersion': version },
        },
      });

  /** The SDK's own client over a real socket, left to find out which revision we speak. */
  async function withClient(
    s: ReturnType<typeof setup>,
    mode: 'auto' | 'legacy',
    use: (client: Client) => Promise<void>,
  ) {
    const http = s.app.listen(0, '127.0.0.1');
    await new Promise((resolve) => http.once('listening', resolve));
    const { port } = http.address() as AddressInfo;
    const client = new Client({ name: 'test', version: '0' }, { versionNegotiation: { mode } });
    try {
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
          requestInit: { headers: { Authorization: `Bearer ${s.token}` } },
        }),
      );
      await use(client);
    } finally {
      await client.close();
      http.closeAllConnections();
      http.close();
    }
  }

  it.each([
    ['auto', 'modern'],
    ['legacy', 'legacy'],
  ] as const)('serves the same tools to a %s client (%s era)', async (mode, era) => {
    const s = setup();
    s.tmdb.state.fixtures.set('GET /3/genre/tv/list', { genres: [{ id: 18, name: 'Drama' }] });
    await withClient(s, mode, async (client) => {
      expect(client.getProtocolEra()).toBe(era);
      expect(client.getInstructions()).toContain('where to watch');
      expect((await client.listTools()).tools).toHaveLength(13);
      const result = await client.callTool({ name: 'list_genres', arguments: { type: 'tv' } });
      expect(JSON.stringify(result.structuredContent)).toContain('Drama');
    });
    expect(audits(s.lines)).toEqual([
      expect.objectContaining({
        tool: 'list_genres',
        outcome: 'ok',
        client: { auth: 'oauth', id: 'client-1', name: 'Claude' },
      }),
    ]);
    expectNoSecrets(s.lines, [s.token]);
  });

  it('answers as plain JSON', async () => {
    const res = await modern(setup(), 'tools/list');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/^application\/json/);
    expect(res.body.result.tools).toHaveLength(13);
  });

  it('ends a subscription straight away, because the tools never change', async () => {
    const res = await modern(setup(), 'subscriptions/listen', {
      notifications: { toolsListChanged: true },
    });
    expect(res.status).toBe(200);
    expect(res.text).toContain('"id":7');
  });

  it('refuses a revision it does not know, naming the one it does', async () => {
    const s = setup();
    const res = await modern(s, 'tools/list', {}, '2099-01-01');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe(-32022);
    expect(res.body.error.data.supported).toContain(MODERN);
    expect(s.lines.join('\n')).toContain('mcp request refused');
  });

  it('counts calls against the same per-account limit', async () => {
    const s = setup({ READ_CALLS_PER_MINUTE: '1' });
    s.tmdb.state.fixtures.set('GET /3/genre/tv/list', { genres: [] });
    const call = { name: 'list_genres', arguments: { type: 'tv' } };
    await s.rpc('tools/call', call);
    await withClient(s, 'auto', async (client) => {
      expect((await client.callTool(call)).isError).toBe(true);
    });
    expect(audits(s.lines).at(-1)).toMatchObject({ errorClass: 'rate_limited' });
  });
});

import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { TvSession } from '../../src/auth/session.js';
import { TtlCache } from '../../src/cache.js';
import { type EpgSource, unavailableEpg } from '../../src/epg/types.js';
import type { ToolContext } from '../../src/mcp/context.js';
import { createMcpServer } from '../../src/mcp/server.js';
import { TmdbApi } from '../../src/tmdb/api.js';
import { DEFAULT_IMAGE_SIZES } from '../../src/tools/images.js';
import { defaultToolModules, type ToolModule } from '../../src/tools/index.js';
import { createLogger } from '../../src/util/logger.js';
import { fakeTmdb, TMDB_TOKEN } from '../fakeTmdb.js';

export const ACCOUNT_ID = '1a2b3c4d5e6f7a8b9c0d1e2f';
/** Wednesday 2026-12-09 12:00 UTC (= London). */
export const NOW = Date.parse('2026-12-09T12:00:00Z');

/**
 * An MCP client connected in memory to a server with every tool (or `modules`), over the fake
 * TMDb and the given EPG source. Set `tmdb.state.fixtures` for the endpoints a tool calls. One
 * cache and clock are shared across `call`s, as in the real server.
 *
 * TMDb's image sizes (/configuration) start out cached, so tests of other tools see only their
 * own requests; set `coldImageSizes` to test fetching them.
 */
export async function connect(
  options: {
    modules?: readonly ToolModule[];
    now?: number;
    epg?: EpgSource;
    coldImageSizes?: boolean;
  } = {},
) {
  const tmdb = fakeTmdb();
  const clock = { now: options.now ?? NOW };
  const lines: string[] = [];
  const logger = createLogger({ level: 'debug', sink: (line) => lines.push(line) });
  const cache = new TtlCache({ now: () => clock.now });
  if (options.coldImageSizes !== true) {
    await cache.get('lookup', 'configuration', () => Promise.resolve(DEFAULT_IMAGE_SIZES));
  }
  const context: ToolContext = {
    session: new TvSession(ACCOUNT_ID),
    tmdb: new TmdbApi({
      fetch: tmdb.fetch,
      readToken: TMDB_TOKEN,
      logger,
      sleep: () => Promise.resolve(),
    }),
    cache,
    epg: options.epg ?? unavailableEpg,
    defaults: { region: 'GB', language: 'en-GB', tvRegion: 'East Midlands HD' },
    now: () => clock.now,
    logger,
    client: { auth: 'oauth', id: 'test-client', name: 'Test' },
  };
  const server = createMcpServer(context, options.modules ?? defaultToolModules);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  const call = (name: string, args: Record<string, unknown> = {}) =>
    client.callTool({ name, arguments: args });

  return { client, call, tmdb, clock, lines, cache, context };
}

export const audits = (lines: string[]) =>
  lines
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((line) => line.msg === 'audit');

/** Things no log line or result may ever contain. */
export const SECRETS = [TMDB_TOKEN, ACCOUNT_ID];

export function expectNoSecrets(texts: string[], extra: string[] = []): void {
  const all = texts.join('\n');
  for (const secret of [...SECRETS, ...extra]) {
    if (all.includes(secret)) throw new Error(`output contains ${secret}`);
  }
}

/** The text of a tool result, for asserting on error messages. */
export function textOf(result: Awaited<ReturnType<Client['callTool']>>): string {
  return (result.content as { type: string; text?: string }[]).map((c) => c.text ?? '').join('\n');
}

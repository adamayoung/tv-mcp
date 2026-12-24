import { randomUUID } from 'node:crypto';
import {
  NodeStreamableHTTPServerTransport,
  toNodeHandler,
  toWebRequest,
} from '@modelcontextprotocol/node';
import { createMcpHandler, isLegacyRequest, type McpServer } from '@modelcontextprotocol/server';
import { hostHeaderValidation } from '@modelcontextprotocol/express';
import express, {
  type ErrorRequestHandler,
  type Express,
  type Request,
  type Response,
} from 'express';
import { allowList } from '../auth/allowList.js';
import { ToolCallLimiter } from '../auth/callLimiter.js';
import { type AuthLocals, mcpAuth, sendJsonRpcError } from '../auth/middleware.js';
import { FailedAuthLimiter } from '../auth/rateLimiter.js';
import type { Config } from '../config.js';
import type { ToolContext } from '../mcp/context.js';
import { createMcpServer } from '../mcp/server.js';
import { createOAuthServer } from '../oauth/router.js';
import { TmdbV4Auth } from '../oauth/tmdbAuth.js';
import { TtlCache } from '../cache.js';
import { EpgStore } from '../epg/store.js';
import type { EpgSource } from '../epg/types.js';
import { TmdbApi } from '../tmdb/api.js';
import { defaultToolModules, type ToolModule } from '../tools/index.js';
import type { Logger } from '../util/logger.js';
import { SERVER_VERSION } from '../version.js';

export interface AppDependencies {
  logger: Logger;
  toolModules?: readonly ToolModule[];
  /** `fetch` for every TMDb and EPG call. Defaults to the global one. */
  fetch?: typeof fetch;
  limiter?: FailedAuthLimiter;
  /** Clock for OAuth token expiry and quota, injectable for tests. */
  now?: () => number;
  /** Per-account tool call limits. Defaults to one built from the config. */
  callLimiter?: ToolCallLimiter;
  cache?: TtlCache;
  /** The EPG source. Defaults to an EpgStore syncing the Popcorn EPG through `fetch`. */
  epg?: EpgSource;
  /**
   * Load the default EpgStore's guide at startup and keep it current in the background, instead
   * of on the first live-TV call. The running server sets it; tests leave it off.
   */
  keepGuideFresh?: boolean;
}

export function createApp(config: Config, deps: AppDependencies): Express {
  const { logger } = deps;
  const toolModules = deps.toolModules ?? defaultToolModules;
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  const cache = deps.cache ?? new TtlCache({ now: deps.now });
  const now = deps.now ?? Date.now;
  // One process-wide store: the guide is public data shared by every caller.
  let epg = deps.epg;
  if (epg === undefined) {
    const store = new EpgStore({
      fetch: fetchImpl,
      logger: logger.child({ component: 'epg' }),
      defaultTvRegion: config.defaults.tvRegion,
      now,
    });
    if (deps.keepGuideFresh === true) store.keepFresh();
    epg = store;
  }
  const isAllowed = allowList(config.allowedUsers);
  const limiter =
    deps.limiter ??
    new FailedAuthLimiter({ limit: config.authFailureLimit, windowMs: config.authFailureWindowMs });

  const callLimiter =
    deps.callLimiter ??
    new ToolCallLimiter({
      windows: [
        { limit: config.callLimits.perMinute, windowMs: 60_000 },
        { limit: config.callLimits.perHour, windowMs: 3_600_000 },
      ],
    });

  const app = express();
  app.disable('x-powered-by');
  // Who may set X-Forwarded-For: a proxy on this machine by default, or N hops (TRUST_PROXY=1
  // behind Azure App Service's front end).
  app.set('trust proxy', config.trustProxy);

  // Request log: method, path, status, timing, IP. Never headers, bodies or query strings.
  app.use((req, res, next) => {
    const started = process.hrtime.bigint();
    res.on('finish', () => {
      logger.info('request', {
        method: req.method,
        // originalUrl: req.path is rewritten by routers. Drop the query string.
        path: req.originalUrl.split('?')[0],
        status: res.statusCode,
        ms: Number((process.hrtime.bigint() - started) / 1_000_000n),
        ip: req.ip,
      });
    });
    next();
  });

  app.get('/healthz', (_req, res) => {
    // GIT_SHA is baked into the image, so a deploy can tell the new container is the live one.
    const revision = process.env.GIT_SHA;
    res.json({
      status: 'ok',
      version: SERVER_VERSION,
      ...(revision === undefined || revision === '' ? {} : { revision }),
    });
  });

  const oauth = createOAuthServer({
    config: config.oauth,
    isAllowed,
    tmdbAuth: new TmdbV4Auth({ fetch: fetchImpl, readToken: config.tmdbAccessToken, logger }),
    limiter,
    logger,
    now: deps.now,
  });
  app.use(oauth.router);

  const mcp = express.Router();
  if (config.allowedHosts.length > 0) {
    mcp.use(hostHeaderValidation([...config.allowedHosts]));
  }
  mcp.post(
    '/',
    mcpAuth({
      isAllowed,
      logger,
      bearer: {
        sessionFor: (token) => oauth.provider.sessionForAccessToken(token),
        clientFor: (token) => oauth.provider.clientForAccessToken(token),
        resourceMetadataUrl: oauth.resourceMetadataUrl,
      },
    }),
    express.json({ limit: '1mb' }),
    async (req: Request, res: Response<unknown, AuthLocals>) => {
      const requestLogger = logger.child({ requestId: randomUUID() });
      const { session, client } = res.locals;
      const context: ToolContext = {
        session,
        tmdb: new TmdbApi({
          fetch: fetchImpl,
          readToken: config.tmdbAccessToken,
          logger: requestLogger,
        }),
        cache,
        epg,
        defaults: config.defaults,
        now,
        logger: requestLogger,
        client,
      };

      // Stateless: a fresh server per request, so tokens never outlive it.
      const createServer = () => createMcpServer(context, toolModules, { limiter: callLimiter });
      try {
        if (await isInitializeEra(req)) await serveInitializeEra(createServer(), req, res);
        else await servePerRequestEra(createServer, requestLogger, req, res);
      } catch (error) {
        requestLogger.error('mcp request failed', { error });
        if (!res.headersSent) sendJsonRpcError(res, 500, -32603, 'Internal server error');
      }
    },
  );
  mcp.all('/', (_req, res) => {
    // Stateless server: no standalone SSE stream (GET) and no sessions to end (DELETE).
    res.setHeader('Allow', 'POST');
    sendJsonRpcError(res, 405, -32000, 'Method not allowed');
  });
  app.use('/mcp', mcp);

  app.use((_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  const onError: ErrorRequestHandler = (error: unknown, _req, res, _next) => {
    const status = httpStatusOf(error);
    if (status === 400 || status === 413) {
      sendJsonRpcError(res, status, -32700, status === 413 ? 'Request too large' : 'Parse error');
      return;
    }
    logger.error('unhandled error', { error });
    if (!res.headersSent) sendJsonRpcError(res, 500, -32603, 'Internal server error');
  };
  app.use(onError);

  return app;
}

/**
 * True for clients on protocol revisions up to 2025-11-25, which open with `initialize`. Later
 * ones describe themselves in every request. No parsed body means it wasn't JSON (or was empty):
 * the older transport answers those.
 */
async function isInitializeEra(req: Request): Promise<boolean> {
  const body: unknown = req.body;
  return body === undefined || (await isLegacyRequest(await toWebRequest(req, body), body));
}

/** Our own transport rather than the SDK handler's fallback, which would answer as SSE, not JSON. */
async function serveInitializeEra(server: McpServer, req: Request, res: Response): Promise<void> {
  const transport = new NodeStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  res.on('close', () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
}

/** Protocol revision 2026-07-28. The SDK handler closes the server when the exchange ends. */
async function servePerRequestEra(
  createServer: () => McpServer,
  logger: Logger,
  req: Request,
  res: Response,
): Promise<void> {
  const onerror = (error: Error) => logger.warn('mcp request refused', { error });
  const handler = createMcpHandler(createServer, { legacy: 'reject', onerror });
  await toNodeHandler(handler, { onerror })(req, res, req.body);
}

function httpStatusOf(error: unknown): number | undefined {
  if (typeof error === 'object' && error !== null && 'status' in error) {
    if (typeof error.status === 'number') return error.status;
  }
  return undefined;
}

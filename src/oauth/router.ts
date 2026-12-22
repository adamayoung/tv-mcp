import { metadataHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/metadata.js';
import {
  createOAuthMetadata,
  mcpAuthRouter,
} from '@modelcontextprotocol/sdk/server/auth/router.js';
import express, { type Request, type RequestHandler, type Response, Router } from 'express';
import { rateLimit as expressRateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { auditAuth } from '../audit/audit.js';
import { clientKey } from '../auth/middleware.js';
import type { FailedAuthLimiter } from '../auth/rateLimiter.js';
import type { OAuthConfig } from '../config.js';
import type { Logger } from '../util/logger.js';
import { sendMessagePage, sendSignInFailedPage } from './loginPage.js';
import { TvOAuthProvider, SIGNIN_TTL_SECONDS } from './provider.js';
import { TokenSealer } from './sealer.js';
import { TMDB_APPROVE_URL, TmdbAuthError, type TmdbV4Auth } from './tmdbAuth.js';

const RESOURCE_NAME = 'TV MCP: movies, TV and streaming';

export interface OAuthServer {
  /** Mount at the app root: metadata, /register, /authorize, /login and /token. */
  router: Router;
  provider: TvOAuthProvider;
  /** URL of the RFC 9728 protected resource metadata, for `WWW-Authenticate` on /mcp. */
  resourceMetadataUrl: string;
}

export interface OAuthServerOptions {
  config: OAuthConfig;
  isAllowed: (accountId: string) => boolean;
  /** TMDb's v4 user approval. */
  tmdbAuth: TmdbV4Auth;
  limiter: FailedAuthLimiter;
  logger: Logger;
  now?: () => number;
}

const SignInForm = z.object({ request: z.string().min(1).max(4096) });

/** Name of the cookie holding one pending sign-in's TMDb request token. */
const PENDING_COOKIE = 'tv_signin_';
const CALLBACK_PATH = '/login/callback';

/**
 * The server's own OAuth 2.1 authorization server. Sign-in is TMDb v4 user approval: the user
 * approves this server on themoviedb.org and the TMDb account that approved must be in
 * ALLOWED_USERS. The MCP SDK's router supplies the standard endpoints and metadata.
 */
export function createOAuthServer(options: OAuthServerOptions): OAuthServer {
  const { config, isAllowed, tmdbAuth, limiter, logger } = options;
  const issuer = new URL(config.publicUrl.origin);
  const resource = new URL('/mcp', issuer);

  const provider = new TvOAuthProvider({
    sealer: new TokenSealer(config.tokenKey),
    resource,
    redirectUris: config.redirectUris,
    isAllowed,
    logger,
    accessTokenTtlSeconds: config.accessTokenTtlSeconds,
    refreshTokenTtlSeconds: config.refreshTokenTtlSeconds,
    now: options.now,
  });

  // express-rate-limit, keyed the same way as our own limiter (App Service appends ports to IPs).
  const rateLimit = (limit: number) => ({
    limit,
    windowMs: 15 * 60 * 1000,
    keyGenerator: (req: Request) => clientKey(req),
    validate: false,
  });

  const metadata = createOAuthMetadata({ provider, issuerUrl: issuer });

  const router = Router();
  // RFC 9207: we send `iss` on every authorization response (see withIssuer), and say so. ChatGPT
  // only uses its stable callback URL for servers that do. Served ahead of the SDK's copy.
  router.use(
    '/.well-known/oauth-authorization-server',
    metadataHandler({ ...metadata, authorization_response_iss_parameter_supported: true }),
  );
  router.use('/authorize', withIssuer(issuer.href));
  router.use('/token', basicClientAuth);
  const loginDeps: LoginDeps = {
    provider,
    isAllowed,
    tmdbAuth,
    limiter,
    logger,
    issuer,
    secureCookie: issuer.protocol === 'https:',
  };
  const form = express.urlencoded({ extended: false, limit: '16kb' });
  // Each press asks TMDb for a request token with the server's own read token, and a sealed form
  // can be sent again until it expires, so cap it.
  const loginLimit = expressRateLimit({
    ...rateLimit(30),
    handler: (req, res) => tooManyAttempts(loginDeps, clientKey(req), res),
  });
  router.post('/login', loginLimit, form, startHandler(loginDeps));
  router.get(`${CALLBACK_PATH}/:state`, callbackHandler(loginDeps));
  router.use(
    mcpAuthRouter({
      provider,
      issuerUrl: issuer,
      resourceServerUrl: resource,
      resourceName: RESOURCE_NAME,
      authorizationOptions: { rateLimit: rateLimit(100) },
      tokenOptions: { rateLimit: rateLimit(100) },
      clientRegistrationOptions: { rateLimit: rateLimit(30), clientIdGeneration: false },
    }),
  );
  // Clients that ignore the WWW-Authenticate pointer probe the root path too.
  router.use(
    '/.well-known/oauth-protected-resource',
    metadataHandler({
      resource: resource.href,
      authorization_servers: [metadata.issuer],
      resource_name: RESOURCE_NAME,
    }),
  );

  return {
    router,
    provider,
    resourceMetadataUrl: new URL('/.well-known/oauth-protected-resource/mcp', issuer).href,
  };
}

/**
 * The SDK's /authorize sends error redirects without `iss`. RFC 9207 wants it on every response,
 * so add it to any redirect that lacks it.
 */
function withIssuer(issuer: string): RequestHandler {
  return (_req, res, next) => {
    const redirect = res.redirect.bind(res) as (status: number, url: string) => void;
    res.redirect = ((status: number, url: string) => {
      if (URL.canParse(url)) {
        const target = new URL(url);
        if (!target.searchParams.has('iss')) target.searchParams.set('iss', issuer);
        url = target.href;
      }
      redirect(status, url);
    }) as Response['redirect'];
    next();
  };
}

/**
 * Accept `client_secret_basic`-style client authentication at /token. Our clients are public, so
 * there is no secret to check, but some clients put the client_id in a Basic header rather than
 * the form body, where the SDK looks for it. Copy it across.
 */
const basicClientAuth: RequestHandler = (req, res, next) => {
  express.urlencoded({ extended: false, limit: '64kb' })(req, res, (error?: unknown) => {
    if (error !== undefined) {
      next(error);
      return;
    }
    const match = /^Basic[ \t]+([A-Za-z0-9+/]+={0,2})[ \t]*$/i.exec(
      req.headers.authorization ?? '',
    );
    const body: unknown = req.body;
    if (match?.[1] !== undefined && typeof body === 'object' && body !== null) {
      const decoded = Buffer.from(match[1], 'base64').toString('utf8');
      let clientId = '';
      try {
        clientId = decodeURIComponent(decoded.slice(0, Math.max(decoded.indexOf(':'), 0)));
      } catch {
        // Malformed escapes: leave the body alone and let the SDK reject the request.
      }
      const form = body as Record<string, unknown>;
      if (clientId !== '' && form.client_id === undefined) form.client_id = clientId;
    }
    next();
  });
};

interface LoginDeps {
  provider: TvOAuthProvider;
  isAllowed: (accountId: string) => boolean;
  tmdbAuth: TmdbV4Auth;
  limiter: FailedAuthLimiter;
  logger: Logger;
  issuer: URL;
  secureCookie: boolean;
}

const tmdbUnavailable = (res: Response) =>
  sendMessagePage(
    res,
    502,
    "TMDb isn't answering",
    "We couldn't reach TMDb to sign you in. Wait a minute, then go back to the app you were " +
      'connecting and start again.',
  );

/** Refuse while this IP is over its failed sign-in limit. True if the request was answered. */
function rateLimited(deps: LoginDeps, key: string, res: Response): boolean {
  const retryAfterMs = deps.limiter.retryAfterMs(key);
  if (retryAfterMs <= 0) return false;
  res.setHeader('Retry-After', String(Math.ceil(retryAfterMs / 1000)));
  tooManyAttempts(deps, key, res);
  return true;
}

/** The 429 page. The caller sets Retry-After. */
function tooManyAttempts(deps: LoginDeps, key: string, res: Response): void {
  auditAuth(deps.logger, 'login_rate_limited', { ip: key });
  sendMessagePage(res, 429, 'Too many attempts', 'Wait a few minutes, then try again.');
}

function cookieOptions(deps: LoginDeps) {
  return {
    path: CALLBACK_PATH,
    httpOnly: true,
    secure: deps.secureCookie,
    // Lax: sent on the top-level GET back from themoviedb.org, never on cross-site POSTs.
    sameSite: 'lax' as const,
  };
}

/**
 * POST /login ("Continue to TMDb"): get a TMDb request token that comes back to our callback, keep
 * it in a cookie for this browser, and send the user to TMDb to approve it.
 */
function startHandler(deps: LoginDeps): RequestHandler {
  const { provider, tmdbAuth, logger } = deps;

  return async (req: Request, res: Response) => {
    const key = clientKey(req);
    if (rateLimited(deps, key, res)) return;

    const form = SignInForm.safeParse(req.body);
    const request = form.success ? provider.openRequest(form.data.request) : undefined;
    if (request === undefined) {
      sendSignInFailedPage(res);
      return;
    }

    // The state rides in the path, not the query, in case TMDb adds parameters of its own.
    const { state, nonce } = provider.sealSignIn(request);
    const callback = new URL(`${CALLBACK_PATH}/${state}`, deps.issuer);
    let requestToken: string;
    try {
      requestToken = await tmdbAuth.requestToken(callback.href);
    } catch (error) {
      if (!(error instanceof TmdbAuthError)) throw error;
      auditAuth(logger, 'login_failed', { ip: key, step: 'request_token' });
      tmdbUnavailable(res);
      return;
    }

    auditAuth(logger, 'login_started', { ip: key, client: request.cid });
    res.cookie(`${PENDING_COOKIE}${nonce}`, provider.sealPending(nonce, requestToken), {
      ...cookieOptions(deps),
      maxAge: SIGNIN_TTL_SECONDS * 1000,
    });
    const approve = new URL(TMDB_APPROVE_URL);
    approve.searchParams.set('request_token', requestToken);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.redirect(303, approve.href);
  };
}

/**
 * GET /login/callback/<state>: TMDb sends the user back here after approval. Exchange the request
 * token for the approving account id (dropping TMDb's user access token), check ALLOWED_USERS and
 * hand the client its code.
 */
function callbackHandler(deps: LoginDeps): RequestHandler {
  const { provider, tmdbAuth, isAllowed, limiter, logger } = deps;

  return async (req: Request, res: Response) => {
    const key = clientKey(req);
    // Before the rate limit, so a limited browser still uses the sign-in up (see takeSignIn).
    const state = req.params.state;
    const signIn = typeof state === 'string' ? provider.takeSignIn(state) : undefined;
    if (rateLimited(deps, key, res)) return;

    const failed = (step: string) => {
      limiter.recordFailure(key);
      auditAuth(logger, 'login_failed', { ip: key, step });
    };

    const cookieName = signIn === undefined ? undefined : `${PENDING_COOKIE}${signIn.nonce}`;
    const pending = cookieName === undefined ? undefined : readCookie(req, cookieName);
    const requestToken =
      signIn === undefined || pending === undefined
        ? undefined
        : provider.openPending(pending, signIn.nonce);
    if (signIn === undefined || cookieName === undefined || requestToken === undefined) {
      failed('state');
      sendSignInFailedPage(res);
      return;
    }
    res.clearCookie(cookieName, cookieOptions(deps));

    let accountId: string;
    try {
      accountId = await tmdbAuth.approvedAccount(requestToken);
    } catch (error) {
      if (!(error instanceof TmdbAuthError)) throw error;
      if (error.kind === 'upstream') {
        auditAuth(logger, 'login_failed', { ip: key, step: 'access_token' });
        tmdbUnavailable(res);
        return;
      }
      failed('approval');
      sendSignInFailedPage(res);
      return;
    }

    const { request } = signIn;
    if (!isAllowed(accountId)) {
      limiter.recordFailure(key);
      auditAuth(logger, 'login_not_allowed', { ip: key, client: request.cid });
      sendSignInFailedPage(res, accountId);
      return;
    }

    auditAuth(logger, 'login', { ip: key, client: request.cid });
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.redirect(303, provider.issueCode(request, { accountId }, deps.issuer.href));
  };
}

/** One cookie's value from the request, without a cookie-parsing dependency. */
function readCookie(req: Request, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

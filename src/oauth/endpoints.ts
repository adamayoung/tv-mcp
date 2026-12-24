import { OAuthClientMetadataSchema } from '@modelcontextprotocol/core';
import {
  OAuthError,
  OAuthErrorCode,
  type OAuthClientInformationFull,
} from '@modelcontextprotocol/server';
import cors from 'cors';
import express, { type Request, type RequestHandler, type Response, Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { clientKey } from '../auth/middleware.js';
import type { Logger } from '../util/logger.js';
import { LOOPBACK_HOSTS, type TvOAuthProvider } from './provider.js';

/** Paths of the standard endpoints, under the issuer. */
const AUTHORIZE_PATH = '/authorize';
const TOKEN_PATH = '/token';
const REGISTER_PATH = '/register';

export interface OAuthEndpointsOptions {
  provider: TvOAuthProvider;
  issuer: URL;
  /** The MCP endpoint: the one resource tokens are for. */
  resource: URL;
  resourceName: string;
  logger: Logger;
}

const Client = z.object({
  client_id: z.string(),
  redirect_uri: z
    .string()
    .refine((uri) => URL.canParse(uri), 'must be a valid URL')
    .optional(),
});
const Authorization = z.object({
  response_type: z.literal('code'),
  code_challenge: z.string(),
  code_challenge_method: z.literal('S256'),
  state: z.string().optional(),
  resource: z.url().optional(),
});
const TokenRequest = z.object({ client_id: z.string(), grant_type: z.string() });
const CodeGrant = z.object({
  code: z.string(),
  code_verifier: z.string(),
  redirect_uri: z.string().optional(),
  resource: z.url().optional(),
});
const RefreshGrant = z.object({ refresh_token: z.string(), resource: z.url().optional() });

/**
 * The standard OAuth 2.1 endpoints around `TvOAuthProvider`: metadata (RFC 8414 and 9728), client
 * registration (RFC 7591), /authorize and /token. Every client is public, so PKCE is the only
 * proof asked for. The TMDb sign-in between /authorize and the code is in router.ts.
 *
 * The MCP SDK had a router for this until v2, which leaves it to dedicated OAuth servers.
 * test/oauth/endpoints.test.ts pins the behaviour clients relied on.
 */
export function oauthEndpoints(options: OAuthEndpointsOptions): Router {
  const { provider, issuer, resource, resourceName, logger } = options;
  const at = (path: string) => new URL(path, issuer).href;
  const router = Router();

  router.use(
    '/.well-known/oauth-authorization-server',
    metadata({
      issuer: issuer.href,
      authorization_endpoint: at(AUTHORIZE_PATH),
      token_endpoint: at(TOKEN_PATH),
      registration_endpoint: at(REGISTER_PATH),
      response_types_supported: ['code'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['client_secret_post', 'none'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      // RFC 9207: `iss` is on every authorization response. ChatGPT only uses its stable callback
      // URL for servers that say so.
      authorization_response_iss_parameter_supported: true,
    }),
  );
  // RFC 9728 puts the resource's path after the well-known one. Clients that ignore the
  // WWW-Authenticate pointer probe the bare path too.
  router.use(
    ['/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-protected-resource'],
    metadata({
      resource: resource.href,
      authorization_servers: [issuer.href],
      resource_name: resourceName,
    }),
  );

  router.use(
    AUTHORIZE_PATH,
    allowMethods('GET', 'POST'),
    limit(100),
    express.urlencoded({ extended: false }),
    exactPath(authorizeHandler(provider, issuer, logger)),
  );
  router.use(
    TOKEN_PATH,
    cors(),
    allowMethods('POST'),
    limit(100),
    express.urlencoded({ extended: false, limit: '64kb' }),
    exactPath(tokenHandler(provider, logger)),
  );
  router.use(
    REGISTER_PATH,
    cors(),
    allowMethods('POST'),
    limit(30),
    express.json(),
    exactPath(registerHandler(provider, logger)),
  );
  return router;
}

/** `router.use` matches everything below a path too: leave that to the 404 handler. */
function exactPath(handler: RequestHandler): RequestHandler {
  return (req, res, next) => (req.path === '/' ? handler(req, res, next) : next());
}

function metadata(document: Record<string, unknown>): RequestHandler {
  return Router().use(
    cors(),
    allowMethods('GET', 'OPTIONS'),
    exactPath((_req, res) => {
      res.json(document);
    }),
  );
}

function allowMethods(...methods: string[]): RequestHandler {
  return (req, res, next) => {
    if (methods.includes(req.method)) {
      next();
      return;
    }
    const error = new OAuthError(
      OAuthErrorCode.MethodNotAllowed,
      `The method ${req.method} is not allowed for this endpoint`,
    );
    res.status(405).set('Allow', methods.join(', ')).json(error.toResponseObject());
  };
}

/** Requests per IP per 15 minutes, keyed the same way as our own limiter. */
function limit(max: number): RequestHandler {
  const error = new OAuthError(
    OAuthErrorCode.TooManyRequests,
    'Too many requests. Wait a few minutes, then try again.',
  );
  return rateLimit({
    ...rateLimitOptions(max),
    standardHeaders: true,
    legacyHeaders: false,
    message: error.toResponseObject(),
  });
}

/** express-rate-limit keyed by `clientKey` (App Service appends ports to IPs). */
export const rateLimitOptions = (max: number) => ({
  limit: max,
  windowMs: 15 * 60 * 1000,
  keyGenerator: (req: Request) => clientKey(req),
  validate: false,
});

/**
 * /authorize. Until the redirect URI is known to be the client's own, errors are shown here:
 * redirecting them would make this an open redirect. After that they go back to the client.
 */
function authorizeHandler(provider: TvOAuthProvider, issuer: URL, logger: Logger): RequestHandler {
  return (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const params: unknown = req.method === 'POST' ? req.body : req.query;

    let client: OAuthClientInformationFull;
    let redirectUri: string;
    try {
      const asked = parse(Client, params);
      client = knownClient(provider, asked.client_id);
      redirectUri = clientRedirectUri(client, asked.redirect_uri);
    } catch (error) {
      sendOAuthError(res, error, logger);
      return;
    }

    try {
      const asked = parse(Authorization, params);
      provider.authorize(
        client,
        {
          redirectUri,
          codeChallenge: asked.code_challenge,
          state: asked.state,
          resource: asUrl(asked.resource),
        },
        res,
      );
    } catch (error) {
      const { code, message } = asOAuthError(error, logger);
      const target = new URL(redirectUri);
      target.searchParams.set('error', code);
      target.searchParams.set('error_description', message);
      const state = z.object({ state: z.string() }).safeParse(params);
      if (state.success) target.searchParams.set('state', state.data.state);
      target.searchParams.set('iss', issuer.href);
      res.redirect(302, target.href);
    }
  };
}

function tokenHandler(provider: TvOAuthProvider, logger: Logger): RequestHandler {
  return (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const body = withBasicClientId(req);
      const { client_id } = parse(TokenRequest.pick({ client_id: true }), body);
      const client = knownClient(provider, client_id);
      const { grant_type } = parse(TokenRequest, body);
      switch (grant_type) {
        case 'authorization_code': {
          const grant = parse(CodeGrant, body);
          res.json(
            provider.exchangeAuthorizationCode(client, grant.code, {
              codeVerifier: grant.code_verifier,
              redirectUri: grant.redirect_uri,
              resource: asUrl(grant.resource),
            }),
          );
          return;
        }
        case 'refresh_token': {
          const grant = parse(RefreshGrant, body);
          res.json(
            provider.exchangeRefreshToken(client, grant.refresh_token, asUrl(grant.resource)),
          );
          return;
        }
        default:
          throw new OAuthError(
            OAuthErrorCode.UnsupportedGrantType,
            'grant_type must be authorization_code or refresh_token',
          );
      }
    } catch (error) {
      sendOAuthError(res, error, logger);
    }
  };
}

function registerHandler(provider: TvOAuthProvider, logger: Logger): RequestHandler {
  return (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const client = parse(
        OAuthClientMetadataSchema,
        req.body,
        OAuthErrorCode.InvalidClientMetadata,
      );
      res.status(201).json(provider.registerClient(client));
    } catch (error) {
      sendOAuthError(res, error, logger);
    }
  };
}

function knownClient(provider: TvOAuthProvider, clientId: string): OAuthClientInformationFull {
  const client = provider.getClient(clientId);
  if (client === undefined) {
    throw new OAuthError(OAuthErrorCode.InvalidClient, 'Invalid client_id');
  }
  return client;
}

/** The redirect URI to use: the one asked for if it's registered, or the only registered one. */
function clientRedirectUri(client: OAuthClientInformationFull, asked: string | undefined): string {
  const registered = client.redirect_uris;
  if (asked !== undefined) {
    if (registered.some((uri) => sameRedirectUri(asked, uri))) return asked;
    throw new OAuthError(OAuthErrorCode.InvalidRequest, 'Unregistered redirect_uri');
  }
  const [only, ...others] = registered;
  if (only !== undefined && others.length === 0) return only;
  throw new OAuthError(
    OAuthErrorCode.InvalidRequest,
    'redirect_uri is required when the client registered more than one',
  );
}

/** Exact match, except that a loopback URI may use any port (RFC 8252 section 7.3). */
function sameRedirectUri(asked: string, registered: string): boolean {
  if (asked === registered) return true;
  const a = new URL(asked);
  const b = new URL(registered);
  if (!LOOPBACK_HOSTS.has(a.hostname)) return false;
  a.port = '';
  b.port = '';
  return a.href === b.href;
}

/**
 * The form, with the client_id from a Basic header if it has none of its own. Our clients have no
 * secret to check, but some send `client_secret_basic` style authentication anyway.
 */
function withBasicClientId(req: Request): unknown {
  const body: unknown = req.body;
  const credentials = /^Basic[ \t]+([A-Za-z0-9+/]+={0,2})[ \t]*$/i.exec(
    req.headers.authorization ?? '',
  )?.[1];
  if (credentials === undefined || typeof body !== 'object' || body === null) return body;
  if ('client_id' in body) return body;
  const decoded = Buffer.from(credentials, 'base64').toString('utf8');
  try {
    const clientId = decodeURIComponent(decoded.slice(0, Math.max(decoded.indexOf(':'), 0)));
    return clientId === '' ? body : { ...body, client_id: clientId };
  } catch {
    return body; // Malformed escapes: refused for having no client_id.
  }
}

const asUrl = (value: string | undefined) => (value === undefined ? undefined : new URL(value));

function parse<T>(
  schema: z.ZodType<T>,
  value: unknown,
  code: OAuthErrorCode = OAuthErrorCode.InvalidRequest,
): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  const problems = parsed.error.issues.map(({ path, message }) =>
    path.length === 0 ? message : `${path.join('.')}: ${message}`,
  );
  throw new OAuthError(code, problems.join('; '));
}

/** Anything that isn't an OAuth error is ours: logged here, and never described to the client. */
function asOAuthError(error: unknown, logger: Logger): OAuthError {
  if (error instanceof OAuthError) return error;
  logger.error('oauth request failed', { error });
  return new OAuthError(OAuthErrorCode.ServerError, 'Internal Server Error');
}

function sendOAuthError(res: Response, error: unknown, logger: Logger): void {
  const oauthError = asOAuthError(error, logger);
  res
    .status(oauthError.code === (OAuthErrorCode.ServerError as string) ? 500 : 400)
    .json(oauthError.toResponseObject());
}

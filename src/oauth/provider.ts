import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import {
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidRequestError,
  InvalidTargetError,
  InvalidTokenError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type {
  AuthorizationParams,
  OAuthServerProvider,
} from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type {
  OAuthClientInformationFull,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import type { Response } from 'express';
import { z } from 'zod';
import { auditAuth } from '../audit/audit.js';
import { TvSession } from '../auth/session.js';
import type { Logger } from '../util/logger.js';
import { sendSignInPage } from './loginPage.js';
import { UsedTokens } from './replay.js';
import { fingerprint, randomId, type TokenSealer } from './sealer.js';

const CODE_TTL_SECONDS = 60;
const REQUEST_TTL_SECONDS = 15 * 60;
/** TMDb request tokens last 15 minutes; a sign-in waiting on TMDb approval lasts as long. */
export const SIGNIN_TTL_SECONDS = 15 * 60;
const MAX_REDIRECT_URIS = 5;
/** Longest client `state` we carry: it rides in the callback URL and a 4 KB cookie. */
const MAX_STATE_CHARS = 1024;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

// Payloads inside sealed tokens. Short keys keep the tokens small.
const ClientPayload = z.object({
  r: z.array(z.string()).min(1),
  n: z.string().optional(),
  iat: z.number(),
});
const RequestPayload = z.object({
  cid: z.string(),
  r: z.string(),
  cc: z.string(),
  st: z.string().optional(),
  n: z.string().optional(),
  exp: z.number(),
});
// A sign-in waiting on TMDb approval: the callback URL's path segment. `n` binds it to the
// pending cookie that holds TMDb's request token in the same browser.
const SignInPayload = z.object({ q: RequestPayload, n: z.string().min(1), exp: z.number() });
// The pending cookie: TMDb's request token, never in a URL.
const PendingPayload = z.object({ n: z.string().min(1), t: z.string().min(1), exp: z.number() });
// `sub`: the TMDb v4 account id that approved the sign-in.
const CodePayload = z.object({
  cid: z.string(),
  r: z.string(),
  cc: z.string(),
  jti: z.string(),
  exp: z.number(),
  sub: z.string().min(1),
});
const AccessPayload = z.object({
  cid: z.string(),
  n: z.string().optional(),
  exp: z.number(),
  sub: z.string().min(1),
});
const RefreshPayload = AccessPayload;

export type AuthorizationRequest = z.infer<typeof RequestPayload>;

/** The result of a completed sign-in, ready to become an authorization code. */
export interface SignedIn {
  /** TMDb v4 account id. */
  accountId: string;
}

export interface TvOAuthProviderOptions {
  sealer: TokenSealer;
  /** The MCP endpoint URL. Tokens are only for this resource. */
  resource: URL;
  /** Exact non-loopback redirect URIs clients may register. */
  redirectUris: readonly string[];
  /** True if this TMDb account may use the server (the ALLOWED_USERS check). */
  isAllowed: (accountId: string) => boolean;
  logger: Logger;
  accessTokenTtlSeconds: number;
  refreshTokenTtlSeconds: number;
  now?: () => number;
}

/**
 * A stateless OAuth 2.1 authorization server for the MCP SDK's `mcpAuthRouter`.
 *
 * Nothing is stored. A registered client's id is its own sealed metadata; a sign-in waiting on TMDb
 * travels in the callback URL and a cookie; authorization codes and tokens are sealed envelopes
 * carrying the TMDb account id and no upstream credentials.
 * A refresh re-checks ALLOWED_USERS, so removing an account ends its access within the access
 * token lifetime.
 *
 * Refresh tokens are reusable until they expire, not rotated one-time tokens as OAuth 2.1 asks
 * of public clients. Deliberate: with no database, a used-token list would be in memory and
 * forgotten on restart, and a client that loses a refresh response (retry, race) would be locked
 * out until someone approves a new TMDb sign-in. The server is read-only and the allow list is
 * re-checked on every refresh, so a leaked refresh token is ended by removing the account from
 * ALLOWED_USERS or rotating OAUTH_TOKEN_KEY.
 */
export class TvOAuthProvider implements OAuthServerProvider {
  readonly #sealer: TokenSealer;
  readonly #resource: string;
  readonly #redirectUris: readonly string[];
  readonly #isAllowed: (accountId: string) => boolean;
  readonly #logger: Logger;
  readonly #accessTtl: number;
  readonly #refreshTtl: number;
  readonly #now: () => number;
  readonly #used: UsedTokens;
  constructor(options: TvOAuthProviderOptions) {
    this.#sealer = options.sealer;
    this.#resource = options.resource.href;
    this.#redirectUris = options.redirectUris;
    this.#isAllowed = options.isAllowed;
    this.#logger = options.logger;
    this.#accessTtl = options.accessTokenTtlSeconds;
    this.#refreshTtl = options.refreshTokenTtlSeconds;
    this.#now = options.now ?? Date.now;
    this.#used = new UsedTokens({ now: this.#now });
  }

  get clientsStore(): OAuthRegisteredClientsStore {
    return {
      getClient: (clientId) => this.#client(clientId),
      registerClient: (client) => {
        const uris = client.redirect_uris;
        if (uris.length === 0 || uris.length > MAX_REDIRECT_URIS) {
          throw new InvalidClientMetadataError(`Register 1 to ${MAX_REDIRECT_URIS} redirect_uris`);
        }
        for (const uri of uris) {
          if (!this.isAllowedRedirectUri(uri)) {
            throw new InvalidClientMetadataError(`redirect_uri not allowed: ${uri.slice(0, 200)}`);
          }
        }
        const name = client.client_name?.slice(0, 100);
        const iat = this.#seconds();
        const clientId = this.#sealer.seal('client', { r: uris, n: name, iat });
        // Every client is public: PKCE protects the code, and a secret derived from a stateless
        // id would protect nothing.
        return this.#clientInfo(clientId, { r: uris, n: name, iat });
      },
    };
  }

  /** Claude's and ChatGPT's hosted callbacks (and any configured extras) exactly, or any loopback port/path. */
  isAllowedRedirectUri(uri: string): boolean {
    if (this.#redirectUris.includes(uri)) return true;
    if (uri.length > 512 || !URL.canParse(uri)) return false;
    const url = new URL(uri);
    return (
      url.protocol === 'http:' &&
      LOOPBACK_HOSTS.has(url.hostname) &&
      url.username === '' &&
      url.password === '' &&
      url.hash === ''
    );
  }

  async authorize(
    client: OAuthClientInformationFull,
    params: AuthorizationParams,
    res: Response,
  ): Promise<void> {
    this.#checkResource(params.resource);
    if (params.codeChallenge.length < 43 || params.codeChallenge.length > 128) {
      throw new InvalidRequestError('code_challenge must be an S256 challenge');
    }
    // The client compares `state` exactly, so a shortened one would fail after the user approved.
    if ((params.state?.length ?? 0) > MAX_STATE_CHARS) {
      throw new InvalidRequestError(`state must be at most ${MAX_STATE_CHARS} characters`);
    }
    const request: AuthorizationRequest = {
      cid: fingerprint(client.client_id),
      r: params.redirectUri,
      cc: params.codeChallenge,
      st: params.state,
      n: client.client_name,
      exp: this.#seconds() + REQUEST_TTL_SECONDS,
    };
    sendSignInPage(res, 200, {
      request: this.#sealer.seal('request', request),
      redirectUri: request.r,
      clientName: request.n,
    });
    return Promise.resolve();
  }

  /** The pending authorization behind a sign-in form, or undefined if forged or expired. */
  openRequest(sealed: string): AuthorizationRequest | undefined {
    const parsed = RequestPayload.safeParse(this.#sealer.open('request', sealed));
    if (!parsed.success || parsed.data.exp <= this.#seconds()) return undefined;
    return parsed.data;
  }

  /**
   * Start waiting on TMDb approval: the sealed state for the callback URL and the nonce that ties
   * it to the pending cookie.
   */
  sealSignIn(request: AuthorizationRequest): { state: string; nonce: string } {
    const nonce = randomId();
    const exp = Math.min(request.exp, this.#seconds() + SIGNIN_TTL_SECONDS);
    const state = this.#sealer.seal('signin', {
      q: request,
      n: nonce,
      exp,
    } satisfies z.infer<typeof SignInPayload>);
    return { state, nonce };
  }

  /** The pending cookie's value: TMDb's request token, sealed and bound to `nonce`. */
  sealPending(nonce: string, requestToken: string): string {
    return this.#sealer.seal('pending', {
      n: nonce,
      t: requestToken,
      exp: this.#seconds() + SIGNIN_TTL_SECONDS,
    } satisfies z.infer<typeof PendingPayload>);
  }

  /**
   * The sign-in behind a callback URL, or undefined if forged, expired or already called back.
   *
   * Opening it uses it up, whatever happens next. Otherwise someone not on the allow list could
   * start a sign-in, have an allowed user approve the TMDb link, and finish it in their own
   * browser: the user's browser is refused (no cookie), but TMDb has recorded the approval.
   */
  takeSignIn(state: string): { request: AuthorizationRequest; nonce: string } | undefined {
    const parsed = SignInPayload.safeParse(this.#sealer.open('signin', state));
    if (!parsed.success || parsed.data.exp <= this.#seconds()) return undefined;
    if (!this.#used.consume(parsed.data.n, parsed.data.exp * 1000)) return undefined;
    return { request: parsed.data.q, nonce: parsed.data.n };
  }

  /** TMDb's request token from the pending cookie, if it belongs to this sign-in and is live. */
  openPending(sealed: string, nonce: string): string | undefined {
    const parsed = PendingPayload.safeParse(this.#sealer.open('pending', sealed));
    if (!parsed.success || parsed.data.n !== nonce || parsed.data.exp <= this.#seconds()) {
      return undefined;
    }
    return parsed.data.t;
  }

  /** After a successful sign-in: the redirect URL carrying a fresh authorization code. */
  issueCode(request: AuthorizationRequest, signedIn: SignedIn, issuer: string): string {
    const code = this.#sealer.seal('code', {
      cid: request.cid,
      r: request.r,
      cc: request.cc,
      jti: randomId(),
      exp: this.#seconds() + CODE_TTL_SECONDS,
      sub: signedIn.accountId,
    } satisfies z.infer<typeof CodePayload>);
    const url = new URL(request.r);
    url.searchParams.set('code', code);
    if (request.st !== undefined) url.searchParams.set('state', request.st);
    url.searchParams.set('iss', issuer);
    return url.href;
  }

  challengeForAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
  ): Promise<string> {
    return Promise.resolve(this.#openCode(client, authorizationCode).cc);
  }

  exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string,
    redirectUri?: string,
    resource?: URL,
  ): Promise<OAuthTokens> {
    const code = this.#openCode(client, authorizationCode);
    if (redirectUri !== undefined && redirectUri !== code.r) {
      throw new InvalidGrantError('redirect_uri does not match the authorization request');
    }
    this.#checkResource(resource);
    if (!this.#used.consume(code.jti, code.exp * 1000)) {
      throw new InvalidGrantError('Authorization code has already been used');
    }
    return Promise.resolve(this.#issueTokens(code.cid, client.client_name, code.sub));
  }

  exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    _scopes?: string[],
    resource?: URL,
  ): Promise<OAuthTokens> {
    const parsed = RefreshPayload.safeParse(this.#sealer.open('refresh', refreshToken));
    if (!parsed.success) throw new InvalidGrantError('Invalid refresh token');
    const token = parsed.data;
    if (token.exp <= this.#seconds()) throw new InvalidGrantError('Refresh token has expired');
    if (token.cid !== fingerprint(client.client_id)) {
      throw new InvalidGrantError('Refresh token was issued to another client');
    }
    this.#checkResource(resource);

    // Removing the account from ALLOWED_USERS ends its sign-in at the next refresh.
    if (!this.#isAllowed(token.sub)) {
      auditAuth(this.#logger, 'not_allowed', { client: token.cid });
      throw new InvalidGrantError('This account is not allowed on this server');
    }

    auditAuth(this.#logger, 'refresh', { client: token.cid });
    return Promise.resolve(this.#issueTokens(token.cid, client.client_name, token.sub));
  }

  /** The session carried by a valid access token for this resource, or undefined. */
  sessionForAccessToken(token: string): TvSession | undefined {
    const parsed = AccessPayload.safeParse(this.#sealer.open('access', token));
    if (!parsed.success || parsed.data.exp <= this.#seconds()) return undefined;
    return new TvSession(parsed.data.sub);
  }

  /**
   * Which registered client holds this access token, for the audit log: the short fingerprint of
   * its (long, sealed) client id that tokens already carry, and the name it registered with.
   */
  clientForAccessToken(token: string): { id: string; name?: string } | undefined {
    const parsed = AccessPayload.safeParse(this.#sealer.open('access', token));
    if (!parsed.success) return undefined;
    const { cid, n } = parsed.data;
    return { id: cid, ...(n === undefined ? {} : { name: n }) };
  }

  verifyAccessToken(token: string): Promise<AuthInfo> {
    const parsed = AccessPayload.safeParse(this.#sealer.open('access', token));
    if (!parsed.success || parsed.data.exp <= this.#seconds()) {
      throw new InvalidTokenError('Invalid or expired access token');
    }
    return Promise.resolve({
      token,
      clientId: parsed.data.cid,
      scopes: [],
      expiresAt: parsed.data.exp,
      resource: new URL(this.#resource),
    });
  }

  #issueTokens(cid: string, name: string | undefined, sub: string): OAuthTokens {
    const now = this.#seconds();
    const accessExp = now + this.#accessTtl;
    const n = name?.slice(0, 100);
    return {
      access_token: this.#sealer.seal('access', {
        cid,
        n,
        exp: accessExp,
        sub,
      } satisfies z.infer<typeof AccessPayload>),
      token_type: 'Bearer',
      expires_in: accessExp - now,
      refresh_token: this.#sealer.seal('refresh', {
        cid,
        n,
        exp: now + this.#refreshTtl,
        sub,
      } satisfies z.infer<typeof RefreshPayload>),
    };
  }

  #openCode(client: OAuthClientInformationFull, sealed: string): z.infer<typeof CodePayload> {
    const parsed = CodePayload.safeParse(this.#sealer.open('code', sealed));
    if (!parsed.success) throw new InvalidGrantError('Invalid authorization code');
    if (parsed.data.exp <= this.#seconds()) {
      throw new InvalidGrantError('Authorization code has expired');
    }
    if (parsed.data.cid !== fingerprint(client.client_id)) {
      throw new InvalidGrantError('Authorization code was issued to another client');
    }
    return parsed.data;
  }

  /**
   * RFC 8707 resource indicator. We protect one resource, so accept its URL or the bare origin
   * (some clients send that), with or without a trailing slash.
   */
  #checkResource(resource: URL | undefined): void {
    if (resource === undefined) return;
    const ours = new URL(this.#resource);
    const path = resource.pathname.replace(/\/$/, '');
    const sameOrigin =
      resource.origin === ours.origin && resource.search === '' && resource.hash === '';
    if (!sameOrigin || (path !== '' && path !== ours.pathname)) {
      throw new InvalidTargetError(`This server only issues tokens for ${this.#resource}`);
    }
  }

  #client(clientId: string): OAuthClientInformationFull | undefined {
    const parsed = ClientPayload.safeParse(this.#sealer.open('client', clientId));
    if (!parsed.success) return undefined;
    // A client registered with a redirect URI that's since been removed from config can't be used.
    if (!parsed.data.r.every((uri) => this.isAllowedRedirectUri(uri))) return undefined;
    return this.#clientInfo(clientId, parsed.data);
  }

  #clientInfo(clientId: string, payload: z.infer<typeof ClientPayload>) {
    return {
      client_id: clientId,
      client_id_issued_at: payload.iat,
      client_name: payload.n,
      redirect_uris: payload.r,
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    } satisfies OAuthClientInformationFull;
  }

  #seconds(): number {
    return Math.floor(this.#now() / 1000);
  }
}

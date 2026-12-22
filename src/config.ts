import { z } from 'zod';
import { regionCode } from './region.js';

const csv = z
  .string()
  .optional()
  .transform((value) =>
    (value ?? '')
      .split(',')
      .map((item) => item.trim())
      .filter((item) => item.length > 0),
  );

const EnvSchema = z.object({
  HOST: z.string().min(1).default('0.0.0.0'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error', 'silent']).default('info'),
  ALLOWED_HOSTS: csv,
  ALLOWED_USERS: csv,
  AUTH_FAILURE_LIMIT: z.coerce.number().int().min(1).default(10),
  AUTH_FAILURE_WINDOW_SECONDS: z.coerce.number().int().min(1).default(900),
  // Per-account tool call limits: a safety net against a runaway agent.
  READ_CALLS_PER_MINUTE: z.coerce.number().int().min(1).default(60),
  READ_CALLS_PER_HOUR: z.coerce.number().int().min(1).default(600),
  // Express `trust proxy`: 'loopback' (a proxy on this machine) or a hop count (e.g. 1 behind
  // Azure App Service's front end). Decides whether X-Forwarded-For sets the client IP.
  TRUST_PROXY: z
    .union([z.literal('loopback'), z.coerce.number().int().min(0).max(10)])
    .default('loopback'),
  PUBLIC_URL: z.url({ protocol: /^https?$/ }),
  OAUTH_TOKEN_KEY: z.string().trim(),
  OAUTH_ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().min(60).max(86_400).default(3600),
  OAUTH_REFRESH_TOKEN_TTL_SECONDS: z.coerce
    .number()
    .int()
    .min(3600)
    .max(30 * 86_400)
    .default(30 * 86_400),
  OAUTH_REDIRECT_URIS: csv,
  // The server's TMDb API Read Access Token (a secret; Key Vault in prod). Every TMDb call uses it.
  TMDB_ACCESS_TOKEN: z.string().trim().min(1),
  DEFAULT_REGION: z
    .string()
    .regex(/^[A-Za-z]{2}$/)
    .default('GB')
    .transform(regionCode),
  DEFAULT_LANGUAGE: z
    .string()
    .regex(/^[a-z]{2}(-[A-Z]{2})?$/)
    .default('en-GB'),
  DEFAULT_TV_REGION: z.string().trim().min(1).max(64).default('East Midlands HD'),
});

/** Where Claude's hosted apps (claude.ai, Desktop, mobile, Cowork) send the OAuth response. */
export const CLAUDE_REDIRECT_URI = 'https://claude.ai/api/mcp/auth_callback';
/**
 * ChatGPT's stable callback (OpenAI's auth docs), used because we send RFC 9207 `iss`. Built in,
 * unlike tado-mcp and icloud-mcp, because this server is read-only and holds no personal data: a
 * code sent here only ever reaches ChatGPT, and sign-in still needs an ALLOWED_USERS account.
 * Muse's callback is community-reported, not published by Meta, so it stays in
 * OAUTH_REDIRECT_URIS.
 */
export const CHATGPT_REDIRECT_URI = 'https://chatgpt.com/connector_platform_oauth_redirect';

export interface OAuthConfig {
  /** Public origin of this server, e.g. https://mcp.example.com. Also the OAuth issuer. */
  readonly publicUrl: URL;
  /** 32-byte AES-256-GCM key that seals OAuth tokens. */
  readonly tokenKey: Buffer;
  readonly accessTokenTtlSeconds: number;
  readonly refreshTokenTtlSeconds: number;
  /** Exact non-loopback redirect URIs clients may register. Loopback (Claude Code) is always ok. */
  readonly redirectUris: readonly string[];
}

export interface Config {
  readonly host: string;
  readonly port: number;
  readonly logLevel: 'debug' | 'info' | 'warn' | 'error' | 'silent';
  /** Host header values accepted on /mcp. Empty disables DNS rebinding protection. */
  readonly allowedHosts: readonly string[];
  /** TMDb v4 account ids allowed to sign in. Never empty. */
  readonly allowedUsers: readonly string[];
  readonly authFailureLimit: number;
  readonly authFailureWindowMs: number;
  /** Per-account tool call limits. */
  readonly callLimits: { readonly perMinute: number; readonly perHour: number };
  /** Express `trust proxy` setting: 'loopback' or the number of trusted proxy hops. */
  readonly trustProxy: 'loopback' | number;
  readonly oauth: OAuthConfig;
  /** The server's TMDb read token. Secret: never log it. */
  readonly tmdbAccessToken: string;
  readonly defaults: {
    readonly region: string;
    readonly language: string;
    readonly tvRegion: string;
  };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // Treat empty strings as unset so `PORT=` in a .env file falls back to the default.
  const cleaned = Object.fromEntries(Object.entries(env).filter(([, value]) => value !== ''));
  const parsed = EnvSchema.safeParse(cleaned);
  if (!parsed.success) {
    // Name the setting, never echo its value: two of them are secrets.
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid configuration: ${issues}`);
  }
  const e = parsed.data;
  return {
    host: e.HOST,
    port: e.PORT,
    logLevel: e.LOG_LEVEL,
    allowedHosts: e.ALLOWED_HOSTS,
    allowedUsers: allowedUsers(e.ALLOWED_USERS),
    authFailureLimit: e.AUTH_FAILURE_LIMIT,
    authFailureWindowMs: e.AUTH_FAILURE_WINDOW_SECONDS * 1000,
    callLimits: { perMinute: e.READ_CALLS_PER_MINUTE, perHour: e.READ_CALLS_PER_HOUR },
    trustProxy: e.TRUST_PROXY,
    oauth: oauthConfig(e),
    tmdbAccessToken: tmdbToken(e.TMDB_ACCESS_TOKEN),
    defaults: {
      region: e.DEFAULT_REGION,
      language: e.DEFAULT_LANGUAGE,
      tvRegion: e.DEFAULT_TV_REGION,
    },
  };
}

/**
 * Sign-in is by TMDb account, so a server with nobody allowed is a misconfiguration: refuse to
 * start rather than run a server no one can use.
 */
function allowedUsers(entries: readonly string[]): string[] {
  if (entries.length === 0) {
    throw new Error(
      'Invalid configuration: ALLOWED_USERS must list at least one TMDb v4 account id ' +
        '(the sign-in page shows yours if you try to sign in without it)',
    );
  }
  return entries.map(allowedUser);
}

/** An ALLOWED_USERS entry is a TMDb v4 account id (24 hex characters). */
function allowedUser(entry: string): string {
  const accountId = entry.trim().toLowerCase();
  if (!/^[0-9a-f]{24}$/.test(accountId)) {
    throw new Error(
      'Invalid configuration: ALLOWED_USERS entries must be TMDb v4 account ids ' +
        '(24 hex characters, shown on the sign-in page)',
    );
  }
  return accountId;
}

function tmdbToken(value: string): string {
  unresolvedKeyVault('TMDB_ACCESS_TOKEN', value);
  return value;
}

function unresolvedKeyVault(name: string, value: string): void {
  if (value.startsWith('@Microsoft.KeyVault(')) {
    throw new Error(
      `Invalid configuration: ${name} is an unresolved Key Vault reference. Check the app's ` +
        'identity has Key Vault Secrets User on the vault',
    );
  }
}

function oauthConfig(e: z.infer<typeof EnvSchema>): OAuthConfig {
  const publicUrl = new URL(e.PUBLIC_URL);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(publicUrl.hostname);
  if (publicUrl.protocol !== 'https:' && !loopback) {
    throw new Error('Invalid configuration: PUBLIC_URL must be https (except on localhost)');
  }
  if (publicUrl.pathname !== '/' || publicUrl.search !== '' || publicUrl.hash !== '') {
    throw new Error('Invalid configuration: PUBLIC_URL must be an origin, e.g. https://host');
  }

  unresolvedKeyVault('OAUTH_TOKEN_KEY', e.OAUTH_TOKEN_KEY);
  const tokenKey = Buffer.from(e.OAUTH_TOKEN_KEY, 'base64');
  if (tokenKey.length !== 32 || !/^[A-Za-z0-9+/]+={0,2}$/.test(e.OAUTH_TOKEN_KEY)) {
    throw new Error(
      'Invalid configuration: OAUTH_TOKEN_KEY must be 32 random bytes, base64 encoded ' +
        '(openssl rand -base64 32)',
    );
  }

  for (const uri of e.OAUTH_REDIRECT_URIS) {
    if (!URL.canParse(uri) || new URL(uri).protocol !== 'https:') {
      throw new Error('Invalid configuration: OAUTH_REDIRECT_URIS must be https URLs');
    }
  }

  return {
    publicUrl,
    tokenKey,
    accessTokenTtlSeconds: e.OAUTH_ACCESS_TOKEN_TTL_SECONDS,
    refreshTokenTtlSeconds: e.OAUTH_REFRESH_TOKEN_TTL_SECONDS,
    redirectUris: [CLAUDE_REDIRECT_URI, CHATGPT_REDIRECT_URI, ...e.OAUTH_REDIRECT_URIS],
  };
}

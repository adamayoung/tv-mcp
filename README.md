# TV MCP

An [MCP](https://modelcontextprotocol.io) server for exploring movies and TV and finding where to
watch them in the UK: on streaming services (from [TMDb](https://www.themoviedb.org), with
availability from [JustWatch](https://www.justwatch.com)) and on live TV (from the
[Popcorn EPG](https://github.com/adamayoung/popcorn-epg), a Sky TV guide enriched with TMDb
data). It speaks the Streamable HTTP transport on a single URL, `/mcp`. Every tool is read-only.

> Status: in development. The tools below are the agreed set; they land one area at a time.

## Tools

<!-- tools:start (checked against the registered tools by test/readme.test.ts) -->

| Tool               | What it does                                                                                    |
| ------------------ | ----------------------------------------------------------------------------------------------- |
| `search`           | Find movies, TV series and people by name, optionally by type and year.                         |
| `title_details`    | A movie or series: genres, runtime or seasons, top cast, director/creators, providers, airings. |
| `where_to_watch`   | Where one title streams, is free, rents or sells in a country, plus upcoming live TV airings.   |
| `browse_provider`  | What's on a streaming service (e.g. sci-fi on Disney+), with genre, year and rating filters.    |
| `trending`         | Trending movies, series or both, today or this week.                                            |
| `recommendations`  | Titles like a given movie or series.                                                            |
| `list_providers`   | Streaming services available in a country, with ids.                                            |
| `list_genres`      | Movie or TV genres, with ids.                                                                   |
| `person`           | A person's short bio, what they're known for and their work, or only what is on your services.  |
| `whats_on`         | What's on UK TV now, at a time or in a window (e.g. films this evening), by channel or genre.   |
| `channel_schedule` | One channel's schedule for a day, by name or number, in pages from midnight or a given time.    |
| `find_on_tv`       | Upcoming live TV airings of a title in the next 7 days, by TMDb id or title.                    |
| `list_channels`    | Sky channels and numbers in a region, and the region names.                                     |

<!-- tools:end -->

**Images.** Every movie and series in a result (including TV airings matched to TMDb) carries
`posterPath`, `backdropPath` and a ready-made `posterUrl` (w342); every person (search, `person`,
`title_details` cast) `profilePath` and `profileUrl` (w185). They are null when TMDb has no image.
Each result has one `images` block with the base URL and the poster, backdrop and profile sizes
from TMDb's `/configuration` (cached for a day): any size is `base + size + path`. The guide has
no TMDb images, so the live TV tools look up each matched title (cached, best effort).

Defaults: country `GB`, language `en-GB`, times in `Europe/London`, Sky region East Midlands HD.
Each tool takes overrides.

**My services.** `trending`, `recommendations`, `search` and `person` ("what can I watch with Tom
Hanks in it?") take `my_services: true` to keep only
titles on the main UK streaming apps (subscription, free or with ads) or airing on UK free-to-air
TV in the next 7 days, and say where each one is; `services: ["Netflix", ...]` narrows that to
named apps. The apps are `MY_SERVICES` in `src/tools/myServices.ts` (TMDb GB provider ids) and the
channels `FREE_TO_AIR_CHANNELS` in `src/epg/freeToAir.ts`; edit them to suit. `whats_on` and
`find_on_tv` take `free_to_air: true` for viewers without Sky.

## Endpoints

| Path                                                 | Purpose                                                      |
| ---------------------------------------------------- | ------------------------------------------------------------ |
| `POST /mcp`                                          | MCP (stateless, JSON responses), bearer token from our OAuth |
| `GET /healthz`                                       | Health check: `{ status, version, revision? }`               |
| `/.well-known/oauth-*`, `/register`, `/authorize`, … | OAuth 2.1 server                                             |
| `POST /login`, …                                     | Sign-in                                                      |

## Connecting

The MCP URL is `PUBLIC_URL/mcp`, e.g. `https://tv.example.com/mcp`.

- **Claude.ai, Desktop and mobile:** Settings → Connectors → **Add custom connector**, paste the
  URL, then **Connect** and sign in.
- **ChatGPT:** turn on developer mode (Settings, under Apps or Connectors → Advanced), create a
  connector with the URL and OAuth, then sign in. ChatGPT registers itself; its callback is built
  in.
- **Muse (Meta):** ask Muse to create a custom connector for the URL (Streamable HTTP, OAuth with
  dynamic client registration), then sign in. Muse's callback isn't built in: the operator adds
  it to `OAUTH_REDIRECT_URIS` first (see [docs/deploy.md](docs/deploy.md#other-oauth-clients)).
- **Claude Code:**

  ```sh
  claude mcp add --transport http tv https://tv.example.com/mcp
  ```

  then `/mcp` in Claude Code to sign in.

Signing in sends you to TMDb to approve access with your TMDb account. The server only uses that
to learn your account id and check it is in `ALLOWED_USERS`; it doesn't keep your TMDb token, and
every tool reads TMDb with the server's own read token. If your account isn't allowed, the page
shows your account id so the operator can add it. Sessions last 30 days before you sign in again.

## Configuration

See [`.env.example`](.env.example) for every setting. The main ones:

| Variable                                      | Purpose                                                                    |
| --------------------------------------------- | -------------------------------------------------------------------------- |
| `PUBLIC_URL`                                  | The origin clients use; the MCP URL is `PUBLIC_URL/mcp`.                   |
| `OAUTH_TOKEN_KEY`                             | Secret. 32 random bytes, base64. Seals every token.                        |
| `TMDB_ACCESS_TOKEN`                           | Secret. The TMDb API Read Access Token every TMDb call uses.               |
| `ALLOWED_USERS`                               | Required. TMDb v4 account ids (24 hex characters) allowed in.              |
| `DEFAULT_REGION` / `_LANGUAGE` / `_TV_REGION` | Defaults: `GB`, `en-GB`, `East Midlands HD`.                               |
| `ALLOWED_HOSTS`                               | Host headers accepted on `/mcp` (DNS rebinding protection).                |
| `READ_CALLS_PER_MINUTE` / `_HOUR`             | Per-account tool call limits (60 / 600).                                   |
| `TRUST_PROXY`                                 | `loopback` or a hop count (`1` on Azure App Service).                      |
| `OAUTH_REDIRECT_URIS`                         | Extra https redirect URIs (Claude's, ChatGPT's and loopback are built in). |

The TMDb token comes from themoviedb.org → Settings → API ("API Read Access Token", not the v3
API key). It is never logged or returned by a tool.

## Development

```sh
npm ci
cp .env.example .env   # fill in the secrets (never commit .env)
npm run check          # typecheck, lint, format check, tests (no live calls)
npm run dev            # http://localhost:3000
npm run smoke          # one real call per tool against a running server (signs in in your browser)
```

Tests answer from recorded fixtures and never call TMDb or the EPG. `npm run smoke` is the only
thing that does; see [`.claude/skills/tv-smoke-test`](.claude/skills/tv-smoke-test/SKILL.md).

## Deployment

The server runs as a container on Azure App Service, in the same shape as the other MCP servers:
`infra/setup.sh` (run once by a subscription Owner) creates the web app on an existing App Service
plan, a Key Vault holding the OAuth token key and the TMDb token, logging and an uptime alert, and
GitHub OIDC for deploys. After that, every push to `main` that passes CI is built into
`ghcr.io/adamayoung/tv-mcp` and deployed by `.github/workflows/deploy.yml`. A custom domain
(e.g. Cloudflare DNS, "DNS only") is bound with `infra/custom-domain.sh`.

Full steps: [docs/deploy.md](docs/deploy.md).

## Attribution

This product uses the TMDb API but is not endorsed or certified by TMDb. Movie, TV and person
data and images come from [TMDb](https://www.themoviedb.org). Per TMDb's terms, any app built on
this server that shows its data should credit TMDb with the notice above and one of
[TMDb's logos](https://www.themoviedb.org/about/logos-attribution), less prominent than the app's
own branding.

Streaming availability (where to stream, rent or buy) is provided by
[JustWatch](https://www.justwatch.com), via TMDb. Every tool result that includes it carries an
`attribution` field saying so; keep it visible when you show that data.

Live TV listings come from the [Popcorn EPG](https://github.com/adamayoung/popcorn-epg).

## Licence

[MIT](LICENSE)

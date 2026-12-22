# Deploying to Azure App Service

The server runs as a Linux container on Azure App Service, on the Linux App Service plan the MCP
servers share: `asp-mcp-uksouth` in `rg-mcp-shared`. That plan belongs to
[`adamayoung/mcp-platform`](https://github.com/adamayoung/mcp-platform): change its size or
settings there, never here. Everything else lives in this app's own resource group, `rg-tv-mcp`. App Service does the
public HTTPS (with a free managed certificate for a custom domain), restarts the container if
`/healthz` fails, and keeps it warm with Always On.

```
Claude / MCP client ──HTTPS──▶ App Service front end ──HTTP──▶ container :3000
                               https://tv.example.com/mcp      │
                                                                    ├──▶ api.themoviedb.org
                                                                    └──▶ epg.adam-young.co.uk
```

Nothing secret is stored in the repo, the workflows or app settings:

- **The OAuth token key and the TMDb read token**, the server's two secrets, live in Key Vault
  (`oauth-token-key`, `tmdb-access-token`). The app settings are Key Vault references that App
  Service resolves with the app's own managed identity. The TMDb token is never logged.
- **Sign-in** is TMDb's own approval page: the server never sees a TMDb password, and it drops the
  user's TMDb token once it knows the account id. Only accounts in `ALLOWED_USERS` get in.
- **GitHub → Azure** uses OpenID Connect. The Deploy job runs in the `production` environment
  (limited to `main`), and the Azure app registration trusts only that environment's
  immutable-ID subject, `repo:<owner>@<owner id>/tv-mcp@<repo id>:environment:production`.
  Its only role is **Website Contributor on the web app**: it can swap the image and restart,
  nothing else.
- **App Service → ghcr.io** pulls a **public** image, so it needs no registry credentials.

## What gets created

| Resource                                                                   | Created by                     |
| -------------------------------------------------------------------------- | ------------------------------ |
| Resource group `rg-tv-mcp`                                                 | `infra/setup.sh`               |
| App registration + service principal + federated credential (GitHub)       | `infra/setup.sh`               |
| Web app on the existing plan, HTTPS only, TLS 1.2+, FTP/SCM basic auth off | `infra/main.bicep`             |
| User-assigned identity; Key Vault + `oauth-token-key`, `tmdb-access-token` | `infra/main.bicep`, `setup.sh` |
| Website Contributor for the GitHub principal, scoped to the web app        | `infra/main.bicep`             |
| Log Analytics (console + platform logs, 30 days, 0.15 GB/day cap)          | `infra/main.bicep`             |
| Application Insights availability test on `/healthz`, 3 regions, 15 min    | `infra/main.bicep`             |
| Action group + "server down" email alert (2+ regions failing)              | `infra/main.bicep`             |
| GitHub `production` environment, Actions secrets and variables             | `infra/setup.sh`               |
| Custom domain binding + managed certificate                                | `infra/custom-domain.sh`       |

The audit log is the app's JSON stdout, so it lands in the `AppServiceConsoleLogs` table.

## Before you start

- **A TMDb API Read Access Token.** themoviedb.org → Settings → API → "API Read Access Token"
  (the long one, not the v3 API key). One token serves every user.
- **Your TMDb v4 account id** for `ALLOWED_USERS` (24 hex characters). If you don't know it, set
  any placeholder id, deploy, and try to sign in: the "not allowed" page shows your id. Re-run
  `setup.sh` with it.
- **The shared plan's resource ID:**
  `az appservice plan show -g rg-mcp-shared -n asp-mcp-uksouth --query id -o tsv`.

## One-time setup

Signed in to the Azure CLI as a subscription Owner and the GitHub CLI as a repo admin, from a
clone of the repo:

```bash
PLAN_ID=$(az appservice plan show -g rg-mcp-shared -n asp-mcp-uksouth --query id -o tsv) \
ALERT_EMAIL=you@example.com \
ALLOWED_USERS=<your TMDb v4 account id> \
CUSTOM_DOMAIN=tv.example.com \
  ./infra/setup.sh
```

The first run asks for the TMDb read token without echoing it and writes it straight into Key
Vault. It never goes to GitHub, CI, app settings or the deployment history.

| Setting                 | Where                   | Notes                                              |
| ----------------------- | ----------------------- | -------------------------------------------------- |
| `AZURE_CLIENT_ID`       | Actions secret          | the GitHub app registration                        |
| `AZURE_TENANT_ID`       | Actions secret          |                                                    |
| `AZURE_SUBSCRIPTION_ID` | Actions secret          |                                                    |
| `AZURE_RESOURCE_GROUP`  | Actions variable        | `rg-tv-mcp`                                        |
| `AZURE_APP_NAME`        | Actions variable        | `tv-mcp-<hash>`; Deploy is skipped until set       |
| `ALLOWED_USERS`         | web app setting (setup) | TMDb v4 account ids; required; kept on re-runs     |
| `OAUTH_REDIRECT_URIS`   | web app setting (setup) | extra OAuth redirect URIs; kept on re-runs         |
| `CUSTOM_DOMAIN`         | web app binding         | kept on re-runs once bound                         |
| `oauth-token-key`       | Key Vault               | random; `ROTATE=1` replaces it                     |
| `tmdb-access-token`     | Key Vault               | asked for once; set `TMDB_ACCESS_TOKEN` to replace |

The uptime alert is only created once the app exists (a re-run of `setup.sh`), so a fresh setup
doesn't email about a container that hasn't been pushed yet.

### Other OAuth clients

Claude's callback, ChatGPT's stable callback (`https://chatgpt.com/connector_platform_oauth_redirect`)
and loopback URIs are built in. ChatGPT uses that stable URL because the server sends RFC 9207
`iss`; if its connector page ever shows a `https://chatgpt.com/connector/oauth/<id>` URL instead,
add that.

Any other client needs its exact https callback in `OAUTH_REDIRECT_URIS`. A refused registration
answers `redirect_uri not allowed: <uri>`, which names it. Muse (Meta) is one. Meta doesn't
publish its callback, so it isn't built in, but it's the one the other MCP servers here use:

```sh
URIS='https://agent.meta.ai/api/hatch/oauth/callback'
OAUTH_REDIRECT_URIS="$URIS" PLAN_ID=$PLAN_ID CUSTOM_DOMAIN=tv.example.com ./infra/setup.sh
```

Give the full list each time: it replaces the old one. Clients register by DCR; CIMD isn't
advertised.

### First deploy and making the image public

Merge to `main` (or run Deploy by hand). New ghcr.io packages start private, so the first run
stops at **Check the image is public**. Once: open the package settings link in the error,
**Change visibility → Public**, and re-run the job.

Then check it from your machine (see [Smoke test](#smoke-test)).

### Custom domain (Cloudflare DNS)

Run `setup.sh` with `CUSTOM_DOMAIN` set: it prints the two DNS records (also in
`custom-domain.sh` output). They must be **DNS only** (grey cloud), not proxied: App Service
issues and renews its free managed certificate by checking the CNAME points straight at the app,
which fails behind Cloudflare's proxy. The TLS certificate is Azure's, not Cloudflare's.

In the Cloudflare dashboard: your domain → **DNS → Records → Add record**, twice:

| Type  | Name       | Content                                |
| ----- | ---------- | -------------------------------------- |
| CNAME | `tv`       | `<app>.azurewebsites.net`              |
| TXT   | `asuid.tv` | the app's `customDomainVerificationId` |

If the name already has a record (an A, AAAA or CNAME for something else, or a Cloudflare
Pages/Workers custom domain), remove it or the old site's binding first: a name can't have a CNAME
alongside other records, and whatever it points at now stops answering on that name. For both
records, TTL Auto, and for the CNAME switch **Proxy status** off. Check they resolve with
`dig +short tv.example.com CNAME` and `dig +short TXT asuid.tv.example.com`. Then:

```bash
./infra/custom-domain.sh tv.example.com
CUSTOM_DOMAIN=tv.example.com PLAN_ID=... ./infra/setup.sh   # switches PUBLIC_URL and the uptime test
```

If the certificate step fails, the usual cause is the CNAME being proxied (orange cloud) or not
resolving yet; fix it and re-run `custom-domain.sh`, which is safe to repeat. Don't turn the proxy
on later either: renewals would fail. MCP clients then use `https://tv.example.com/mcp`.

## Deploys

`.github/workflows/deploy.yml` runs after **CI passes on `main`**, or by hand (**Actions → Deploy
→ Run workflow**). It builds the image, pushes `ghcr.io/<owner>/tv-mcp:<sha>` and
`:latest`, checks the image is public, signs in to Azure with OIDC, sets the web app's image, and
waits until `/healthz` reports the new revision. Until `setup.sh` has set `AZURE_APP_NAME`, the
job is skipped.

Rolling back means re-running Deploy on an older commit. Every commit's image stays on ghcr.io.

Infrastructure changes (`infra/main.bicep`) are not deployed by CI; the Infra workflow only lints
Bicep and the shell scripts. Re-run `infra/setup.sh`; it keeps the image CI last deployed. Don't
run it while Deploy is running (both write the web app, and the later write can restore stale
settings); the script waits for a running Deploy to finish.

## Secrets

- **Token key:** `ROTATE=1 PLAN_ID=... ./infra/setup.sh` writes a new key, has App Service
  re-read Key Vault (it caches values for up to 24 hours) and restarts the app.
  Every OAuth client has to sign in again.
- **TMDb token:** after regenerating it on themoviedb.org,
  `TMDB_ACCESS_TOKEN=... PLAN_ID=... ./infra/setup.sh` (or run it with the variable unset and
  delete the secret first to be prompted). The app restarts; nobody is signed out.

## Smoke test

`npm run smoke` connects to a server, signs in in your browser like an MCP app does, lists the
tools and makes one real call per tool:

```bash
MCP_URL=https://tv.example.com/mcp npm run smoke
```

See `.claude/skills/tv-smoke-test/SKILL.md` for running it against a local server.

## Sizing

The app runs as a single instance (`numberOfWorkers: 1`): the EPG store (7 days of Sky listings,
slimmed in memory), the TMDb cache, rate limits and used authorization codes all live in memory, so
the shared plan stays at one instance too. Its size (B2) is set in `mcp-platform`; check memory in
**Diagnose and solve problems** after the first EPG sync, and resize there if the apps outgrow it.

### Moving to another plan

Deploy only swaps the image, so the plan is whatever `PLAN_ID` was when `setup.sh` last ran. An app
can only move between plans in the same resource group and region; any other move means deleting
the web app (`az webapp delete --keep-empty-plan`) and re-running `setup.sh` with the new
`PLAN_ID`. Save `ALLOWED_USERS`, `OAUTH_REDIRECT_URIS` and the image tag first. The `mcp-platform`
README has the full steps.

## Logs

```kusto
AppServiceConsoleLogs
| where TimeGenerated > ago(1d)
| project TimeGenerated, ResultDescription
```

Audit lines only, one per tool call:

```kusto
AppServiceConsoleLogs
| where ResultDescription has '"msg":"audit"'
| project TimeGenerated, ResultDescription
```

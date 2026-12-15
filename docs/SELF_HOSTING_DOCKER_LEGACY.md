# Docker Self-Hosting: older single-container image

This guide covers the older image, `ghcr.io/every-app/open-seo`, which builds the app each time it starts and runs without sign-in. It keeps getting updates, so existing installations keep working. New installations should use the [current Docker setup](./SELF_HOSTING_DOCKER.md), which starts in seconds and has accounts; existing ones can [move to it with their data](./SELF_HOSTING_DOCKER.md#move-from-the-old-docker-image).

In Docker mode, OpenSEO uses `AUTH_MODE=local_noauth` (no auth checks, local admin user `admin@localhost`). Only expose it behind your own auth-protected reverse proxy, tunnel, or private network.

The default `compose.yaml` uses the published GHCR image:

- `ghcr.io/every-app/open-seo:latest`

## Prerequisites

- Docker Desktop (or Docker Engine + Docker Compose)
- A DataForSEO API key (see [`DATAFORSEO_API_KEY.md`](./DATAFORSEO_API_KEY.md))

## Quickstart

```bash
cp .env.example .env
```

Set `DATAFORSEO_API_KEY` in `.env` using the [DataForSEO setup guide](./DATAFORSEO_API_KEY.md), then start OpenSEO:

```bash
docker compose up -d
```

Open `http://localhost:<PORT>` (default `3001`). The first start builds the app and may take 1-2 minutes; follow progress with `docker compose logs -f`.

Optional env values:

- `PORT` (defaults to `3001`)
- `ALLOWED_HOST` (single reverse-proxy hostname to allow in Vite preview)
- `AUTH_MODE=local_noauth` (already set in compose)
- `OPEN_SEO_IMAGE` (defaults to `ghcr.io/every-app/open-seo:latest`)

AI Visibility uses your `DATAFORSEO_API_KEY` and sends tracked questions to DataForSEO. Set `OPENROUTER_API_KEY` for setup research, Prompt Research, and generated prompt suggestions. You pay providers directly; the app shows the collection cost before a check or schedule starts. Keep the container running for background answers and daily, weekly, or monthly tracking. The built-in scheduler checks for due work every five minutes; no host cron setup is required. See the [AI Visibility guide](https://openseo.so/docs/ai-visibility).

If you are putting Docker behind a reverse proxy or a temporary tunnel, remember that Docker self-hosting runs with app auth disabled. Only expose it behind your own auth-protected reverse proxy, tunnel, or private network, and add the public hostname before restarting:

```bash
ALLOWED_HOST=yourdomain.com docker compose up -d
```

You can also persist it in `.env`.

## Search Console MCP with Torch portal sign-in

With `AUTH_MODE=torch_portal`, the fork can serve `/mcp` with read access to one existing Search Console project. The web app continues to require Torch portal sign-in. Serve `/mcp` over HTTPS and keep the OpenSEO backend on the private network behind the proxy.

1. Generate 32 cryptographically random bytes, for example with `openssl rand -hex 32`. Store the resulting 64-character string in the MCP client's secret store. Configure the client to send it as `Authorization: Bearer <token>` to `/mcp`.
2. Set `OPENSEO_MCP_TOKEN_SHA256` in the deployment environment to the SHA-256 digest of that exact string, without a trailing newline. The standard Compose file passes this verifier to OpenSEO.
3. Set `OPENSEO_MCP_PROJECT_ID` to the UUID of a project in the Torch workspace that already has a Search Console property connected. Redeploy and confirm an unauthenticated request returns `401`. With the credential, check the listed project and request a small Search Console performance result.

The connection can list the configured project, read search performance, and inspect URL indexing. It can also run **read-only research for that same project**: `research_keywords`, `get_keyword_metrics`, `get_suggested_keywords`, `get_serp_results`, `get_domain_overview`, `get_domain_keyword_suggestions` and `get_backlinks_overview`. These go through the same project check as the Search Console tools, so any other project id is refused. They use your `DATAFORSEO_API_KEY`, which DataForSEO bills per request, so the connection has a daily call budget: set `OPENSEO_MCP_DAILY_RESEARCH_CALLS` (default 100; `0` switches research off; a bulk call counts once; the count resets at 00:00 UTC and on restart). Nothing on this connection can save, schedule, create or delete. To revoke it, remove the digest and redeploy. To rotate it, save a fresh token client-side and deploy its new digest. The route returns `404` if either setting is missing or malformed.

### Operator MCP credential

A second, separate credential gives an MCP client the same access as a portal user with the operator role: every project in the Torch workspace and every tool, including saving project context, AI visibility tracking, schedules and anything that spends DataForSEO credit. Use it only for a trusted client you run yourself, and keep the read-only credential above for unattended jobs.

Generate a token the same way and set `OPENSEO_MCP_OPERATOR_TOKEN_SHA256` to its SHA-256 digest. It works without `OPENSEO_MCP_PROJECT_ID`. Actions taken with it are recorded as the user `mcp-operator@localhost`. To revoke it, remove the digest and redeploy.

## Telemetry

OpenSEO collects anonymized telemetry for core usage events: heartbeats with aggregate counts (installs, users, projects, feature usage) tied to a random install ID, sent every 5 minutes during the first two hours after install, then at most once daily. Telemetry also includes failed setup check names and statuses, never values or error messages. No URLs, keywords, prompts, emails, or IP-derived location are collected, and idle installs send nothing.

Heartbeats are triggered by requests to the app or MCP server. Requests to `/api/health`, including Docker's automatic health checks, do not trigger telemetry.

To disable it, set `OPENSEO_TELEMETRY_DISABLED=1` (or `DO_NOT_TRACK=1`) in `.env`, then run `docker compose up -d --force-recreate open-seo`.

## Pin to a specific image tag

Set `OPEN_SEO_IMAGE` in `.env` and restart:

```bash
OPEN_SEO_IMAGE=ghcr.io/every-app/open-seo:v1.2.3
docker compose up -d
```

## Build your own image locally

If you are testing local code changes, build and run a local tag:

```bash
docker build -f deploy/docker/Dockerfile -t open-seo:local .
OPEN_SEO_IMAGE=open-seo:local docker compose up -d
```

## Common commands

- Restart service after env changes:

```bash
docker compose up -d open-seo
```

- Pull latest published image and restart:

```bash
docker compose pull && docker compose up -d
```

- Stop:

```bash
docker compose down
```

## Health and troubleshooting

Startup checks appear in `docker compose logs` before the build. Once running, `/api/health` reports configuration and database status, and `docker compose ps` reports container health. Scheduler failures appear as `[scheduler]` messages in container logs. The pinned Cloudflare Vite runtime exposes `/cdn-cgi/handler/scheduled`; the container calls it only at `127.0.0.1` using the configured `PORT`. It passes the five-minute cron expression without overriding the clock. Newer Cloudflare versions may use a different local route; the [Cron Triggers documentation](https://developers.cloudflare.com/workers/configuration/cron-triggers/#test-cron-triggers-locally) describes the local handler mechanism.

## Troubleshooting environment variables

To confirm Docker Compose is using the expected environment variables:

```bash
docker compose config
```

Check that `AUTH_MODE=local_noauth`, and that `DATAFORSEO_API_KEY` is the base64
encoded value of your DataForSEO email and API password in this format:
`email:password`.

If you changed `.env`, recreate the container so Compose reapplies it:

```bash
docker compose up -d --force-recreate open-seo
```

---
title: Self-hosting
group: Operations
description: Run Quanta Cloud on your own server with Docker, HTTPS, email, sign-in providers and backups.
---

Quanta Cloud is one program (`quanta-server`) that serves the API, the console and the sync endpoints. It stores everything in one data directory, so there is no separate database to run. The repository ships a Docker image and a `docker compose` setup with [Caddy](https://caddyserver.com) for automatic HTTPS.

## What you need

- A Linux server with Docker. 1 vCPU and 1 GB RAM is enough to start; add memory as collections grow (roughly the size of your vectors plus 30 %). Hetzner CX22 or a DigitalOcean $6 droplet work well.
- A domain or subdomain, for example `quanta.yourcompany.com`, with a DNS **A record** pointing at the server.
- Ports **80** and **443** open (Caddy needs both to get a certificate).
- Optional: an SMTP account for verification and password-reset emails (Brevo, Mailgun, Amazon SES, Postmark, or your own mail server).

## Install

On the server:

```bash
# Docker (skip if installed)
curl -fsSL https://get.docker.com | sh

git clone https://github.com/vijendramane/Quanta.git
cd Quanta/deploy
cp .env.example .env
cp quanta.example.toml quanta.toml
nano .env            # set QUANTA_DOMAIN and ACME_EMAIL at least
docker compose up -d --build
```

The first build takes a few minutes. Then open `https://<your domain>`, create an account and your first project. Check the state at any time with:

```bash
docker compose ps                  # both services should be "healthy" / "running"
docker compose logs -f quanta      # server log (JSON lines)
```

> Until SMTP is configured, verification links are written to the log. Find them with `docker compose logs quanta | grep -i verify`.

## Email

Set these in `.env` and restart with `docker compose up -d`:

```bash
QUANTA_EMAIL__MODE=smtp
QUANTA_EMAIL__FROM=Quanta <no-reply@yourcompany.com>
QUANTA_EMAIL__SMTP_URL=smtps://USER:PASSWORD@smtp.example.com:465
```

Use `smtp://…:587` for servers that use STARTTLS on port 587. URL-encode special characters in the password (`@` becomes `%40`). Ask your provider how to authorize the sender domain (SPF and DKIM records) so messages don't land in spam.

## Sign in with Google and GitHub

Both are optional. The buttons appear in the console only when a provider is configured.

**Google:** in the [Google Cloud console](https://console.cloud.google.com/apis/credentials), create an *OAuth client ID* of type *Web application*. Add the authorized redirect URI `https://<your domain>/api/auth/oauth/google/callback`.

**GitHub:** under *Settings → Developer settings → OAuth Apps → New OAuth App*, set the callback URL to `https://<your domain>/api/auth/oauth/github/callback`.

Then put the IDs and secrets in `.env`:

```bash
QUANTA_AUTH__GOOGLE__CLIENT_ID=…
QUANTA_AUTH__GOOGLE__CLIENT_SECRET=…
QUANTA_AUTH__GITHUB__CLIENT_ID=…
QUANTA_AUTH__GITHUB__CLIENT_SECRET=…
```

Sign-in through a provider only links to an existing account when the provider reports the email address as verified.

## Semantic search with your own model

The built-in embedder needs nothing extra. To add a model that understands meaning, start the optional embeddings container (it downloads `BAAI/bge-small-en-v1.5`, about 130 MB, on first start and needs about 1 GB of RAM):

```bash
docker compose --profile embeddings up -d
```

Then uncomment the `builtin` and `semantic` providers under `[embedding]` in `quanta.toml` and restart Quanta with `docker compose restart quanta`. New collections can now choose *BGE small (self-hosted)*. To use OpenAI or another hosted API instead, see [embedding providers](configuration.html#embedding-providers).

## Backups

The compose setup turns on automatic backups: every 24 hours the server writes a consistent copy of everything to `/backups/quanta-backup-YYYYMMDD-HHMMSS/` in the `quanta-backups` volume, and keeps the newest 7. The server stays online while it does this. Change the schedule in the `[backup]` section of `quanta.toml`. List them with:

```bash
docker compose exec quanta ls /backups
```

Copy backups off the server, because a backup on the same disk doesn't survive losing the disk. For example, a nightly `cron` job that copies them out and uploads them with [rclone](https://rclone.org) to any S3-compatible storage:

```bash
0 4 * * * cd /root/Quanta/deploy && rm -rf /root/quanta-backups && docker compose cp quanta:/backups /root/quanta-backups && rclone sync /root/quanta-backups remote:quanta-backups
```

**To restore** a backup (replace the name with one from the list):

```bash
cd Quanta/deploy
docker compose stop quanta
docker compose run --rm --no-deps --entrypoint sh quanta -c \
  'B=/backups/quanta-backup-20260101-030000 && rm -rf /data/collections /data/quanta.sqlite3* && cp $B/quanta.sqlite3 /data/ && cp -r $B/collections /data/'
docker compose up -d
```

To restore a backup you copied from elsewhere, first put it into the volume with `docker compose cp ./quanta-backup-20260101-030000 quanta:/backups/` (the container must exist; `docker compose up -d` creates it).

Devices whose local copy is newer than the backup notice it on their next sync and download the restored data again. The console's *Usage* and *Activity* pages go back to the backup's state too.

## Updating

```bash
cd Quanta
git pull
cd deploy
docker compose up -d --build
```

Data stays in the `quanta-data` volume. The server upgrades its database automatically on start. Take a backup before upgrading across major versions.

## Monitoring

- `GET /healthz`: the process is up. `GET /readyz`: the database is reachable. Docker uses the built-in `quanta-server healthcheck` command.
- `GET /metrics`: Prometheus metrics (requests by API and status class, open collections, uptime). Set `QUANTA_METRICS__TOKEN` and scrape with `Authorization: Bearer <token>`, or turn metrics off with `QUANTA_METRICS__ENABLED=false`.
- Logs are JSON lines on standard output. Each request has an `x-request-id` header that also appears in the log.

## Security checklist

- Keep `allow_signup = true` only if you want anyone to create accounts. For a private installation, create your account and then set `QUANTA_AUTH__ALLOW_SIGNUP=false`, or restrict sign-ups with `allowed_email_domains`.
- Secret keys (`qk_secret_…`) belong on your servers only. Apps get public keys (`qk_public_…`), which can only read.
- Keep the operating system updated and enable the firewall (`ufw allow 80,443/tcp`, plus SSH).
- Store `.env` with permissions `600`: it holds your secrets.

## Without Docker

Build a binary with `cargo build --release -p quanta-server` and the console with `npm ci && npm run build` in `apps/console`. Run it with:

```bash
QUANTA_SERVER__PUBLIC_URL=https://quanta.yourcompany.com \
QUANTA_SERVER__CONSOLE_DIR=/opt/quanta/console \
QUANTA_STORAGE__DATA_DIR=/var/lib/quanta \
QUANTA_SERVER__TRUST_PROXY_HEADERS=true \
./quanta-server serve --config /etc/quanta/quanta.toml
```

Put it behind any reverse proxy that terminates HTTPS (Caddy, nginx, Traefik), and run it with systemd so it restarts after failures. All options are in the [configuration reference](configuration.html).

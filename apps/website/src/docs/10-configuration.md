---
title: Configuration
group: Operations
description: Every server option, with defaults, and how to set it from a file or environment variables.
---

The server reads its settings, from lowest to highest priority, from:

1. built-in defaults,
2. a TOML file given with `--config` or `QUANTA_CONFIG` (the Docker setup uses `deploy/quanta.toml`),
3. environment variables named `QUANTA_<SECTION>__<KEY>`, with two underscores between levels.

So `[server] public_url` in the file is `QUANTA_SERVER__PUBLIC_URL` in the environment, and the GitHub client secret is `QUANTA_AUTH__GITHUB__CLIENT_SECRET`. Keep secrets in environment variables (the `.env` file), not in the TOML file.

Unknown option names are rejected, so a typo stops the server instead of being ignored. Check a configuration without starting the server:

```bash
quanta-server check-config --config quanta.toml          # prints it, secrets redacted
docker compose run --rm quanta check-config               # with Docker
```

`deploy/quanta.example.toml` lists every option with its default.

## server

| Option | Default | Meaning |
| --- | --- | --- |
| `bind` | `0.0.0.0:8080` | Address and port to listen on. |
| `public_url` | `http://localhost:8080` | External URL, no trailing slash. Used in email links and OAuth redirects. When it starts with `https://`, cookies are marked `Secure`. |
| `console_dir` | none | Folder with the built console. The Docker image sets `/app/console`. |
| `trust_proxy_headers` | `false` | Read client addresses from `X-Forwarded-For` / `X-Real-IP`. Turn on only behind a reverse proxy. |
| `max_body_bytes` | 16 MiB | Largest API request body. |
| `max_import_bytes` | 200 MiB | Largest file for console imports. |
| `request_timeout_secs` | `120` | Requests running longer are cancelled. |
| `docs_url` | this site's docs | Documentation link in the console. |
| `website_url` | this site | Product website linked from the console. Empty hides it. |
| `support_email` | empty | Support address shown in the console. Empty hides it. |

## storage

| Option | Default | Meaning |
| --- | --- | --- |
| `data_dir` | `./data` | Metadata database and collection files. The Docker image sets `/data`. |
| `sync_writes` | `true` | Flush writes to disk before answering, so acknowledged writes survive a power cut. |
| `checkpoint_interval_secs` | `300` | How often open collections write a snapshot and empty their write-ahead log. |
| `compact_deleted_ratio` | `0.25` | Rebuild a collection's index when this share of its records has been deleted. |
| `idle_close_secs` | `3600` | Unload collections not used for this long. They reopen on the next request. |

## auth

| Option | Default | Meaning |
| --- | --- | --- |
| `allow_signup` | `true` | Allow new accounts, by email or through Google and GitHub. Existing users can still sign in when it's off. |
| `require_email_verification` | `true` | Users must confirm their email before creating projects. |
| `password_min_length` | `10` | Minimum 8. |
| `session_ttl_hours` | `720` | Console sessions last this long (30 days). |
| `allowed_email_domains` | `[]` | Only these domains may sign up, for example `["mycompany.com"]`. Empty allows all. |
| `google.client_id`, `google.client_secret` | none | Enables *Continue with Google*. |
| `github.client_id`, `github.client_secret` | none | Enables *Continue with GitHub*. |

## email

| Option | Default | Meaning |
| --- | --- | --- |
| `mode` | `log` | `log` writes emails to the server log; `smtp` sends them. |
| `from` | `Quanta <no-reply@localhost>` | Sender address. |
| `smtp_url` | none | `smtps://user:pass@host:465` (TLS) or `smtp://user:pass@host:587` (STARTTLS). |

## limits

Limits apply to every project. Requests over a limit get `413 limit_exceeded` (sizes and counts) or `429 rate_limited` with a `Retry-After` header.

| Option | Default |
| --- | --- |
| `max_projects_per_user` | `10` |
| `max_collections_per_project` | `25` |
| `max_records_per_collection` | `2000000` |
| `max_storage_bytes_per_project` | 10 GiB |
| `max_keys_per_project` | `50` |
| `max_batch_records` | `1000` records per upsert or delete call |
| `max_k` | `1000` results per search |
| `max_dimension` | `4096` |
| `max_text_bytes` | 32 KiB of text per record or query |
| `max_metadata_bytes` | 64 KiB of metadata JSON per record |
| `api_requests_per_minute` | `1200` per API key |
| `auth_requests_per_minute` | `20` sign-in, sign-up and reset attempts per client address |

## sync

| Option | Default | Meaning |
| --- | --- | --- |
| `max_changes_per_page` | `500` | Changes per `/changes` response. The SDK fetches pages until it's up to date. |
| `tombstone_retention_days` | `30` | How long deletions are remembered. A device offline for longer downloads a fresh snapshot instead of the changes. |

## log and metrics

| Option | Default | Meaning |
| --- | --- | --- |
| `log.format` | `pretty` (`json` in Docker) | `json` for log collectors, `pretty` for reading in a terminal. |
| `log.level` | `info,tower_http=info` | A filter such as `debug` or `quanta_server=debug,tower_http=warn`. |
| `metrics.enabled` | `true` | Serve Prometheus metrics at `/metrics`. |
| `metrics.token` | none | Require `Authorization: Bearer <token>` for `/metrics`. |

## backup

| Option | Default | Meaning |
| --- | --- | --- |
| `dir` | none (off) | Folder for automatic backups. The Docker setup sets `/backups`. |
| `interval_hours` | `24` | Time between backups. |
| `keep` | `7` | Number of backups kept; older ones are deleted. |

Backups are taken while the server runs, without pausing it. See [backups](self-hosting.html#backups) for restoring. For a stopped server, `quanta-server backup --out DIR` writes the same kind of backup.

## Embedding providers

Providers turn text into vectors. Collections choose one by name when they're created. `embedding.default_provider` (default `builtin`) is used when a collection asks for `"default"`.

Listing `[[embedding.providers]]` in the file **replaces** the built-in list, so include `builtin` again if you still want it:

```toml
[embedding]
default_provider = "builtin"

[[embedding.providers]]
name = "builtin"
kind = "hash"
dimensions = 512

[[embedding.providers]]
name = "openai-small"
kind = "openai"
label = "OpenAI text-embedding-3-small"
base_url = "https://api.openai.com/v1"
model = "text-embedding-3-small"
dimensions = 1536
api_key_env = "OPENAI_API_KEY"   # the key itself goes in .env
```

| Option | Meaning |
| --- | --- |
| `name` | Identifier collections use. Don't rename a provider that collections already use. |
| `kind` | `hash` (built-in, runs on devices) or `openai` (any OpenAI-compatible `/embeddings` API). |
| `dimensions` | Vector size the model produces. |
| `label` | Description shown in the console. |
| `base_url` | API base ending in `/v1`; `/embeddings` is appended. |
| `model` | Model name sent to the API. |
| `api_key_env` | Name of the environment variable that holds the API key (preferred), or `api_key` for the key itself. |
| `send_dimensions` | Send `dimensions` in requests, for models with adjustable output size. |
| `batch_size` | Texts per API call (default `64`). |
| `timeout_secs` | Per call (default `30`). |
| `query_prefix`, `document_prefix` | Text placed before queries or stored documents. Models such as BGE and E5 expect an instruction here. |

Works with OpenAI, Azure OpenAI, Together, Mistral, Jina, Ollama (`http://host:11434/v1`), Hugging Face Text Embeddings Inference, Infinity and vLLM. When a provider fails, writes and searches that need it return `502 embedding_failed` and the rest of the server keeps working.

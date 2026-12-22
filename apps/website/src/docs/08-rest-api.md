---
title: REST API
group: Reference
description: Every endpoint of the Quanta Cloud API, for any language.
---

Base URL: `{{apiUrl}}`. Send your key as `Authorization: Bearer <key>` (or `X-API-Key: <key>`). Bodies are JSON.

## Errors

Errors use HTTP status codes with a JSON body:

```json
{ "error": { "code": "limit_exceeded", "message": "this collection already has 2000000 records (the limit)" } }
```

| Status | `code` | When |
| --- | --- | --- |
| 400 | `invalid_request` | Malformed input; the message says what to fix |
| 401 | `unauthorized` | Missing, unknown or revoked key |
| 403 | `forbidden` | Key not allowed: a write with a publishable key, a collection outside its scope, an origin not allowed |
| 404 | `not_found` | Unknown collection or record |
| 409 | `conflict` | Collection name already used |
| 413 | `limit_exceeded` | Plan limit or batch size exceeded |
| 429 | `rate_limited` | Too many requests; wait `Retry-After` seconds |
| 502 | `embedding_failed` | The embedding model didn't answer; safe to retry |

## Key

### `GET /v1/me`

```json
{ "project": { "id": "prj_…", "name": "Shop" }, "key": { "id": "key_…", "kind": "publishable", "collections": null } }
```

## Collections

### `GET /v1/collections`

Collections this key can read: `{ "collections": [ { "name", "description", "dimension", "metric", "embedding", "record_count", "seq", … } ] }`

### `POST /v1/collections` (secret)

```json
{ "name": "products", "description": "Shop catalogue", "embedding": "default" }
```

- `embedding`: a provider name, `"default"`, or `"none"` (then also `"dimension"` and optionally `"metric"`: `cosine`, `dot`, `l2`)
- `index` (optional): `{ "m": 16, "ef_construction": 200, "ef_search": 128, "compression": true }`

Returns `201` with the collection.

### `GET /v1/collections/{name}` · `DELETE /v1/collections/{name}` (secret)

## Records

### `POST /v1/collections/{name}/records` (secret)

Add or replace up to 1,000 records (server setting).

```json
{
  "records": [
    { "id": "sku-1", "text": "Waterproof hiking boots", "metadata": { "price": 129 } },
    { "id": "img-9", "vector": [0.1, 0.2, 0.3], "metadata": { "album": "trip" } }
  ],
  "store_text": true
}
```

Returns `{ "upserted": 2, "seq": 1042 }`. A batch is all-or-nothing: if one record is invalid, nothing is written and the error names the record.

### `POST /v1/collections/{name}/records/delete` (secret)

`{ "ids": ["sku-1", "sku-2"] }` → `{ "deleted": 2, "seq": 1043 }`

### `GET /v1/collections/{name}/records/{id}?include_vector=true`

`{ "id": "sku-1", "metadata": { … }, "vector": [ … ] }`

### `DELETE /v1/collections/{name}/records/{id}` (secret)

## Search

### `POST /v1/collections/{name}/search`

```json
{ "text": "boots for wet hikes", "k": 10, "filter": { "in_stock": true } }
```

| Field | Default | |
| --- | --- | --- |
| `text` or `vector` | – | The query |
| `k` | 10 | Number of results (max 1,000) |
| `filter` | – | See [filters](filters.html) |
| `ef` | collection setting | Search breadth |
| `exact` | by size | Compare against every record. Default: on up to about 20,000 records (at 512 dimensions) unless `ef` is given, off above |
| `include_metadata` | `true` | |
| `include_vectors` | `false` | |

```json
{ "results": [ { "id": "sku-1", "distance": 0.45, "score": 0.55, "metadata": { … } } ], "took_ms": 0.42 }
```

### `POST /v1/collections/{name}/embed`

`{ "texts": ["…"], "purpose": "query", "encoding": "float" }` → `{ "embeddings": [[…]], "embedding": { "provider", "model", "dimensions", … } }`

`purpose: "document"` needs a secret key. `encoding: "base64"` returns little-endian float32 vectors as base64.

## Sync endpoints (for devices)

These are what the SDK uses. They're documented for custom clients.

### `GET /v1/collections/{name}/snapshot`

The whole collection as a binary `.qdb` image (`application/vnd.quanta.qdb`). Response headers:

- `ETag`: send it back as `If-None-Match` to get `304 Not Modified` when nothing changed
- `x-quanta-seq`: the sequence number this image contains; continue syncing from here
- `x-quanta-embedding`: JSON with `provider`, `kind`, `model`, `dimensions`, `on_device` and optionally `query_prefix`

### `GET /v1/collections/{name}/changes?since={seq}&limit={n}`

```json
{
  "reset": false, "since": 1040, "next": 1043, "latest": 1043, "has_more": false,
  "upserts": [ { "id": "sku-1", "vector": "<base64 little-endian f32>", "metadata": { … } } ],
  "deletes": [ "sku-2" ]
}
```

Apply `upserts` and `deletes`, then call again with `since = next` while `has_more` is true. If `reset` is `true`, download a new snapshot.

## Limits and rate limiting

Each key may make a configured number of requests per minute (1,200 by default). Responses over the limit are `429` with `Retry-After`.

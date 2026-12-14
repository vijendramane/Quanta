---
title: How Quanta works
nav: How it works
group: Concepts
description: Accounts, projects, collections and keys, and how one master copy reaches every device.
---

## The big picture

<div class="flow">
  <div class="card"><span class="tag" style="background:var(--warn-soft);color:var(--warn)">secret key</span><h3>Your backend</h3><p>Writes records: products, articles, documents.</p></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="card"><span class="tag" style="background:var(--accent-soft);color:var(--accent-text)">Quanta Cloud</span><h3>Master copy</h3><p>One indexed, versioned copy per collection.</p></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="card"><span class="tag" style="background:var(--good-soft);color:var(--good)">publishable key</span><h3>Your apps</h3><p>Sync a copy and search it on the device: phones, browsers, PWAs.</p></div>
</div>

When a business uses Quanta:

1. **The business has an account** in the console, where it manages its data, keys and usage.
2. **Each app is a project.** A project holds collections, API keys, usage and an audit log. Projects are fully separated from each other.
3. **Each kind of searchable thing is a collection**, such as `products`, `help-articles` or `stores`. On the server every collection is its own database file with its own index.
4. **The backend writes** to collections with a **secret key**. When the shop changes a price or adds a product, its server sends that change to Quanta. You can also import files in the console.
5. **The apps read** with a **publishable key**. The app on each phone downloads the collection once and from then on fetches only the changes.

So there is **one master copy** in Quanta Cloud and **many synced copies**, one per installed app. The business doesn't run any database itself, and its users don't need accounts with Quanta.

## Keys

| | Secret key `qk_secret_…` | Publishable key `qk_public_…` |
| --- | --- | --- |
| Where | Your servers only (an environment variable) | Inside apps and web pages |
| Can | Create and delete collections, write and delete records, search, embed | Sync, search, read records |
| Limits | Optionally only some collections | Optionally only some collections and some website origins |

The full key is shown once, when it's created. Quanta stores only a hash. If a key leaks, revoke it in the console and create a new one.

> Anything in a collection that a publishable key can read can end up on users' devices. Don't put secrets in those collections. For per-user private data, use server-side search with the secret key.

## How sync works

Every change to a collection gets an increasing **sequence number** (`seq`).

1. **First launch.** The SDK downloads a **snapshot**, a compact binary image of the whole collection, together with its `seq`. It stores both on the device (IndexedDB in browsers).
2. **Later.** The SDK asks *"what changed since seq N?"* (`GET /changes?since=N`). The server returns only the records that were added, updated or deleted since then, in pages.
3. **When.** About every 60 seconds while the app is open, when the device comes back online, when the app returns to the foreground, and whenever you call `sync()`.
4. **Long absence.** If a device was away so long that the server no longer remembers some deletions (30 days by default), or the collection was rebuilt, the server says `reset` and the SDK downloads a fresh snapshot.

Searches never wait for sync. They always use the local copy, and changes are applied as they arrive.

## What happens offline

| Situation | Result |
| --- | --- |
| App opens offline, collection synced before | Opens instantly; search works fully |
| App opens offline for the very first time | `sync()` fails with `network_error`; show a "connect once to download" message |
| Text query, built-in embedding | Works offline: the query is embedded on the device |
| Text query, server-side model | Works for queries already searched (cached); new ones fail with code `offline` until the connection returns |
| Back online | The next sync downloads only the changes |

## Search: vectors and filters

Each record has an **id**, a **vector** (computed from its text, or supplied by you) and optional **metadata** (JSON). A search finds the records whose vectors are closest to the query's vector. With a **filter**, only records whose metadata matches are considered. Results come back with a `score` (1 = identical for cosine similarity) and their metadata.

Indexes use **HNSW** graphs for speed. Once a collection is large enough, vectors are compressed with **product quantization** (8–32× smaller), so big catalogues still fit on phones.

## Limits

Each project has limits on collections, records, storage and request rate. The console shows them under **Settings → Plan**. Searches on devices are never counted or limited.

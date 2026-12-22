---
title: Quanta documentation
nav: Introduction
group: Get started
description: Quanta gives your app fast, private, offline-capable search by keeping a copy of your data on every device.
---

## What Quanta is

Quanta is a **vector database built for apps**. Your searchable data, such as products, help articles or documents, is turned into a small search index. Each app installed on a phone, or running in a browser, keeps an up-to-date copy and searches it **on the device**.

There are two ways to deliver that index, and your app's code is the same for both:

- **No server (free).** Build the index in [Quanta Studio]({{base}}studio.html) or with the [command-line builder](static-bundles.html), and host the files anywhere: GitHub Pages, Netlify, your own website. [Start here](no-server.html).
- **Quanta Cloud.** A server you run (open source) that stores collections, accepts writes from your backend, and pushes changes to devices in seconds. [Quickstart](quickstart.html).

- **Fast.** A search takes a few milliseconds because nothing travels over the network.
- **Offline.** Search keeps working without a connection.
- **Private.** What users type never leaves their device.
- **Forgiving.** Word order and word endings don't matter, small typos usually still match, and Quanta Cloud can use a [semantic model](embeddings.html) to match synonyms too. You can filter on price, stock, category and more.

## The pieces

| Piece | What it does | Who uses it |
| --- | --- | --- |
| **Studio** | Builds a search index from a CSV or JSON file in your browser; no server | You |
| **Search widget** | `<quanta-search>`: a complete search box in one tag | Any website |
| **Console** | Web dashboard: projects, collections, CSV import, API keys, usage | You (team accounts are on the roadmap) |
| **Quanta Cloud API** | Stores collections, turns text into vectors, serves sync to devices | Your backend |
| **SDK** (`quanta-search`) | Syncs collections to the device and searches them locally | Your web and mobile apps |
| **Quanta engine** | The open-source vector index (HNSW + product quantization) underneath | Runs in the cloud and on every device |

## Where to start

1. [Quickstart (no server)](no-server.html): live search on your site in a few minutes, free.
1. [Quickstart with Quanta Cloud](quickstart.html): instant updates and private collections from your own server.
2. [How Quanta works](how-it-works.html): projects, collections, keys, and how sync reaches every device.
3. [Mobile apps](mobile-apps.html): Android and iOS, offline behaviour and updates.
4. [JavaScript SDK](javascript-sdk.html) and [REST API](rest-api.html) references.
5. [Self-hosting](self-hosting.html): run the whole platform on your own server.

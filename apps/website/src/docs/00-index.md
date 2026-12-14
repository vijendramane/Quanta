---
title: Quanta documentation
nav: Introduction
group: Get started
description: Quanta gives your app fast, private, offline-capable search by keeping a copy of your data on every device.
---

## What Quanta is

Quanta is a **vector database built for apps**. You keep your searchable data, such as products, help articles or documents, in **Quanta Cloud**. Each app installed on a phone, or running in a browser, keeps an up-to-date copy and searches it **on the device**.

- **Fast.** A search takes a few milliseconds because nothing travels over the network.
- **Offline.** Search keeps working without a connection.
- **Private.** What users type never leaves their device.
- **Smart.** Results match meaning, not only exact words, and you can filter on price, stock, category and more.

## The pieces

| Piece | What it does | Who uses it |
| --- | --- | --- |
| **Console** | Web dashboard: projects, collections, CSV import, API keys, usage | You (team accounts are on the roadmap) |
| **Quanta Cloud API** | Stores collections, turns text into vectors, serves sync to devices | Your backend |
| **SDK** (`quanta-sdk`) | Syncs collections to the device and searches them locally | Your web and mobile apps |
| **Quanta engine** | The open-source vector index (HNSW + product quantization) underneath | Runs in the cloud and on every device |

## Where to start

1. [Quickstart](quickstart.html): from sign-up to searching in your app in about ten minutes.
2. [How Quanta works](how-it-works.html): projects, collections, keys, and how sync reaches every device.
3. [Mobile apps](mobile-apps.html): Android and iOS, offline behaviour and updates.
4. [JavaScript SDK](javascript-sdk.html) and [REST API](rest-api.html) references.
5. [Self-hosting](self-hosting.html): run the whole platform on your own server.

---
title: Quickstart with Quanta Cloud
nav: Quickstart (Cloud)
group: Get started
description: Create a project in Quanta Cloud, add data, and sync it to your app. For the no-server setup, see the no-server quickstart.
---

<div class="callout">No server? You don't need one. The <a href="no-server.html">no-server quickstart</a> gets search onto your site in minutes, for free. Use Quanta Cloud when you need instant updates, private collections or server-side models.</div>

## 1. Create an account and a project

Sign up in your Quanta Cloud console (your own, [self-hosted](self-hosting.html) for free, or the hosted one when available) and confirm your email address. Then create a **project**. Use one project per app or website, for example "Shop app".

## 2. Create a collection

Open **Collections → New collection** and name it, for example `products`. Then pick an embedding. The embedding turns text into vectors:

- **Built-in** (default) matches words and phrases. It runs on the device too, so text search works completely offline.
- **Semantic model** (when your server offers one) understands meaning ("boots for wet hikes" also finds "waterproof hiking shoes"). New queries are embedded by the server, so they need a connection; queries already searched are cached on the device.
- **Bring your own vectors** if you already have embeddings from OpenAI, Cohere, CLIP or similar.

## 3. Add data

**From the console.** Open the collection's **Import** tab and drop a CSV, JSON or JSON Lines file. Choose:

- the **id** column (rows with the same id are updated, not duplicated),
- the **text to search** (for example `name` and `description`),
- which columns to keep as **metadata** for filters and display.

You can try it with [this sample CSV]({{githubUrl}}/blob/main/examples/data/products.csv).

**From your backend**, with a **secret key** (create one under **API keys**):

```bash
curl {{apiUrl}}/v1/collections/products/records \
  -H "Authorization: Bearer $QUANTA_SECRET_KEY" \
  -H "Content-Type: application/json" \
  -d '{"records": [
        {"id": "sku-1", "text": "Waterproof hiking boots", "metadata": {"price": 129, "in_stock": true}},
        {"id": "sku-2", "text": "Trail running shoes",     "metadata": {"price": 89,  "in_stock": true}}
      ]}'
```

## 4. Test a search

Open the **Search playground** tab, type a query, and optionally add a filter such as `{"in_stock": true}`.

## 5. Search from your app

Create a **publishable key**. It's read-only, so it's safe to ship inside apps. Then install the SDK:

```bash
npm install {{sdkUrl}}
```

```ts
import { Quanta } from "quanta-search";

const quanta = new Quanta({ apiKey: "qk_public_…", baseUrl: "{{apiUrl}}" });

// First launch downloads the collection; later launches open it instantly
// and refresh it in the background.
const products = await quanta.sync("products");

const { results } = await products.search({
  text: "boots for wet hikes",
  k: 10,
  filter: { in_stock: true },
});

for (const r of results) console.log(r.id, r.score, r.metadata);
```

That's it. Change a record from your backend and every app picks up the change at its next sync, usually within a minute.

## Next steps

- [How Quanta works](how-it-works.html): keys, sync, and what happens offline.
- [Mobile apps](mobile-apps.html): Android and iOS.
- [Filters](filters.html): every operator.

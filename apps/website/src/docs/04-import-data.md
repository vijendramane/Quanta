---
title: Importing data
group: Guides
description: Load CSV, JSON or JSON Lines files in the console, or write records from your backend.
---

## In the console

Open a collection, go to the **Import** tab, and drop a file:

| Format | Shape |
| --- | --- |
| CSV | First row is the header. Values like `42`, `4.5`, `true` become numbers and booleans; codes with leading zeros like `007` stay text. |
| JSON | An array of objects: `[{"id": "a", "title": "…"}, …]` |
| JSON Lines | One object per line (`.jsonl` or `.ndjson`) |

Then choose:

- **Id column.** Rows with an id that already exists **replace** that record, so you can re-import a full catalogue every night. Without an id column, ids are generated.
- **Text to search.** One or more columns. Several are joined, for example `name. description`.
- **Vector column** (bring-your-own-vector collections), as JSON arrays or comma-separated numbers.
- **Metadata columns** to keep for filters and display.

Imports run in the background with a progress bar. Rows that fail, for example rows with empty text, are skipped and counted, and the first error is shown. The maximum file size is set by the server (200 MB by default).

## From your backend

Write in batches with a secret key. Up to 1,000 records per request by default; the SDK splits larger arrays for you.

```ts
import { Quanta } from "quanta-search";
const quanta = new Quanta({ apiKey: process.env.QUANTA_SECRET_KEY!, baseUrl: "{{apiUrl}}" });

const rows = await db.query("SELECT id, name, description, price, stock FROM products");
await quanta.collection("products").upsert(
  rows.map((p) => ({
    id: String(p.id),
    text: `${p.name}. ${p.description}`,
    metadata: { name: p.name, price: p.price, in_stock: p.stock > 0 },
  })),
);
```

Keep Quanta in step with your database:

- **On change:** call `upsert` or `delete` when a product is saved or removed (in your admin panel's save handler, or a database trigger or queue consumer).
- **Nightly:** re-upsert everything to correct any drift. It's idempotent.

By default the text is also stored in the record's metadata under `text`, so apps can display it. Pass `{ storeText: false }` (`"store_text": false` in REST) to skip that, for example when you keep the display fields in other metadata.

## Ids and limits

- Ids: any non-empty text up to 4 KB (for example a SKU, a slug or a UUID).
- Text: up to 32 KB per record. Metadata: up to 64 KB of JSON per record.
- Records per collection, collections per project and storage are limited per plan. See the project's **Settings → Plan**.

---
title: Quickstart (no server)
nav: Quickstart (no server)
group: Get started
description: Add instant, offline AI search to any website or app with no server, no account and no cost. Build it in Quanta Studio, host the files free, paste one tag.
---

You don't need a server, a database or an account to use Quanta. Your search is a small folder of files. Any website can host them, including free hosts such as GitHub Pages and Netlify. Each visitor's browser downloads the files once and then searches on their device in about a millisecond, even offline.

<div class="callout"><b>What you need:</b> a spreadsheet (CSV) or a JSON file with your content, and somewhere to put two files. That's all.</div>

## 1. Build your search in Quanta Studio

Open **[Quanta Studio]({{base}}studio.html)**. It runs entirely in your browser: your data is never uploaded.

1. **Add data.** Drop in a CSV or JSON file, paste it, or start from a sample. The first row of a CSV holds the column names.
2. **Choose fields.** Tick the columns people search in (for example *name* and *description*). Then pick which column is the **title**, the **description**, the **chips** (a category), the **badge** (such as a price) and the **link**. Studio suggests all of these for you.
3. **Try it.** You get the exact search box your visitors will see. Type what your visitors would type. Word order, endings and small typos are forgiven; synonyms are not (“sofa” won't find “couch”), so add a column with alternative words if your visitors use them.
4. **Publish.** Click **Download search (.zip)**.

The zip holds:

```text
search/
  quanta.json              which searches exist and their current version
  products.6d3ccb41.qdb    the search index (named after its content)
index.html                 a ready-made search page
README.txt
```

## 2. Host the files (free)

Pick one:

| Host | Steps | Cost |
| --- | --- | --- |
| **GitHub Pages** | New repository → *Add file → Upload files* → drop in the unzipped files → *Settings → Pages* → branch `main` | Free |
| **Netlify Drop** | Drag the unzipped folder onto app.netlify.com/drop | Free |
| **Cloudflare Pages** | *Create → Pages → Upload assets* | Free |
| **Your own website** | Upload the `search` folder next to your pages (WordPress, Shopify, any host, S3, CDN) | What you already pay |

Open `https://<your-site>/index.html` and search. Done.

## 3. Put the search box on your pages

Add two lines where you want the search box to appear:

```html
<script type="module" src="{{siteUrl}}/assets/quanta-search.js"></script>
<quanta-search src="search/" collection="products" placeholder="Search products"></quanta-search>
```

`src` is the folder that holds `quanta.json`, relative to the page or as a full URL. The box styles itself, follows light and dark mode, shows category chips, and works offline after the first visit. To change its look or react when someone picks a result, see [the search widget](embed.html).

Prefer your own UI? Use the SDK (`npm install {{sdkUrl}}`):

```js
import { Quanta } from "quanta-search";

const products = await Quanta.static("/search/").sync("products");
const { results } = await products.search({ text: "boots for wet weather", k: 5 });
```

## 4. Update your data

Open the project again from **Your projects** in Studio (it is kept in your browser), make changes, rebuild and upload the new files over the old ones. Visitors' devices check `quanta.json` when they open your site, notice the new version and download it once. There is nothing to restart or invalidate.

To rebuild automatically whenever a CSV in your repository changes, use the [command-line builder](static-bundles.html#build-from-the-command-line).

## When to use Quanta Cloud instead

The no-server setup fits catalogues, help centers, docs, menus, directories and other content that changes up to a few times a day, up to roughly 20,000 items ([sizes](static-bundles.html#hosting-notes)). Choose [Quanta Cloud](quickstart.html) when you need:

- **Changes in seconds** pushed to every device, from your backend or an admin.
- **Downloads of only what changed** for very large or fast-changing collections.
- **Private collections** that only signed-in users or specific apps can read.
- **Semantic models** that understand synonyms, such as OpenAI embeddings.

Both use the same engine and SDK, so you can start without a server and move later without changing your app's search code.

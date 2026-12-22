---
title: Search widget
nav: Search widget
group: Reference
description: <quanta-search> adds a complete, offline-capable AI search box to any web page with one tag. Attributes, styling, events and framework use.
---

`<quanta-search>` is a complete search box in one tag: input, category chips, results with highlights, keyboard navigation, offline support and automatic updates. It works on any page, including plain HTML, WordPress, Shopify, Webflow, React, Vue, Svelte and Angular.

## Try it

This box is searching the sample catalogue hosted on this website ([`quanta.json`]({{base}}assets/bundles/demo/quanta.json)):

<div class="embed-demo"><quanta-search src="{{base}}assets/bundles/demo/" collection="products" placeholder="Try “waterproof jacket for rain” or “boots for wet hikes”"></quanta-search></div>
<script type="module" src="{{base}}assets/quanta-search.js"></script>

## Add it to a page

```html
<script type="module" src="{{siteUrl}}/assets/quanta-search.js"></script>

<quanta-search src="/search/" collection="products" placeholder="Search products"></quanta-search>
```

Using a bundler, install the package (`npm install {{sdkUrl}}`), then:

```js
import "quanta-search/element"; // registers <quanta-search> once
```

**Vite** (its dev server moves packages away from their WebAssembly file) needs one setting. Production builds work either way:

```js
// vite.config.js
export default { optimizeDeps: { exclude: ["quanta-search"] } };
```

## Attributes

| Attribute | Default | What it does |
| --- | --- | --- |
| `src` | *(required)* | Folder holding `quanta.json` (or the URL of the file itself). Relative URLs resolve against the page. |
| `collection` | first in the bundle | Which collection to search. Without it, an offline start opens the collection used last time. |
| `placeholder` | `Search…` | Placeholder text. |
| `k` | `8` | Number of results (1 to 50). |
| `filter` | none | Always-on filter as JSON, for example `'{"in_stock": true}'` or `'{"price": {"$lte": 100}}'`. See [filters](filters.html). |
| `theme` | `auto` | `light`, `dark` or `auto` (follows the device). |
| `facets` | on | `off` hides the category chips. |
| `currency` | from the bundle | Shows the badge as money: `USD`, `EUR`, `INR`… |
| `min-score` | automatic | Hide matches weaker than this (0 to 1). By default the box hides weak results that share no words with the query; `0` shows the nearest records whatever they are. |
| `autofocus` | off | Focus the box when the page opens. |

Which fields appear as title, description, chips, badge, image and link comes from the bundle (chosen in Studio, or `display` in the [builder](static-bundles.html)).

## Spelling

A misspelled word is replaced by the closest word in your data (“jackt” finds jackets, “ete” finds “été”), and the status line says so. This works for collections up to 20,000 records that use the built-in model. The SDK's `search()` does not change the query.

## Styling

The widget draws inside its own shadow DOM, so your site's CSS can't break it. Change its look with CSS variables:

```css
quanta-search {
  --qs-accent: #e11d48;   /* highlights, chips, focus ring */
  --qs-radius: 8px;
  --qs-font: "Inter", sans-serif;
  --qs-bg: #fff;          /* input and result cards */
  --qs-panel: #f8fafc;    /* hovered result */
  --qs-ink: #0f172a;      /* text */
  --qs-muted: #64748b;    /* secondary text */
  --qs-line: #e2e8f0;     /* borders */
}
```

For deeper changes, style its parts: `quanta-search::part(input)`, `::part(box)`, `::part(result)`, `::part(results)`, `::part(chips)` and `::part(status)`.

## Events

| Event | `detail` | When |
| --- | --- | --- |
| `quanta-ready` | `{ size, version }` | The collection is on the device and searchable. |
| `quanta-results` | `{ query, results, tookMs }` | After each search. |
| `quanta-select` | `{ id, metadata, score }` | A result was clicked or chosen with Enter. Call `event.preventDefault()` to stop the link from opening. |
| `quanta-error` | `{ error }` | Loading or searching failed (for example: offline on the very first visit). |

```js
document.querySelector("quanta-search").addEventListener("quanta-select", (e) => {
  e.preventDefault();
  openProductSheet(e.detail.id);
});
```

## JavaScript properties

| Property | What it does |
| --- | --- |
| `value` | Read or set the query. Setting it runs a search. |
| `collection` | The underlying [synced collection](javascript-sdk.html), once ready: `size`, `version`, `search()`, `get()`. Setting it to a name is the same as setting the attribute. |
| `filter` | The always-on filter, as an object or JSON text. |
| `refresh()` | Check for a newer version now (it also checks on page load, every minute, and when the device comes back online). |

## In frameworks

**React** (React 19 passes attributes and events to custom elements):

```jsx
import "quanta-search/element";

export function Search() {
  return <quanta-search src="/search/" collection="products" placeholder="Search" />;
}
```

**Vue**: tell the compiler it's a custom element (`compilerOptions.isCustomElement: (tag) => tag.startsWith("quanta-")`), then use `<quanta-search src="/search/" collection="products" />`.

**Next.js**: import `quanta-search/element` inside a client component (`"use client"`).

## Offline and updates

On the first visit the widget downloads the collection ([how big?](static-bundles.html#hosting-notes)) and keeps it in the browser's IndexedDB. From then on it opens from that copy and searches with no connection. To open the *page itself* with no connection, your site also needs a service worker, as every installable web app has. When you publish a new version, it notices on the next visit, downloads it once in the background, and updates the results without a reload.

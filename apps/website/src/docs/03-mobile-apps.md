---
title: Mobile apps
group: Guides
description: Use Quanta in Android and iOS apps, with offline search and background updates.
---

## Today: hybrid apps (Capacitor, Ionic, Cordova) and PWAs

The JavaScript SDK runs anywhere WebAssembly and IndexedDB are available. That covers:

- **Progressive web apps** that people install from the browser to their home screen,
- **Capacitor / Ionic / Cordova** apps published to Google Play and the App Store,
- **Electron** and other desktop shells.

Your code is the same as on the web:

```ts
import { Quanta } from "quanta-search";

const quanta = new Quanta({ apiKey: "qk_public_…", baseUrl: "{{apiUrl}}" });
const products = await quanta.sync("products");

products.on("change", (r) => refreshUi());              // new data arrived
products.on("error", (e) => showOfflineBadge(e.retryable));

const { results } = await products.search({ text: query, k: 20 });
```

The collection is saved in the app's IndexedDB, so it survives restarts and opens instantly, even with no connection.

### Capacitor checklist

1. `npm install {{sdkUrl}}` in your web app and build it as usual (Vite, Angular, React).
2. Run `npx cap sync`. The `.wasm` file is bundled with your web assets.
3. If you set a Content-Security-Policy, allow `'wasm-unsafe-eval'` in `script-src` and your Quanta URL in `connect-src`.
4. Use a **publishable key** with no allowed-origins restriction. Native WebViews use origins like `capacitor://localhost` and `https://localhost`. Restricting the key to specific collections is a good idea.

## First launch and storage

- The first launch needs a connection, to download the collection. Show a friendly message if `quanta.sync()` rejects with `network_error`.
- A collection of 10,000 products with the built-in 512-dimension embedding is a few megabytes. With compression (product quantization, on by default for large collections) vectors shrink 8–32×.
- To free space, for example on logout, call `await products.clear()`.

## Updates

While the app is open, the SDK checks for changes about every minute, when the device reconnects, and when the app comes back to the foreground. Each check downloads only the changes. Call `products.sync()` yourself for pull-to-refresh.

## Native Kotlin, Swift, React Native and Flutter

Native SDKs are on the roadmap. They will use the same API and sync protocol. Until then:

- **React Native, Flutter, native apps:** call the [REST API](rest-api.html) for cloud search (`POST /v1/collections/{name}/search`) with a publishable key. Search then needs a connection.
- Or embed a WebView running the JavaScript SDK for fully offline search.

The sync protocol is documented in the [REST API reference](rest-api.html#sync-endpoints-for-devices) if you want to build your own client.

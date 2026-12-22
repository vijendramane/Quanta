---
title: Embeddings
group: Guides
description: How text becomes vectors, and how to choose between the built-in embedder, a semantic model, or your own vectors.
---

Every collection has an **embedding** setting, chosen when it's created. It can't be changed later; create a new collection and re-import instead.

## Built-in (`builtin`)

- Feature hashing of words and word pairs into 512 dimensions.
- **Runs on the device**, so text search works completely offline.
- Matches shared words and phrases ("waterproof boots" finds "Waterproof leather hiking boots"). It doesn't know synonyms ("sneakers" won't find "trainers").
- Works best in languages that put spaces between words. Accents count (“ete” won't find “été”; the search widget corrects this), and Chinese, Japanese and Thai match poorly: use a semantic model for those.
- Common stop words ("the", "and", "for") are ignored. A query with only stop words returns no results.

A good default for catalogues and help centers where users type words that appear in the data.

## Semantic models

Self-hosted servers can add models that understand meaning, through any **OpenAI-compatible embeddings API**: OpenAI, Azure OpenAI, Together, Mistral, or an open-source model on your own hardware via Hugging Face Text Embeddings Inference (TEI). Administrators list them in the [configuration](configuration.html#embedding-providers). They then appear in the console when you create a collection.

- Records are embedded on the server when you write them.
- **Queries** from the SDK are embedded by the server (`POST /embed`), and the SDK caches them. New queries need a connection. Pass your own on-device model with the `embed` option to work fully offline:

```ts
const articles = await quanta.sync("articles", {
  embed: (text) => myOnDeviceModel.embed(text), // must produce the same vectors as the server's model
});
```

## Bring your own vectors (`none`)

Create the collection with `"embedding": "none"`, a `dimension` and a `metric` (`cosine`, `dot` or `l2`). Send `vector` instead of `text` when writing, and search with `vector`. Use this when you already compute embeddings, including for images or audio.

```ts
await quanta.createCollection({ name: "photos", embedding: "none", dimension: 512, metric: "cosine" });
await quanta.collection("photos").upsert([{ id: "p1", vector: clipEmbedding, metadata: { album: "Goa" } }]);
const { results } = await photos.search({ vector: queryEmbedding, k: 20 });
```

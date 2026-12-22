// Code samples shown in the console, filled in with the project's real values.

export function appSnippets(base: string, collection: string, key = "qk_public_…") {
  return [
    {
      label: "Web / PWA",
      code: `// npm install https://vijendramane.github.io/Quanta/assets/sdk/quanta-search-0.2.0.tgz
import { Quanta } from "quanta-search";

const quanta = new Quanta({
  apiKey: "${key}",            // publishable key: safe in apps
  baseUrl: "${base}",
});

// Downloads once, then only changes. Works offline.
const ${ident(collection)} = await quanta.sync("${collection}");

const { results } = await ${ident(collection)}.search({
  text: "what the user typed",
  k: 10,
});`,
    },
    {
      label: "Mobile (Capacitor / Ionic)",
      code: `// Same code as the web: the SDK stores data in the
// app's IndexedDB and searches on the phone, offline.
import { Quanta } from "quanta-search";

const quanta = new Quanta({ apiKey: "${key}", baseUrl: "${base}" });
const ${ident(collection)} = await quanta.sync("${collection}");

${ident(collection)}.on("change", (r) => console.log("updated", r.upserted));
const { results } = await ${ident(collection)}.search({ text: query, k: 10 });`,
    },
    {
      label: "cURL",
      code: `curl ${base}/v1/collections/${collection}/search \\
  -H "Authorization: Bearer ${key}" \\
  -H "Content-Type: application/json" \\
  -d '{"text": "what the user typed", "k": 5}'`,
    },
  ];
}

export function backendSnippets(base: string, collection: string, key = "qk_secret_…") {
  return [
    {
      label: "Node.js",
      code: `import { Quanta } from "quanta-search";

const quanta = new Quanta({
  apiKey: process.env.QUANTA_SECRET_KEY,   // ${key}
  baseUrl: "${base}",
});

// Add or update records. Text is turned into vectors for you.
await quanta.collection("${collection}").upsert([
  { id: "sku-1", text: "Waterproof hiking boots", metadata: { price: 129, in_stock: true } },
  { id: "sku-2", text: "Trail running shoes",     metadata: { price: 89,  in_stock: true } },
]);

await quanta.collection("${collection}").delete(["sku-2"]);`,
    },
    {
      label: "Python",
      code: `import os, requests

BASE = "${base}"
HEADERS = {"Authorization": f"Bearer {os.environ['QUANTA_SECRET_KEY']}"}

requests.post(f"{BASE}/v1/collections/${collection}/records", headers=HEADERS, json={
    "records": [
        {"id": "sku-1", "text": "Waterproof hiking boots", "metadata": {"price": 129}},
    ]
}).raise_for_status()`,
    },
    {
      label: "cURL",
      code: `curl ${base}/v1/collections/${collection}/records \\
  -H "Authorization: Bearer $QUANTA_SECRET_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"records": [{"id": "sku-1", "text": "Waterproof hiking boots", "metadata": {"price": 129}}]}'`,
    },
  ];
}

function ident(name: string): string {
  const s = name.replace(/[^a-zA-Z0-9]+(.)?/g, (_m, c: string | undefined) => (c ? c.toUpperCase() : ""));
  return /^[a-zA-Z_]/.test(s) ? s : `c${s}`;
}

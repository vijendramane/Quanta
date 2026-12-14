import { test } from "node:test";
import assert from "node:assert/strict";
import { Quanta, QuantaError } from "../dist/index.js";

const KEY = "qk_public_" + "a".repeat(40);

test("validates options", () => {
  assert.throws(() => new Quanta({ apiKey: "sk-123", baseUrl: "https://x" }), /apiKey/);
  assert.throws(() => new Quanta({ apiKey: KEY, baseUrl: "x.com" }), /baseUrl/);
});

test("refuses secret keys in a browser", () => {
  globalThis.window = {};
  globalThis.document = {};
  try {
    assert.throws(() => new Quanta({ apiKey: "qk_secret_" + "a".repeat(40), baseUrl: "https://x" }), /never be used in a browser/);
  } finally {
    delete globalThis.window;
    delete globalThis.document;
  }
});

test("retries reads on 503 and honours Retry-After", async () => {
  let calls = 0;
  const q = new Quanta({
    apiKey: KEY,
    baseUrl: "https://api.test/",
    fetch: async (url) => {
      calls++;
      assert.equal(String(url), "https://api.test/v1/collections");
      if (calls === 1) return new Response("busy", { status: 503 });
      if (calls === 2) {
        return new Response(JSON.stringify({ error: { code: "rate_limited", message: "slow down" } }), {
          status: 429,
          headers: { "retry-after": "1" },
        });
      }
      return Response.json({ collections: [] });
    },
  });
  const t = Date.now();
  assert.deepEqual(await q.listCollections(), []);
  assert.equal(calls, 3);
  assert.ok(Date.now() - t >= 1000);
});

test("does not retry writes the server received", async () => {
  let calls = 0;
  const q = new Quanta({
    apiKey: KEY,
    baseUrl: "https://api.test",
    fetch: async () => {
      calls++;
      return Response.json({ error: { code: "internal", message: "boom" } }, { status: 500 });
    },
  });
  await assert.rejects(q.createCollection({ name: "x" }), (e) => e instanceof QuantaError && e.code === "internal" && e.status === 500);
  assert.equal(calls, 1);
});

test("times out", async () => {
  const q = new Quanta({
    apiKey: KEY,
    baseUrl: "https://api.test",
    timeoutMs: 50,
    maxRetries: 0,
    fetch: (_u, init) =>
      new Promise((_r, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted")))),
  });
  await assert.rejects(q.me(), (e) => e.code === "timeout");
});

test("non-JSON error pages become readable errors", async () => {
  const q = new Quanta({
    apiKey: KEY,
    baseUrl: "https://api.test",
    maxRetries: 0,
    fetch: async () => new Response("<html>Bad gateway</html>", { status: 502, statusText: "Bad Gateway" }),
  });
  await assert.rejects(q.me(), (e) => e.code === "http_502" && e.message === "Bad Gateway");
});

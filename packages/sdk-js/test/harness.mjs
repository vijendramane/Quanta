// Starts a real quanta-server (built by `cargo build -p quanta-server`) on a free port,
// plus a mock OpenAI-compatible embeddings service, and creates an account, project and keys.
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { existsSync } from "node:fs";
import net from "node:net";

const ROOT = new URL("../../../", import.meta.url).pathname;
const BIN = process.env.QUANTA_SERVER_BIN ?? join(ROOT, "target/debug/quanta-server");

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
    s.on("error", reject);
  });
}

/** Deterministic fake "semantic" model: bag of words hashed into 16 dims. */
export function mockEmbedding(text) {
  const v = new Array(16).fill(0);
  for (const w of text.toLowerCase().match(/[a-z]+/g) ?? []) {
    let h = 7;
    for (const ch of w) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    v[h % 16] += 1;
  }
  const n = Math.hypot(...v) || 1;
  return v.map((x) => x / n);
}

async function startMockEmbeddings() {
  const stats = { requests: 0 };
  const srv = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      stats.requests++;
      const { input } = JSON.parse(body);
      const data = input.map((t, index) => ({ object: "embedding", index, embedding: mockEmbedding(t) }));
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ object: "list", data, model: "mock-embed" }));
    });
  });
  const port = await freePort();
  await new Promise((r) => srv.listen(port, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${port}/v1`, stats, close: () => new Promise((r) => srv.close(r)) };
}

export async function startServer() {
  if (!existsSync(BIN)) throw new Error(`${BIN} not found: run cargo build -p quanta-server`);
  const dir = await mkdtemp(join(tmpdir(), "quanta-search-test-"));
  const port = await freePort();
  const mock = await startMockEmbeddings();
  const config = `
[server]
bind = "127.0.0.1:${port}"
public_url = "http://127.0.0.1:${port}"

[storage]
data_dir = "${join(dir, "data")}"

[auth]
require_email_verification = false

[limits]
api_requests_per_minute = 100000
auth_requests_per_minute = 1000

[log]
level = "warn"

[embedding]
default_provider = "builtin"

[[embedding.providers]]
name = "builtin"
kind = "hash"
dimensions = 256

[[embedding.providers]]
name = "semantic"
kind = "openai"
dimensions = 16
base_url = "${mock.url}"
model = "mock-embed"
api_key = "test"
`;
  const cfgPath = join(dir, "quanta.toml");
  await writeFile(cfgPath, config);
  const proc = spawn(BIN, ["--config", cfgPath, "serve"], {
    stdio: ["ignore", "inherit", "inherit"],
    env: Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("QUANTA_"))),
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(`${baseUrl}/readyz`);
      if (r.ok) break;
    } catch {}
    if (i > 200 || proc.exitCode !== null) {
      proc.kill("SIGKILL");
      await mock.close();
      throw new Error("quanta-server did not start");
    }
    await new Promise((r) => setTimeout(r, 50));
  }

  // Onboard through the console API, like a person in the dashboard would.
  let cookie = "";
  const consoleCall = async (method, path, body) => {
    const r = await fetch(baseUrl + path, {
      method,
      headers: { "content-type": "application/json", "x-quanta-client": "test", cookie },
      body: body ? JSON.stringify(body) : undefined,
    });
    const set = r.headers.get("set-cookie");
    if (set) cookie = set.split(";")[0];
    const json = await r.json().catch(() => null);
    if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${JSON.stringify(json)}`);
    return json;
  };
  await consoleCall("POST", "/api/auth/signup", { email: "owner@shop.test", password: "a strong passphrase", name: "Owner" });
  const project = await consoleCall("POST", "/api/projects", { name: "Shop" });
  const secret = (await consoleCall("POST", `/api/projects/${project.id}/keys`, { name: "backend", kind: "secret" })).key;
  const publishable = (await consoleCall("POST", `/api/projects/${project.id}/keys`, { name: "app", kind: "publishable" })).key;

  return {
    baseUrl,
    secret,
    publishable,
    project,
    dir,
    mock,
    consoleCall,
    async stop() {
      proc.kill("SIGTERM");
      await new Promise((r) => proc.once("exit", r));
      await mock.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

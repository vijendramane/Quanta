import { QuantaError, invalid } from "./errors.js";

export interface HttpOptions {
  /** Your API key: `qk_secret_...` (servers only) or `qk_public_...` (apps). */
  apiKey: string;
  /** Your Quanta server, e.g. `https://api.example.com`. */
  baseUrl: string;
  /** Per-request timeout in milliseconds (default 30000). */
  timeoutMs?: number;
  /** Retries for failed reads and network errors (default 2). */
  maxRetries?: number;
  /** Custom `fetch` (tests, proxies, React Native polyfills). */
  fetch?: typeof fetch;
}

export interface RequestOptions {
  body?: unknown;
  headers?: Record<string, string>;
  query?: Record<string, string | number | undefined>;
  /** Safe to retry (reads, searches). Writes are retried only on connection errors. */
  idempotent?: boolean;
  signal?: AbortSignal;
}

export class Http {
  readonly baseUrl: string;
  readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly fetchImpl: typeof fetch;

  constructor(o: HttpOptions) {
    if (!o || typeof o.apiKey !== "string" || !/^qk_(secret|public)_[A-Za-z0-9]+$/.test(o.apiKey)) {
      throw invalid("apiKey must be a Quanta key starting with qk_secret_ or qk_public_");
    }
    if (typeof o.baseUrl !== "string" || !/^https?:\/\//.test(o.baseUrl)) {
      throw invalid("baseUrl must be an http(s) URL, e.g. https://api.example.com");
    }
    if (o.apiKey.startsWith("qk_secret_") && isBrowser()) {
      // A secret key in a web page can be read by anyone. The server rejects it too.
      throw invalid("secret keys must never be used in a browser; use a publishable key (qk_public_...)");
    }
    this.apiKey = o.apiKey;
    this.baseUrl = o.baseUrl.replace(/\/+$/, "");
    this.timeoutMs = o.timeoutMs ?? 30_000;
    this.maxRetries = o.maxRetries ?? 2;
    const f = o.fetch ?? globalThis.fetch;
    if (typeof f !== "function") throw invalid("no fetch implementation available; pass options.fetch");
    this.fetchImpl = f.bind(globalThis);
  }

  get isSecret(): boolean {
    return this.apiKey.startsWith("qk_secret_");
  }

  async json<T>(method: string, path: string, o: RequestOptions = {}): Promise<T> {
    const res = await this.raw(method, path, o);
    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  }

  /** Perform a request and return the response (status < 400 or 304), throwing `QuantaError` otherwise. */
  async raw(method: string, path: string, o: RequestOptions = {}): Promise<Response> {
    const url = new URL(this.baseUrl + path);
    for (const [k, v] of Object.entries(o.query ?? {})) {
      if (v !== undefined) url.searchParams.set(k, String(v));
    }
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.apiKey}`,
      accept: "application/json",
      ...o.headers,
    };
    let body: string | undefined;
    if (o.body !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(o.body);
    }
    const idempotent = o.idempotent ?? (method === "GET" || method === "HEAD");
    for (let attempt = 0; ; attempt++) {
      let err: QuantaError;
      let reachedServer = false;
      try {
        const res = await this.once(url, method, headers, body, o.signal);
        if (res.ok || res.status === 304) return res;
        reachedServer = true;
        err = await toError(res);
      } catch (e) {
        if (!(e instanceof QuantaError) || e.code === "aborted") throw e;
        err = e;
      }
      const retry =
        attempt < this.maxRetries && err.retryable && (idempotent || !reachedServer);
      if (!retry) throw err;
      const base = err.retryAfter !== undefined ? err.retryAfter * 1000 : 250 * 2 ** attempt;
      await sleep(Math.min(base, 10_000) + Math.random() * 100);
    }
  }

  private async once(
    url: URL,
    method: string,
    headers: Record<string, string>,
    body: string | undefined,
    signal?: AbortSignal,
  ): Promise<Response> {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), this.timeoutMs);
    const onAbort = () => ctl.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const init: RequestInit = { method, headers, signal: ctl.signal };
      if (body !== undefined) init.body = body;
      return await this.fetchImpl(url, init);
    } catch (e) {
      if (signal?.aborted) throw new QuantaError("aborted", "the request was cancelled");
      if (ctl.signal.aborted) {
        throw new QuantaError("timeout", `request to ${url.pathname} timed out after ${this.timeoutMs} ms`);
      }
      const msg = e instanceof Error ? e.message : String(e);
      throw new QuantaError("network_error", `could not reach ${url.origin}: ${msg}`);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }
}

async function toError(res: Response): Promise<QuantaError> {
  let code = `http_${res.status}`;
  let message = res.statusText || `request failed with status ${res.status}`;
  try {
    const j = (await res.json()) as { error?: { code?: string; message?: string } };
    if (j?.error?.code) code = j.error.code;
    if (j?.error?.message) message = j.error.message;
  } catch {
    // not JSON (e.g. a proxy error page)
  }
  const ra = Number(res.headers.get("retry-after"));
  return new QuantaError(code, message, res.status, Number.isFinite(ra) && ra > 0 ? ra : undefined);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export function isBrowser(): boolean {
  return typeof window !== "undefined" && typeof document !== "undefined";
}

export function isNode(): boolean {
  const p = (globalThis as { process?: { versions?: { node?: string } } }).process;
  return !!p?.versions?.node && !isBrowser();
}

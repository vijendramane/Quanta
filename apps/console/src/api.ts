// Thin client for the console API. Every request carries the `x-quanta-client` header
// (the server requires it as CSRF protection) and the session cookie.

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

type Method = "GET" | "POST" | "PATCH" | "DELETE";

export async function api<T = unknown>(
  method: Method,
  path: string,
  body?: unknown,
  init: { raw?: BodyInit; contentType?: string; signal?: AbortSignal } = {},
): Promise<T> {
  const headers: Record<string, string> = { "x-quanta-client": "console", accept: "application/json" };
  let payload: BodyInit | undefined;
  if (init.raw !== undefined) {
    payload = init.raw;
    headers["content-type"] = init.contentType ?? "application/octet-stream";
  } else if (body !== undefined) {
    payload = JSON.stringify(body);
    headers["content-type"] = "application/json";
  }
  let res: Response;
  try {
    res = await fetch(path, { method, headers, body: payload, credentials: "same-origin", signal: init.signal });
  } catch (e) {
    if ((e as Error).name === "AbortError") throw e;
    throw new ApiError(0, "network_error", "Can't reach the server. Check your connection and try again.");
  }
  if (res.status === 204) return undefined as T;
  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    // empty or non-JSON body
  }
  if (!res.ok) {
    const err = (data as { error?: { code?: string; message?: string } } | null)?.error;
    if (res.status === 401) window.dispatchEvent(new CustomEvent("quanta:unauthorized"));
    throw new ApiError(res.status, err?.code ?? `http_${res.status}`, err?.message ?? `Request failed (${res.status})`);
  }
  return data as T;
}

// ---------- types (mirroring the server's JSON) ----------

export interface User {
  id: string;
  email: string;
  name: string;
  email_verified: boolean;
  has_password: boolean;
  created_at: number;
}

export interface ProjectSummary {
  id: string;
  name: string;
  plan: string;
  role: "owner" | "admin" | "member" | string;
  created_at: number;
  collections?: number;
  records?: number;
}

export interface Project extends ProjectSummary {
  storage_bytes: number;
  limits: {
    max_collections: number;
    max_records_per_collection: number;
    max_storage_bytes: number;
    max_keys: number;
    api_requests_per_minute: number;
  };
}

export interface Me {
  user: User;
  projects: ProjectSummary[];
}

export interface Provider {
  name: string;
  label: string;
  kind: string;
  model: string;
  dimensions: number;
  on_device: boolean;
  default: boolean;
}

export interface PublicConfig {
  version: string;
  public_url: string;
  docs_url: string;
  website_url: string;
  support_email: string;
  signup_enabled: boolean;
  require_email_verification: boolean;
  password_min_length: number;
  oauth: { google: boolean; github: boolean };
  email_delivery: boolean;
  embedding_providers: Provider[];
  limits: {
    max_projects_per_user: number;
    max_collections_per_project: number;
    max_records_per_collection: number;
    max_storage_bytes_per_project: number;
    max_batch_records: number;
    max_import_bytes: number;
    max_dimension: number;
    api_requests_per_minute: number;
  };
}

export interface EmbeddingSpec {
  provider: string;
  kind: string;
  model: string;
  dimensions: number;
}

export interface Collection {
  id: string;
  project_id: string;
  name: string;
  description: string;
  dimension: number;
  metric: "cosine" | "dot" | "l2";
  embedding: EmbeddingSpec | null;
  record_count: number;
  seq: number;
  created_at: number;
  updated_at: number;
  storage_bytes: number;
  compression?: { trained: boolean; bytes_per_vector: number; ratio: number; trains_at: number } | null;
  index?: { m: number; ef_construction: number; ef_search: number };
}

export interface ApiKey {
  id: string;
  name: string;
  kind: "secret" | "publishable";
  display: string;
  collections: string[] | null;
  allowed_origins: string[] | null;
  created_at: number;
  last_used_at: number | null;
  revoked_at: number | null;
  key?: string;
}

export interface Hit {
  id: string;
  distance: number;
  score?: number;
  metadata?: Record<string, unknown> | null;
}

export interface Job {
  id: string;
  collection: string | null;
  kind: string;
  status: "queued" | "running" | "completed" | "failed" | string;
  total: number;
  processed: number;
  failed: number;
  error: string | null;
  created_at: number;
  finished_at: number | null;
}

export interface Usage {
  days: string[];
  series: Record<string, number[]>;
  totals: Record<string, number>;
  storage_bytes: number;
  collections: number;
  records: number;
}

export interface AuditEvent {
  action: string;
  detail: string;
  ip: string;
  at: number;
  user: string | null;
}

// ---------- formatting helpers ----------

export function bytes(n: number): string {
  if (!Number.isFinite(n) || n < 1024) return `${n ?? 0} B`;
  const u = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${u[i]}`;
}

export function num(n: number): string {
  return new Intl.NumberFormat().format(n ?? 0);
}

export function compact(n: number): string {
  return new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 }).format(n ?? 0);
}

export function date(ts: number | null | undefined): string {
  if (!ts) return "—";
  return new Date(ts * 1000).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

export function ago(ts: number | null | undefined): string {
  if (!ts) return "never";
  const s = Math.max(0, Date.now() / 1000 - ts);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  if (s < 86400 * 30) return `${Math.floor(s / 86400)} d ago`;
  return date(ts);
}

/** The public URL apps and backends use, as configured on the server. */
export function apiBase(cfg: PublicConfig | null): string {
  return (cfg?.public_url || window.location.origin).replace(/\/+$/, "");
}

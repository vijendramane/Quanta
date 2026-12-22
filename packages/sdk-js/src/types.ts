/** Metadata filter, e.g. `{ category: "shoes", price: { $lte: 100 } }` (see the filter guide). */
export type Filter = Record<string, unknown>;
export type Metadata = Record<string, unknown>;
export type Vector = Float32Array | number[];
export type Metric = "cosine" | "dot" | "l2";

/** How a collection turns text into vectors. */
export interface EmbeddingSpec {
  provider: string;
  kind: "hash" | "openai" | string;
  model: string;
  dimensions: number;
  /** True when devices can embed queries themselves, fully offline. */
  on_device?: boolean;
  query_prefix?: string;
}

export interface Collection {
  id: string;
  name: string;
  description: string;
  dimension: number;
  metric: Metric;
  embedding: EmbeddingSpec | null;
  record_count: number;
  seq: number;
  created_at: number;
  updated_at: number;
  storage_bytes?: number;
  [key: string]: unknown;
}

export interface CreateCollectionOptions {
  name: string;
  description?: string;
  /** Embedding provider name, `"default"`, or `"none"` to bring your own vectors. */
  embedding?: string;
  /** Required with `embedding: "none"`. */
  dimension?: number;
  metric?: Metric;
  index?: {
    m?: number;
    ef_construction?: number;
    ef_search?: number;
    /** Product quantization: `true` compresses vectors ~8-32x once enough are stored. */
    compression?: boolean;
    compression_subspaces?: number;
  };
}

export interface RecordInput {
  id: string;
  /** Text to embed on the server (collections with an embedding provider). */
  text?: string;
  /** Your own vector (required for `embedding: "none"` collections). */
  vector?: Vector;
  metadata?: Metadata;
}

export interface StoredRecord {
  id: string;
  metadata?: Metadata | null;
  vector?: number[];
}

export interface SearchOptions {
  /** Natural-language query (embedded with the collection's model). */
  text?: string;
  /** Or a query vector. */
  vector?: Vector;
  /** Number of results (default 10). */
  k?: number;
  filter?: Filter;
  /** Search breadth; higher is more accurate and slower. */
  ef?: number;
  /**
   * Compare every record instead of using the index. On the device this is the default for
   * collections up to about 20,000 records, unless `ef` is given; `false` forces the index.
   */
  exact?: boolean;
  /** Include metadata in results (default true). */
  includeMetadata?: boolean;
}

export interface Hit {
  id: string;
  /** Distance to the query (smaller is closer). */
  distance: number;
  /** Similarity for cosine (1 = identical) and dot metrics. */
  score?: number;
  metadata?: Metadata | null;
  vector?: number[];
}

export interface SearchResult {
  results: Hit[];
  tookMs: number;
  /** `local`: answered on this device. `cloud`: answered by the server. */
  source: "local" | "cloud";
}

export interface WriteResult {
  upserted?: number;
  deleted?: number;
  /** Collection sequence number after the write; devices sync up to it. */
  seq: number;
}

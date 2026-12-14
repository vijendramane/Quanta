/** Every error the SDK throws is a `QuantaError`. */
export class QuantaError extends Error {
  /** HTTP status, or 0 when the request never reached the server. */
  readonly status: number;
  /**
   * Machine-readable code. Server codes (`unauthorized`, `forbidden`, `not_found`,
   * `invalid_request`, `limit_exceeded`, `rate_limited`, `embedding_failed`, ...) are passed
   * through; the SDK adds `network_error`, `timeout`, `offline` and `invalid_argument`.
   */
  readonly code: string;
  /** Seconds to wait before retrying, when the server said so. */
  readonly retryAfter?: number;

  constructor(code: string, message: string, status = 0, retryAfter?: number) {
    super(message);
    this.name = "QuantaError";
    this.code = code;
    this.status = status;
    if (retryAfter !== undefined) this.retryAfter = retryAfter;
  }

  /** True for failures worth retrying later (network trouble, rate limits, server errors). */
  get retryable(): boolean {
    return this.status === 0 || this.status === 429 || this.status >= 500;
  }
}

export function invalid(message: string): QuantaError {
  return new QuantaError("invalid_argument", message);
}

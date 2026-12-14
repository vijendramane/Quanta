import { invalid } from "./errors.js";
import type { Vector } from "./types.js";

/** Decode a base64 little-endian f32 vector (the sync wire format). */
export function decodeVector(b64: string): Float32Array {
  const bin = atob(b64);
  if (bin.length % 4 !== 0) throw invalid("corrupt vector in sync data");
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const view = new DataView(bytes.buffer);
  const out = new Float32Array(bytes.length / 4);
  for (let i = 0; i < out.length; i++) out[i] = view.getFloat32(i * 4, true);
  return out;
}

export function toArray(v: Vector, dim?: number): number[] {
  const arr = Array.from(v);
  if (dim !== undefined && arr.length !== dim) {
    throw invalid(`vector has ${arr.length} numbers, the collection expects ${dim}`);
  }
  if (!arr.every(Number.isFinite)) throw invalid("vector contains NaN or Infinity");
  return arr;
}

export function toF32(v: Vector, dim: number): Float32Array {
  const f = v instanceof Float32Array ? v : new Float32Array(toArray(v));
  if (f.length !== dim) throw invalid(`vector has ${f.length} numbers, the collection expects ${dim}`);
  return f;
}

/** Small stable hash (FNV-1a) used to namespace local storage without storing keys. */
export function fnv1a(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

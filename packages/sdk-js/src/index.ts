export { Quanta, RemoteCollection, StaticQuanta, type QuantaOptions } from "./client.js";
export { SyncedCollection, type SyncOptions, type SyncReport } from "./synced.js";
export { QuantaError } from "./errors.js";
export { MemoryStorage, IndexedDBStorage, defaultStorage, type SyncStorage, type SavedState, type SavedMeta } from "./storage.js";
export { loadEngine, embedText, engineVersion } from "./wasm.js";
export type * from "./types.js";
export {
  StaticSource,
  buildCollection,
  createManifest,
  decodeText,
  builtinEmbedding,
  guessDisplay,
  parseCsv,
  parseJsonRows,
  resolveManifestUrl,
  validateManifest,
  STATIC_FORMAT,
  DEFAULT_DIMENSION,
  type StaticManifest,
  type StaticCollection,
  type StaticDisplay,
  type StaticOptions,
  type BuildOptions,
  type BuiltCollection,
  type Row,
} from "./static.js";

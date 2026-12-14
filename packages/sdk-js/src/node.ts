/**
 * Node.js extras: `import { FileStorage } from "quanta-sdk/node"`.
 * Also suitable for Electron and other desktop runtimes with a file system.
 */
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { SavedMeta, SavedState, SyncStorage } from "./storage.js";

/** Stores each synced collection as `<key>.qdb` + `<key>.json` in a directory. */
export class FileStorage implements SyncStorage {
  constructor(private readonly dir: string) {}

  private paths(key: string) {
    const safe = key.replace(/[^A-Za-z0-9._-]/g, "_");
    return { data: join(this.dir, `${safe}.qdb`), meta: join(this.dir, `${safe}.json`) };
  }

  async load(key: string): Promise<SavedState | null> {
    const p = this.paths(key);
    try {
      const meta = JSON.parse(await readFile(p.meta, "utf8")) as SavedMeta;
      if (meta.format !== 1) return null;
      const bytes = new Uint8Array(await readFile(p.data));
      return { bytes, meta };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw e;
    }
  }

  async save(key: string, state: SavedState): Promise<void> {
    const p = this.paths(key);
    await mkdir(this.dir, { recursive: true });
    // Data first, then metadata, each via rename: a crash leaves the previous
    // consistent pair or a newer image with an older seq (re-applying changes is safe).
    await writeFile(p.data + ".tmp", state.bytes);
    await rename(p.data + ".tmp", p.data);
    await writeFile(p.meta + ".tmp", JSON.stringify(state.meta));
    await rename(p.meta + ".tmp", p.meta);
  }

  async remove(key: string): Promise<void> {
    const p = this.paths(key);
    await rm(p.data, { force: true });
    await rm(p.meta, { force: true });
  }
}

export * from "./index.js";

/**
 * Node.js extras: `import { FileStorage } from "quanta-search/node"`.
 * Also suitable for Electron and other desktop runtimes with a file system.
 */
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createManifest, validateManifest, type BuiltCollection, type StaticManifest } from "./static.js";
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

/**
 * Write built collections into a static bundle directory (`quanta.json` + `.qdb` files).
 * Collections already in the directory's manifest are kept; older files of the
 * collections being written are deleted. Upload the directory anywhere static.
 */
export async function writeStaticBundle(
  dir: string,
  collections: BuiltCollection[],
  o: { name?: string } = {},
): Promise<StaticManifest> {
  await mkdir(dir, { recursive: true });
  const manifestPath = join(dir, "quanta.json");
  let manifest = createManifest(collections, o);
  try {
    const old = validateManifest(JSON.parse(await readFile(manifestPath, "utf8")), manifestPath);
    manifest = { ...manifest, name: o.name ?? old.name, collections: { ...old.collections, ...manifest.collections } };
    if (!manifest.name) delete manifest.name;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT" && !(e instanceof SyntaxError)) throw e;
  }
  for (const c of collections) {
    await writeFile(join(dir, c.file + ".tmp"), c.bytes);
    await rename(join(dir, c.file + ".tmp"), join(dir, c.file));
  }
  // The manifest last: devices never see an entry whose file is missing.
  await writeFile(manifestPath + ".tmp", JSON.stringify(manifest, null, 2) + "\n");
  await rename(manifestPath + ".tmp", manifestPath);
  const keep = new Set(Object.values(manifest.collections).map((c) => c.file));
  for (const f of await readdir(dir)) {
    if (!f.endsWith(".qdb") || keep.has(f)) continue;
    if (collections.some((c) => f.startsWith(c.name + ".") && /^[^.]+\.[0-9a-f]{8}\.qdb$/.test(f))) {
      await rm(join(dir, f), { force: true });
    }
  }
  return manifest;
}

export * from "./index.js";

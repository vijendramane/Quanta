import init, { Quanta as WasmQuanta, embedText as wasmEmbedText, version as wasmVersion } from "../wasm/quanta_wasm.js";
import type { InitInput } from "../wasm/quanta_wasm.js";
import { isNode } from "./http.js";

export { WasmQuanta };
export type WasmSource = InitInput;

let ready: Promise<void> | undefined;

/**
 * Load the Quanta WebAssembly engine. Called for you on first use; call it yourself to
 * start loading early or to serve the `.wasm` file from your own URL / CDN.
 *
 * - Browsers and bundlers (Vite, webpack 5, esbuild, Next.js): loads
 *   `quanta_wasm_bg.wasm` next to the SDK automatically.
 * - Node.js: reads the file from the package.
 */
export function loadEngine(source?: WasmSource | Promise<WasmSource>): Promise<void> {
  if (!ready) {
    ready = (async () => {
      let input: WasmSource | Promise<WasmSource> | undefined = source;
      if (input === undefined && isNode()) {
        const { readFile } = await import("node:fs/promises");
        input = await readFile(new URL("../wasm/quanta_wasm_bg.wasm", import.meta.url));
      }
      await (input === undefined ? init() : init({ module_or_path: input }));
    })().catch((e) => {
      ready = undefined; // allow another attempt (e.g. after coming back online)
      if (!isNode() && /magic word|MIME|content.type|404/i.test(String(e))) {
        throw new Error(
          "the Quanta engine (quanta_wasm_bg.wasm) was not found next to the SDK. With Vite, add " +
            'optimizeDeps: { exclude: ["quanta-search"] } to vite.config; elsewhere, pass its URL as the `wasm` option.',
          { cause: e },
        );
      }
      throw e;
    });
  }
  return ready;
}

/** Quanta's built-in text embedder (same output as the server's `hash` provider). */
export function embedText(text: string, dim: number): Float32Array {
  return wasmEmbedText(text, dim);
}

/** Version of the bundled engine. */
export function engineVersion(): string {
  return wasmVersion();
}

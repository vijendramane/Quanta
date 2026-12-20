#!/usr/bin/env node
// Build a serverless Quanta search bundle from a CSV, JSON or NDJSON file.
//
//   npx quanta-build products.csv --out public/search --text name,description
//
// Then upload public/search anywhere static and point the SDK or
// <quanta-search src="/search/" collection="products"> at it.
import { readFile } from "node:fs/promises";
import { basename, extname } from "node:path";
import { parseArgs } from "node:util";
import { buildCollection, parseCsv, parseJsonRows, writeStaticBundle } from "../dist/node.js";

const HELP = `Usage: quanta-build <file.csv|file.json|file.ndjson> [options]

Options:
  -o, --out <dir>         Bundle directory (default: ./quanta)
  -n, --name <name>       Collection name (default: file name)
  -t, --text <fields>     Comma-separated fields to search (default: all text fields)
      --id <field>        Field holding a unique id (default: "id" or the row number)
      --metadata <fields> Comma-separated fields to keep (default: all)
      --title <field>     Field shown as the result title
      --dimension <n>     Vector size (default 512)
      --no-compression    Keep full-precision vectors only
  -h, --help              Show this help`;

let args;
try {
  args = parseArgs({
    allowPositionals: true,
    options: {
      out: { type: "string", short: "o", default: "quanta" },
      name: { type: "string", short: "n" },
      text: { type: "string", short: "t" },
      id: { type: "string" },
      metadata: { type: "string" },
      title: { type: "string" },
      dimension: { type: "string" },
      "no-compression": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
} catch (e) {
  console.error(`${e.message}\n\n${HELP}`);
  process.exit(2);
}
const { values: o, positionals } = args;
if (o.help || positionals.length !== 1) {
  console.log(HELP);
  process.exit(o.help ? 0 : 2);
}

const file = positionals[0];
const list = (s) => (s ? s.split(",").map((x) => x.trim()).filter(Boolean) : undefined);
try {
  const raw = await readFile(file, "utf8");
  const ext = extname(file).toLowerCase();
  const rows = ext === ".csv" || ext === ".tsv" ? parseCsv(raw) : parseJsonRows(raw);
  const name = (o.name ?? basename(file, ext)).replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "collection";
  const started = Date.now();
  const built = await buildCollection(name, rows, {
    text: list(o.text),
    id: o.id,
    metadata: list(o.metadata),
    dimension: o.dimension ? Number(o.dimension) : undefined,
    compression: !o["no-compression"],
    display: o.title ? { title: o.title } : undefined,
  });
  if (o.title) built.entry.display = { ...built.entry.display, title: o.title };
  await writeStaticBundle(o.out, [built]);
  const kb = (built.bytes.length / 1024).toFixed(1);
  console.log(`✓ ${name}: ${built.entry.records} records, ${kb} KB, ${Date.now() - started} ms`);
  if (built.skipped.length) {
    console.log(`  skipped ${built.skipped.length} row(s), e.g. row ${built.skipped[0].index + 1}: ${built.skipped[0].reason}`);
  }
  console.log(`  wrote ${o.out}/quanta.json and ${o.out}/${built.file}`);
  console.log(`  next: upload "${o.out}" to any static host, then:`);
  console.log(`    const db = await Quanta.static("https://your-site/${basename(o.out)}/").sync("${name}");`);
} catch (e) {
  console.error(`quanta-build: ${e.message ?? e}`);
  process.exit(1);
}

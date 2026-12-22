#!/usr/bin/env node
// Build a serverless Quanta search bundle from a CSV, JSON or NDJSON file.
//
//   npx -y -p https://vijendramane.github.io/Quanta/assets/sdk/quanta-search-0.2.0.tgz \
//     quanta-build products.csv --out public/search --text name,description
//
// Then upload public/search anywhere static and point the SDK or
// <quanta-search src="/search/" collection="products"> at it.
import { readFile } from "node:fs/promises";
import { basename, extname } from "node:path";
import { parseArgs } from "node:util";
import { buildCollection, decodeText, parseCsv, parseJsonRows, writeStaticBundle } from "../dist/node.js";

const HELP = `Usage: quanta-build <file.csv|file.json|file.ndjson> [options]

Options:
  -o, --out <dir>         Bundle directory (default: ./quanta)
  -n, --name <name>       Collection name (default: file name)
  -t, --text <fields>     Comma-separated fields to search (default: all text fields)
      --id <field>        Field holding a unique id (default: "id" or the row number)
      --metadata <fields> Comma-separated fields to keep (default: all)
      --title <field>     Field shown as the result title
      --dimension <n>     Vector size (default 512)
      --currency <code>   Show the price badge as money, e.g. USD, EUR, INR
      --no-compression    Write the index without gzip (about four times larger)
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
      currency: { type: "string" },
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

if (o.currency && !/^[a-z]{3}$/i.test(o.currency)) {
  console.error("quanta-build: --currency takes a three-letter code such as USD, EUR or INR");
  process.exit(2);
}
const file = positionals[0];
const list = (s) => (s ? s.split(",").map((x) => x.trim()).filter(Boolean) : undefined);
try {
  const raw = await readFile(file).then(decodeText);
  const ext = extname(file).toLowerCase();
  const rows = ext === ".csv" || ext === ".tsv" ? parseCsv(raw) : parseJsonRows(raw);
  const name = (o.name ?? basename(file, ext)).replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^[-_]+|-+$/g, "").slice(0, 64) || "collection";
  const missing = [...(list(o.text) ?? []), ...(list(o.metadata) ?? []), o.id, o.title].filter(
    (f) => f && rows.length && !rows.some((r) => r && typeof r === "object" && f in r),
  );
  if (missing.length) throw new Error(`no column named ${missing.map((f) => `"${f}"`).join(", ")} in ${file}`);
  const started = Date.now();
  const built = await buildCollection(name, rows, {
    text: list(o.text),
    id: o.id,
    metadata: list(o.metadata),
    dimension: o.dimension ? Number(o.dimension) : undefined,
    compression: !o["no-compression"],
  });
  // On top of the guessed fields.
  if (o.title) built.entry.display.title = o.title;
  if (o.currency) built.entry.display.currency = o.currency.toUpperCase();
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

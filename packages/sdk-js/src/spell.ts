/** Spelling help for `<quanta-search>`: corrects query words with the words found in the data. */

/** Lower-case words without accents. */
export function plain(s: string): string[] {
  return s.normalize("NFD").replace(/\p{Mn}+/gu, "").normalize("NFC").toLowerCase().split(/[^\p{L}\p{N}\p{M}]+/u).filter(Boolean);
}

/** "hikes" ~ "hiking", "ten" ~ "tent"; scripts without spaces match anywhere. */
export function related(q: string, t: string): boolean {
  if (/[^\u0000-\u024f]/.test(q)) return t.includes(q) || (t.length > 1 && q.includes(t));
  if (q.length < 3) return q === t;
  if (t.startsWith(q)) return true;
  const stem = stemOf(q);
  return stem.length >= 3 && t.startsWith(stem);
}
/** "hike", "hikes", "hiking" -> "hik"; "running" -> "run". Double letters are only undone after an ending. */
function stemOf(w: string): string {
  const base = w.replace(/(ing|ers?|ed|es|s|y|e)$/, "");
  return base === w || base.length < 3 ? w : base.replace(/([^aeiouslz])\1$/, "$1");
}

export class Speller {
  /** Word without accents -> how it is written in the data, and how often. */
  private words = new Map<string, { as: string; n: number; stem: string }>();
  private raw = new Set<string>();

  add(text: string): void {
    // Enough for any catalogue; keeps memory and look-ups small on huge texts.
    if (this.words.size > 60_000) return;
    for (const w of text.toLowerCase().match(/[\p{L}\p{M}]{3,30}/gu) ?? []) {
      this.raw.add(w);
      const p = plain(w)[0];
      if (!p) continue;
      const known = this.words.get(p);
      if (known) known.n++;
      else this.words.set(p, { as: w, n: 1, stem: stemOf(p) });
    }
  }

  /** The query with unknown words replaced by the closest known ones. */
  correct(query: string, skip: ReadonlySet<string>): string {
    return query.replace(/[\p{L}\p{M}]{3,30}/gu, (word) => {
      const w = word.toLowerCase();
      if (this.raw.has(w) || skip.has(w)) return word;
      const p = plain(w)[0];
      if (!p) return word;
      const same = this.words.get(p);
      if (same) return same.as; // only the accents differ
      if (p.length < 4) return word;
      const max = p.length >= 8 ? 2 : 1;
      const stem = stemOf(p);
      let best: { as: string; n: number } | undefined;
      let bestScore = Infinity;
      for (const [t, info] of this.words) {
        // Still being typed, or another form of a known word: leave it.
        if (t.startsWith(p) || info.stem === stem || p === `${t}s`) return word;
        if (Math.abs(t.length - p.length) > max) continue;
        const d = distance(p, t, max);
        if (d > max) continue;
        // Fewest edits; then the same first letter; then the more common word.
        const score = d + (t[0] === p[0] ? 0 : 0.5) + 0.4 / (1 + info.n);
        if (score < bestScore) {
          bestScore = score;
          best = info;
        }
      }
      return best ? best.as : word;
    });
  }
}

/** Edits between two words (insert, delete, replace, swap neighbours); stops early above `max`. */
function distance(a: string, b: string, max: number): number {
  let before: number[] = [];
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let low = i;
    for (let j = 1; j <= b.length; j++) {
      let d = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d = Math.min(d, before[j - 2]! + 1);
      cur.push(d);
      if (d < low) low = d;
    }
    if (low > max) return max + 1;
    before = prev;
    prev = cur;
  }
  return prev[b.length]!;
}

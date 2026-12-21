/**
 * Splits a page's text into passages of at most MAX_CHARS, on paragraph, then line, then
 * sentence boundaries, never across pages — a passage is cited by its page, so it may
 * only hold that page's words.
 *
 * 1,200 characters is about 300 tokens of English: inside bge-small's 512 with room for
 * the title prefix, and short enough that a hit points at a step, not a chapter.
 */
export const MAX_CHARS = 1200;
/** Below this a passage is a page number or a running header: kept only if it is the whole page. */
const MIN_CHARS = 40;

export function chunkPage(text: string): string[] {
  const clean = text.trim();
  if (!clean) return [];
  if (clean.length <= MAX_CHARS) return [clean];

  const pieces = split(clean, /\n\s*\n/)
    .flatMap((p) => (p.length <= MAX_CHARS ? [p] : split(p, /\n/)))
    .flatMap((p) => (p.length <= MAX_CHARS ? [p] : split(p, /(?<=[.!?;:])\s+/)))
    .flatMap((p) => (p.length <= MAX_CHARS ? [p] : hardSplit(p)));

  const out: string[] = [];
  let current = '';
  for (const piece of pieces) {
    const joined = current ? `${current}\n${piece}` : piece;
    if (joined.length <= MAX_CHARS) {
      current = joined;
    } else {
      if (current) out.push(current);
      current = piece;
    }
  }
  if (current) out.push(current);
  return out.filter((c, i, all) => c.length >= MIN_CHARS || all.length === 1);
}

/** How far from a page's top or bottom a running header or footer is looked for, in lines. */
const EDGE_LINES = 4;
/**
 * A line at a page's edge on this share of pages (and at least 3) is the document's, not the page's.
 * 20%, not 30%: an Army parts manual's table heading sat on 38 of 149 pages (21 Dec).
 */
const RUNNING_SHARE = 0.2;

/** Digits folded, so "Page 12" and "11-3" match their siblings on every other page. */
const lineKey = (line: string) => line.trim().toLowerCase().replace(/\d+/g, '#').replace(/\s+/g, ' ');

/**
 * The lines a document repeats at the top or bottom of its pages — running headers,
 * footers, page labels. Found on the 21 Dec end-to-end run: an Army manual put three
 * header lines on every page, so every passage began with the same 120 characters, the
 * word branch matched them on any query naming the machine, and passages from
 * different pages read alike to the sentence model.
 */
export function runningLines(pages: string[]): Set<string> {
  const withText = pages.filter((p) => p.trim());
  if (withText.length < 4) return new Set();
  const counts = new Map<string, number>();
  for (const page of withText) {
    const lines = page.split('\n').map((l) => l.trim()).filter(Boolean);
    const edges = new Set([...lines.slice(0, EDGE_LINES), ...lines.slice(-EDGE_LINES)].map(lineKey));
    for (const k of edges) if (k) counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const threshold = Math.max(3, Math.ceil(withText.length * RUNNING_SHARE));
  return new Set([...counts].filter(([, n]) => n >= threshold).map(([k]) => k));
}

/** The page without its running lines — removed only near its edges, so the same words in the body stay. */
export function stripRunningLines(page: string, running: Set<string>): string {
  return stripPageLabel(stripRunning(page, running));
}

/** A line that is only a page label: "xi", "12". */
const PAGE_LABEL = /^([ivxlc]{1,7}|\d{1,4})$/i;

/**
 * The page's own label, when it is the first or last line. Every page's differs, so no
 * running rule catches it, and the assistant cited it: "p. xi" for PDF page 15, where
 * the link opens somewhere else (21 Dec). A chapter label ("9-1") repeats in shape and
 * goes as a running line already.
 */
export function stripPageLabel(page: string): string {
  const lines = page.split('\n');
  const at = (i: number) => (lines[i] ?? '').trim();
  const first = lines.findIndex((l) => l.trim());
  if (first >= 0 && PAGE_LABEL.test(at(first))) lines.splice(first, 1);
  let last = lines.length - 1;
  while (last >= 0 && !at(last)) last--;
  if (last >= 0 && PAGE_LABEL.test(at(last))) lines.splice(last, 1);
  return lines.join('\n').trim();
}

function stripRunning(page: string, running: Set<string>): string {
  if (!running.size) return page;
  const lines = page.split('\n');
  const body = lines.map((l, i) => ({ l, i })).filter(({ l }) => l.trim());
  const edge = new Set([...body.slice(0, EDGE_LINES), ...body.slice(-EDGE_LINES)].map(({ i }) => i));
  return lines.filter((l, i) => !(edge.has(i) && running.has(lineKey(l)))).join('\n').trim();
}

/**
 * Strips running lines until none are left, at most three passes: what sits under a page
 * header (a parts table's repeated column heading) is only at the edge once the header is
 * gone. Returns every line removed, so text read later for the same document (a scanned
 * page's transcription) loses the same lines.
 */
export function stripDocument(pages: string[]): { pages: string[]; running: Set<string> } {
  const running = new Set<string>();
  let out = pages;
  for (let pass = 0; pass < 3; pass++) {
    const found = [...runningLines(out)].filter((k) => !running.has(k));
    if (!found.length) break;
    found.forEach((k) => running.add(k));
    out = out.map((p) => stripRunning(p, running));
  }
  return { pages: out.map(stripPageLabel), running };
}

/** A whole line that is a contents heading — not a body sentence that mentions one. */
const NAV_HEADING = /^(table of contents|contents|list of (illustrations|figures|tables))\b[\s\-–—]*(\(?continued\)?)?$/i;
/** An entry with dot leaders ending in a chapter-page label: "Figure 1 Generator Set ......1-1". */
const NAV_ENTRY = /\.{5,}\s*\d+-\d+$/;

/**
 * True for a contents page or a list of figures. Such a page names every system in the
 * manual, so it matches almost any query in both branches — on the 21 Dec run it outranked
 * the parts page it pointed to. Judged on the whole page, since a contents page can split
 * into passages and only the first carries the heading. Parts rows also use dot leaders,
 * but end in a quantity ("ELEMENT......1"), not a page label; an index of part numbers is
 * neither, and stays — it is where a part number is looked up.
 */
export function isNavigationPage(text: string): boolean {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  return lines.some((l) => NAV_HEADING.test(l)) || lines.filter((l) => NAV_ENTRY.test(l)).length >= 5;
}

/**
 * A whole line heading a legend: what the manual's own codes, columns and short forms mean.
 * Not a bare "Legend" or "Symbols": a wiring diagram carries one, and a diagram is content.
 */
const LEGEND_HEADING = new RegExp('^(code explanation|code application\\s*/\\s*explanation|explanation of (codes|columns|symbols)|'
  + '(list of )?abbreviations( and (acronyms|symbols))?|glossary|how to use this manual)\\s*:?$', 'i');
/** A paragraph explaining a column of the manual's own tables: "b. SMR CODE (Column (2))." */
const LEGEND_COLUMN = /\(column \(\d+\)\)/i;

/**
 * True for a page explaining how to read the manual — what its codes, columns and
 * abbreviations mean. It uses every part word in passing ("Assembled by unit…"), so it
 * outranked the air cleaner page for "air cleaner assembly" on the 21 Dec run. It is the
 * right answer only to a question about a code or a term, which `asksForLegend` lets
 * through. Judged on headings and column notes only, never on being front matter: a
 * safety summary is front matter too, and must never be pushed down.
 */
export function isLegendPage(text: string): boolean {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  return lines.some((l) => LEGEND_HEADING.test(l)) || lines.some((l) => LEGEND_COLUMN.test(l));
}

/**
 * The codes in what someone typed: an upper-case run of 2–10 letters and digits with two
 * letters, or a letter and a digit — PAOZZ, XB, P0420. Capitals on purpose: "what does
 * this mean" holds no code, and a lower-case word is a word. A bare number is a quantity
 * or a part number, which the word branch already finds.
 */
export function codeTokens(query: string): string[] {
  const found: string[] = query.match(/\b[A-Z0-9]{2,10}\b/g) ?? [];
  return [...new Set(found.filter((t) => {
    const letters = t.replace(/[^A-Z]/g, '').length;
    return letters >= 2 || (letters === 1 && t.length > 1);
  }))];
}

/**
 * A code and the pieces a legend may define it by: itself, then every run of one or two
 * characters in it. A composite code is explained a position at a time — the Army's
 * "PAOZZ" is "PA" in one table, "O" in the next, "Z" in a third (21 Dec), and the whole
 * code is printed nowhere in the legend.
 */
export function codePieces(token: string): string[] {
  const pieces = new Set<string>([token]);
  for (const size of [2, 1]) {
    for (let i = 0; i + size <= token.length; i++) pieces.add(token.slice(i, i + size));
  }
  return [...pieces];
}

/**
 * How much of a code a legend passage defines: the summed length of the pieces that open
 * a line as its entry — "PA", "AO - (Assembled…", "Z Nonrepairable." — with the whole code
 * counted double. A piece in the middle of a sentence defines nothing.
 */
export function definitionScore(text: string, token: string): number {
  const lines = text.split('\n').map((l) => l.trim());
  let score = 0;
  for (const piece of codePieces(token)) {
    const entry = new RegExp(`^${piece}\\*{0,2}(\\s*[-–:]\\s*|\\s+|$)`);
    if (lines.some((l) => entry.test(l))) score += piece === token ? piece.length * 2 : piece.length;
  }
  return score;
}

/**
 * Where in a passage its first definition of the code begins — the line it opens, less a
 * line of heading above it — or 0. An excerpt from the passage's start cut off the
 * definitions on a page that opens with a long preamble, and the assistant searched four
 * more times for a "PA" it had been sent without its meaning (21 Dec).
 */
export function definitionStart(text: string, tokens: string[]): number {
  const lines = text.split('\n');
  const pieces = tokens.flatMap(codePieces).filter((p) => p.length > 1 || tokens.length === 0);
  const at = lines.findIndex((l) => pieces.some((p) => new RegExp(`^${p}\\*{0,2}(\\s*[-–:]\\s*|\\s+|$)`).test(l.trim())));
  if (at <= 0) return 0;
  return lines.slice(0, Math.max(0, at - 1)).reduce((n, l) => n + l.length + 1, 0);
}

function split(text: string, on: RegExp): string[] {
  return text.split(on).map((s) => s.trim()).filter(Boolean);
}

/** A run with no boundary at all (a parts table flattened to one line): cut on spaces. */
function hardSplit(text: string): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > MAX_CHARS) {
    const cut = rest.lastIndexOf(' ', MAX_CHARS);
    const at = cut > MAX_CHARS / 2 ? cut : MAX_CHARS;
    out.push(rest.slice(0, at).trim());
    rest = rest.slice(at).trim();
  }
  if (rest) out.push(rest);
  return out;
}

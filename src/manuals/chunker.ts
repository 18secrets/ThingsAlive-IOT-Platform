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
    out = out.map((p) => stripRunningLines(p, running));
  }
  return { pages: out, running };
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

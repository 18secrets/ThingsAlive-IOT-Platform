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

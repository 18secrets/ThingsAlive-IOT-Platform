import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';

/** What a PDF's own text layer says, page by page. Empty string: the page has no text (a scan). */
export interface PdfText {
  pages: string[];
}

export class PdfUnreadable extends Error {}

/** A manual larger than this is refused rather than read: the queue would stall behind it. */
export const MAX_PAGES = 2000;
const TIMEOUT_MS = 5 * 60 * 1000;

/**
 * Runs pdfjs in a worker thread, for three reasons:
 * - parsing a 400-page scan is seconds of CPU, and on the API's own thread every request
 *   waits behind it (D67 was an API that stopped answering for less);
 * - pdfjs ships as ES modules only and this project is CommonJS — a worker's dynamic
 *   import loads it natively, in the API and under Jest alike;
 * - a hostile or broken PDF that runs away is bounded by the worker's heap limit and
 *   the timeout, and terminating the worker takes it all back.
 * `isEvalSupported: false` closes pdfjs's one code-execution path (CVE-2024-4367).
 */
const WORKER_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads');
(async () => {
  const pdfjs = await import(workerData.lib);
  const task = pdfjs.getDocument({
    data: new Uint8Array(workerData.bytes), isEvalSupported: false, disableFontFace: true,
    standardFontDataUrl: workerData.fonts, verbosity: 0,
  });
  const doc = await task.promise;
  if (doc.numPages > workerData.maxPages) {
    parentPort.postMessage({ error: 'The PDF has ' + doc.numPages + ' pages; at most ' + workerData.maxPages + ' are read.' });
    return;
  }
  const pages = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const content = await page.getTextContent();
    // hasEOL marks a line end inside the item stream; keep it, so sentences split on lines stay readable.
    pages.push(content.items.map((it) => (it.str || '') + (it.hasEOL ? '\\n' : ' ')).join(''));
    page.cleanup();
  }
  await task.destroy();
  parentPort.postMessage({ pages });
})().catch((e) => parentPort.postMessage({ error: (e && e.name === 'PasswordException')
  ? 'The PDF is password-protected.' : 'The PDF could not be opened: ' + String(e && e.message || e) }));
`;

export function extractPdfText(bytes: Buffer): Promise<PdfText> {
  const root = dirname(require.resolve('pdfjs-dist/package.json'));
  const workerData = {
    lib: pathToFileURL(join(root, 'legacy/build/pdf.mjs')).href,
    fonts: join(root, 'standard_fonts') + '/',
    bytes,
    maxPages: MAX_PAGES,
  };
  return new Promise((resolve, reject) => {
    const worker = new Worker(WORKER_SOURCE, { eval: true, workerData, resourceLimits: { maxOldGenerationSizeMb: 1024 } });
    const timer = setTimeout(() => {
      void worker.terminate();
      reject(new PdfUnreadable(`Reading the PDF took longer than ${TIMEOUT_MS / 60000} minutes.`));
    }, TIMEOUT_MS);
    const done = () => { clearTimeout(timer); void worker.terminate(); };
    worker.once('message', (m: { pages?: string[]; error?: string }) => {
      done();
      if (m.error) reject(new PdfUnreadable(m.error));
      else resolve({ pages: (m.pages ?? []).map(tidy) });
    });
    worker.once('error', (err) => { done(); reject(new PdfUnreadable(`The PDF reader failed: ${err.message}`)); });
  });
}

/** Collapses the runs of spaces pdfjs leaves between positioned glyphs; keeps line breaks. */
export function tidy(text: string): string {
  return text.replace(/[ \t\u00a0]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Whether a page's text layer is worth keeping. Old scans often carry a few stray
 * characters (a page number, a stamp) and nothing else; treating that as the page's
 * text would index "17" and never send the page to be read.
 */
export function hasUsefulText(text: string): boolean {
  return (text.match(/[A-Za-z]{3,}/g) ?? []).length >= 5;
}

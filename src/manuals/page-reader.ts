import { GoogleGenAI, Type } from '@google/genai';
import { Logger } from '@nestjs/common';
import { GeminiConfig, geminiConfigFrom, isOverloaded, thinkingOff } from '../assistant/assistant-model';

/**
 * Reads the pages of a PDF that carry no text layer — the scanned pages of an old
 * manual. Our own interface, so the indexer and its tests do not depend on a provider;
 * the suite uses a fake.
 */
export interface PageReader {
  readonly name: string;
  /** The text of each page asked for, by page number (1-based). A page it could not read is absent. */
  read(pdf: Buffer, pages: number[]): Promise<Map<number, string>>;
}

export const PAGE_READER = Symbol('ta:page-reader');

/** Pages per request: few enough that the answer stays inside the output limit. */
const BATCH = 8;
/** Vertex takes a PDF inline only; past this it is refused rather than sent. */
const MAX_INLINE_BYTES = 20 * 1024 * 1024;
const CALL_TIMEOUT_MS = 120_000;

const PROMPT = (pages: number[]) =>
  `Transcribe the text of pages ${pages.join(', ')} of this PDF, an equipment manual. `
  + 'Copy what is printed, in reading order: headings, steps, tables as lines of cells separated by " | ", '
  + 'part numbers, values and units exactly as printed. Do not summarise, translate, correct or add anything. '
  + 'A page with no readable text gets an empty string. Answer only for the pages listed.';

/**
 * Gemini, configured exactly as the assistant is (ASSISTANT_*), so turning the assistant
 * on turns this on too. With an API key the PDF is uploaded once to the Files API and
 * referred to by every batch; Vertex has no Files API, so it is sent inline, up to 20 MB.
 */
export class GeminiPageReader implements PageReader {
  private readonly ai: GoogleGenAI;
  private readonly logger = new Logger('ManualPageReader');
  readonly name: string;

  constructor(private readonly config: GeminiConfig, model: string) {
    this.name = model;
    const httpOptions = { timeout: CALL_TIMEOUT_MS };
    this.ai = config.mode === 'vertex'
      ? new GoogleGenAI({
        vertexai: true, project: config.project, location: config.location, httpOptions,
        ...(config.credentials ? { googleAuthOptions: { credentials: config.credentials } } : {}),
      })
      : new GoogleGenAI({ apiKey: config.apiKey, httpOptions });
  }

  async read(pdf: Buffer, pages: number[]): Promise<Map<number, string>> {
    const out = new Map<number, string>();
    if (pages.length === 0) return out;
    const { part, release } = await this.attach(pdf);
    try {
      for (let i = 0; i < pages.length; i += BATCH) {
        const batch = pages.slice(i, i + BATCH);
        const answer = await this.ask(part, batch);
        for (const { page, text } of answer) {
          // Only pages asked for: a model answering for page 3 when asked for 4 would put
          // page 3's words under page 4's citation.
          if (batch.includes(page) && typeof text === 'string' && text.trim()) out.set(page, text.trim());
        }
      }
    } finally {
      await release();
    }
    return out;
  }

  private async attach(pdf: Buffer) {
    if (this.config.mode === 'vertex') {
      if (pdf.length > MAX_INLINE_BYTES) {
        throw new Error(`The scanned pages cannot be read on Vertex AI: the PDF is over ${MAX_INLINE_BYTES / 1024 / 1024} MB.`);
      }
      return { part: { inlineData: { mimeType: 'application/pdf', data: pdf.toString('base64') } }, release: async () => {} };
    }
    const file = await this.ai.files.upload({
      file: new Blob([new Uint8Array(pdf)], { type: 'application/pdf' }), config: { mimeType: 'application/pdf' },
    });
    let state = file;
    for (let tries = 0; state.state === 'PROCESSING' && tries < 60; tries++) {
      await new Promise((r) => setTimeout(r, 2000));
      state = await this.ai.files.get({ name: file.name! });
    }
    if (state.state !== 'ACTIVE' || !state.uri) throw new Error(`Gemini could not take the PDF (file state ${state.state}).`);
    return {
      part: { fileData: { mimeType: 'application/pdf', fileUri: state.uri } },
      // Deleted when done: the manual should not sit in a second store longer than the read.
      release: async () => {
        await this.ai.files.delete({ name: file.name! }).catch((err) => this.logger.warn(`Could not delete ${file.name}: ${err}`));
      },
    };
  }

  private async ask(part: object, pages: number[]): Promise<{ page: number; text: string }[]> {
    const call = () => this.ai.models.generateContent({
      model: this.name,
      contents: [{ role: 'user', parts: [part, { text: PROMPT(pages) }] }],
      config: {
        temperature: 0,
        maxOutputTokens: 32_768,
        ...(/flash/i.test(this.name) ? { thinkingConfig: thinkingOff(this.name) } : {}),
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: { page: { type: Type.INTEGER }, text: { type: Type.STRING } },
            required: ['page', 'text'],
          },
        },
      },
    });
    let last: unknown;
    for (const wait of [0, 5_000, 20_000]) {
      if (wait) await new Promise((r) => setTimeout(r, wait));
      try {
        const res = await call();
        const parsed = JSON.parse(res.text ?? '[]');
        return Array.isArray(parsed) ? parsed : [];
      } catch (err) {
        if (!isOverloaded(err)) throw err;
        last = err;
      }
    }
    throw last;
  }
}

/** Unconfigured is a state: text-layer pages are still indexed, scanned ones are counted as unread. */
export function pageReaderFrom(env: Record<string, string | undefined>, logger = new Logger('ManualPageReader')): PageReader | null {
  const config = geminiConfigFrom(env);
  if (!config) {
    logger.warn('No ASSISTANT_* Gemini configuration: scanned manual pages will not be read, only pages with a text layer.');
    return null;
  }
  return new GeminiPageReader(config, env.MANUAL_READER_MODEL?.trim() || config.model);
}

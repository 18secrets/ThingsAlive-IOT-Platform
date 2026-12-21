import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { ASSET_STORAGE, AssetStorage } from '../assets/asset-storage';
import { EMBEDDING_RUNTIME, Embedder, EmbeddingRuntime } from '../embedding/embedder';
import { EmbeddingProfile } from '../embedding/embedding.entities';
import { runTenantSpanning, withTenantId } from '../scope/tenant-session';
import { chunkPage, stripDocument, stripRunningLines } from './chunker';
import { EquipmentDocument } from './equipment-document.entity';
import { PAGE_READER, PageReader } from './page-reader';
import { PdfUnreadable, extractPdfText, hasUsefulText } from './pdf-text';

export const DEFAULT_INDEXER_TICK_SECONDS = 20;
/** A claim this old is a process that died mid-read; the document goes back to the queue. */
const LEASE_MINUTES = 30;
/** Past this many claims a document is failed rather than retried forever. */
export const MAX_ATTEMPTS = 3;
/** Scanned pages read per document. A cap on spend: a 900-page scan is a decision, not a default. */
export const DEFAULT_PAGE_READ_LIMIT = 400;
const EMBED_BATCH = 16;

export interface Passage { page: number; ordinal: number; text: string; extraction: 'text' | 'read' }

export interface IndexOutcome {
  documentId: string;
  status: 'ready' | 'failed' | 'queued' | 'skipped';
  passages?: number;
  reason?: string;
}

/** What the reader got from a PDF, before anything is written. */
export interface ReadResult {
  pageCount: number;
  pagesText: number;
  pagesRead: number;
  pagesUnreadable: number;
  passages: Passage[];
  note: string | null;
}

/**
 * Reads queued manuals into passages (D68). One document per pass, claimed with SKIP
 * LOCKED so two processes never read the same one.
 *
 * The slow parts — fetching the PDF, parsing it, sending scanned pages to Gemini,
 * embedding — run with no transaction open. D67 is what holding a connection across a
 * slow external call did to this API; the database is touched only to claim, and at the
 * end, in one short transaction, to replace the document's passages and mark it ready.
 *
 * Runs in the API only, by default: it needs the bucket and, for scans, Gemini, and the
 * scheduler service has neither. MANUAL_INDEXER_ENABLED overrides; off under Jest.
 */
@Injectable()
export class ManualIndexerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ManualIndexerService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly ds: DataSource,
    @Inject(ASSET_STORAGE) private readonly storage: AssetStorage,
    @Inject(EMBEDDING_RUNTIME) private readonly runtime: EmbeddingRuntime,
    @Optional() @Inject(PAGE_READER) private readonly reader: PageReader | null,
  ) {}

  onModuleInit(): void {
    const own = `${process.env.MANUAL_INDEXER_ENABLED ?? ''}`.toLowerCase();
    const enabled = own ? own === 'true' : this.storage.configured && process.env.NODE_ENV !== 'test';
    if (!enabled) {
      this.logger.log('Manual indexer off (MANUAL_INDEXER_ENABLED, else on wherever asset storage is configured).');
      return;
    }
    const seconds = Math.max(5, Number(process.env.MANUAL_INDEXER_TICK_SECONDS ?? DEFAULT_INDEXER_TICK_SECONDS));
    this.timer = setInterval(() => void this.tick(), seconds * 1000);
    this.timer.unref?.();
    this.logger.log(`Manual indexer every ${seconds}s; scanned pages ${this.reader ? `read by ${this.reader.name}` : 'not read (no Gemini)'}.`);
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      // Drain what is waiting, one at a time, then rest until the next tick.
      for (let i = 0; i < 10; i++) {
        if (!(await this.runOnce())) break;
      }
    } catch (err) {
      this.logger.error(`Manual indexer pass failed: ${(err as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  /** Claims and indexes the oldest waiting document. Null when nothing is waiting. */
  async runOnce(): Promise<IndexOutcome | null> {
    const doc = await this.claim();
    if (!doc) return null;
    if (doc.attempts > MAX_ATTEMPTS) {
      return this.finishFailed(doc, `Gave up after ${MAX_ATTEMPTS} attempts; the last one did not finish.`);
    }
    let read: ReadResult;
    try {
      const bytes = await this.storage.getBytes(doc.assetKey!);
      read = await this.read(bytes);
    } catch (err) {
      if (err instanceof PdfUnreadable) return this.finishFailed(doc, err.message);
      // Anything else (the bucket, the network) may pass: back to the queue, and the
      // attempt count bounds how often.
      this.logger.warn(`Manual ${doc.id}: ${(err as Error).message}; queued again.`);
      await this.session(doc, (m) => m.query(
        `UPDATE "equipment_document" SET "status" = 'queued', "lease_until" = NULL, "failure_reason" = $2
          WHERE "id" = $1 AND "status" = 'indexing'`, [doc.id, `Retrying: ${(err as Error).message}`.slice(0, 500)]));
      return { documentId: doc.id, status: 'queued', reason: (err as Error).message };
    }
    if (read.passages.length === 0) {
      return this.finishFailed(doc, read.note ?? 'No text could be read from any page.', read);
    }
    const vectors = await this.embed(doc, read.passages);
    return this.finishReady(doc, read, vectors);
  }

  /** The PDF's text layer first; Gemini only for the pages that have none. */
  async read(bytes: Buffer): Promise<ReadResult> {
    const raw = (await extractPdfText(bytes)).pages;
    // Whether a page is a scan is judged on its text layer as printed; headers and
    // footers come off only what is indexed. Judged after stripping, every parts diagram
    // (a caption and callout numbers under the header) counted as a scan, and 26 pages of
    // one manual went to the reader to come back as the same numbers (21 Dec).
    const { pages, running } = stripDocument(raw);
    const passages: Passage[] = [];
    const scanned: number[] = [];
    pages.forEach((text, i) => {
      if (hasUsefulText(raw[i])) chunkPage(text).forEach((t, k) => passages.push({ page: i + 1, ordinal: k, text: t, extraction: 'text' }));
      else scanned.push(i + 1);
    });
    const pagesText = pages.length - scanned.length;
    let pagesRead = 0;
    let note: string | null = null;
    if (scanned.length) {
      const limit = Math.max(0, Number(process.env.MANUAL_PAGE_READ_LIMIT ?? DEFAULT_PAGE_READ_LIMIT));
      const toRead = scanned.slice(0, limit);
      if (!this.reader) {
        note = `${scanned.length} page(s) have no text layer and no page reader is configured.`;
      } else {
        try {
          const got = await this.reader.read(bytes, toRead);
          const asked = new Set(toRead);
          // Only pages it was asked for, checked here rather than trusted to the reader:
          // a page with a text layer read twice, or a page that does not exist, would be
          // cited under a page number that does not say it.
          const answered = [...got.entries()].filter(([page]) => asked.has(page)).sort((a, b) => a[0] - b[0]);
          for (const [page, text] of answered) {
            const chunks = chunkPage(stripRunningLines(text, running));
            if (chunks.length) pagesRead++;
            chunks.forEach((t, k) => passages.push({ page, ordinal: k, text: t, extraction: 'read' }));
          }
        } catch (err) {
          // The text-layer pages still stand: a manual half-indexed is more use than none,
          // and the count below says plainly how much is missing.
          note = `Scanned pages could not be read: ${(err as Error).message}`;
          this.logger.warn(note);
        }
        if (scanned.length > toRead.length) {
          note = [note, `Only the first ${toRead.length} of ${scanned.length} scanned pages were read (MANUAL_PAGE_READ_LIMIT).`]
            .filter(Boolean).join(' ');
        }
      }
    }
    passages.sort((a, b) => a.page - b.page || a.ordinal - b.ordinal);
    return { pageCount: pages.length, pagesText, pagesRead, pagesUnreadable: scanned.length - pagesRead, passages, note };
  }

  /** Vectors under the active profile, or none — the passages are still found by words. */
  private async embed(doc: EquipmentDocument, passages: Passage[]): Promise<{ profileId: string; vectors: number[][] } | null> {
    const profile = await this.ds.getRepository(EmbeddingProfile).findOne({ where: { status: 'active' } });
    if (!profile || !this.runtime.available(profile)) return null;
    let embedder: Embedder;
    try {
      embedder = await this.runtime.forProfile(profile);
    } catch (err) {
      this.logger.warn(`Manual ${doc.id}: no vectors (${(err as Error).message}); lexical search only.`);
      return null;
    }
    const vectors: number[][] = [];
    for (let i = 0; i < passages.length; i += EMBED_BATCH) {
      vectors.push(...await embedder.embed(passages.slice(i, i + EMBED_BATCH).map((p) => embeddingText(doc.title, p))));
    }
    return { profileId: profile.id, vectors };
  }

  private async claim(): Promise<EquipmentDocument | null> {
    const rows: Record<string, unknown>[] = await runTenantSpanning(
      this.ds, 'manual indexer claims the oldest waiting document, whichever account it is',
      (m) => m.query(
        `UPDATE "equipment_document" d
            SET "status" = 'indexing', "lease_until" = now() + make_interval(mins => $1), "attempts" = d."attempts" + 1
          WHERE d."id" = (
            SELECT "id" FROM "equipment_document"
             WHERE "status" = 'queued' OR ("status" = 'indexing' AND "lease_until" < now())
             ORDER BY "created_at" FOR UPDATE SKIP LOCKED LIMIT 1)
          RETURNING d."id"`, [LEASE_MINUTES]),
    );
    // UPDATE ... RETURNING through m.query answers [rows, count] on pg.
    const id = (Array.isArray(rows[0]) ? (rows[0] as Record<string, unknown>[])[0] : rows[0])?.id as string | undefined;
    if (!id) return null;
    return runTenantSpanning(this.ds, 'manual indexer reads the document it claimed',
      (m) => m.getRepository(EquipmentDocument).findOneByOrFail({ id }));
  }

  /** An account's document is written in that account's session; Things Alive's in a spanning one. */
  private session<R>(doc: EquipmentDocument, fn: (m: EntityManager) => Promise<R>): Promise<R> {
    return doc.tenantId
      ? withTenantId(this.ds, doc.tenantId, fn)
      : runTenantSpanning(this.ds, 'manual indexer writes a library class document, which has no account', fn);
  }

  /**
   * Replaces the passages and marks the document ready — only if it is still this
   * claim's. Archived or re-queued meanwhile, the read is dropped: archiving must win.
   */
  private finishReady(
    doc: EquipmentDocument, read: ReadResult, embedded: { profileId: string; vectors: number[][] } | null,
  ): Promise<IndexOutcome> {
    return this.session(doc, async (m) => {
      const [current] = await m.query(
        `SELECT "status", "attempts" FROM "equipment_document" WHERE "id" = $1 FOR UPDATE`, [doc.id]);
      if (current?.status !== 'indexing' || current.attempts !== doc.attempts) {
        return { documentId: doc.id, status: 'skipped' as const, reason: `now ${current?.status ?? 'gone'}` };
      }
      await m.query(`DELETE FROM "equipment_document_chunk" WHERE "document_id" = $1`, [doc.id]);
      for (let i = 0; i < read.passages.length; i++) {
        const p = read.passages[i];
        await m.query(
          `INSERT INTO "equipment_document_chunk"
             ("document_id", "tenant_id", "page", "ordinal", "text", "extraction", "profile_id", "vector")
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::real[])`,
          [doc.id, doc.tenantId, p.page, p.ordinal, p.text, p.extraction,
            embedded?.profileId ?? null, embedded?.vectors[i] ?? null],
        );
      }
      await m.query(
        `UPDATE "equipment_document"
            SET "status" = 'ready', "lease_until" = NULL, "indexed_at" = now(), "failure_reason" = $2,
                "page_count" = $3, "pages_text" = $4, "pages_read" = $5, "pages_unreadable" = $6
          WHERE "id" = $1`,
        [doc.id, read.note, read.pageCount, read.pagesText, read.pagesRead, read.pagesUnreadable],
      );
      this.logger.log(`Manual ${doc.id} ready: ${read.pageCount} pages, ${read.passages.length} passages${embedded ? '' : ', no vectors'}.`);
      return { documentId: doc.id, status: 'ready' as const, passages: read.passages.length };
    });
  }

  private finishFailed(doc: EquipmentDocument, reason: string, read?: ReadResult): Promise<IndexOutcome> {
    return this.session(doc, async (m) => {
      await m.query(
        `UPDATE "equipment_document"
            SET "status" = 'failed', "lease_until" = NULL, "failure_reason" = $2,
                "page_count" = $3, "pages_text" = $4, "pages_read" = $5, "pages_unreadable" = $6
          WHERE "id" = $1 AND "status" = 'indexing'`,
        [doc.id, reason.slice(0, 500), read?.pageCount ?? null, read?.pagesText ?? null, read?.pagesRead ?? null,
          read?.pagesUnreadable ?? null],
      );
      this.logger.warn(`Manual ${doc.id} failed: ${reason}`);
      return { documentId: doc.id, status: 'failed' as const, reason };
    });
  }
}

/** The title rides with every passage: "replace the filter" means little without which machine's manual says it. */
export function embeddingText(title: string, p: { page: number; text: string }): string {
  return `${title}, page ${p.page}\n${p.text}`;
}

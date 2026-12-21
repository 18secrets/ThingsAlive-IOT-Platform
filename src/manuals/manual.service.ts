import {
  BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, Logger, NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import {
  ASSET_STORAGE, AssetStorage, DOCUMENT_CONTENT_TYPES, MAX_DOCUMENT_BYTES, UPLOAD_URL_TTL_SECONDS,
} from '../assets/asset-storage';
import { RequestScope } from '../auth/types/request-scope';
import { AlertEvent } from '../alert/entities/alert-event.entity';
import { AlertRule } from '../alert/entities/alert-rule.entity';
import { EMBEDDING_RUNTIME, EmbeddingRuntime } from '../embedding/embedder';
import { EmbeddingProfile } from '../embedding/embedding.entities';
import { EquipmentProfile } from '../equipment/equipment-profile.entity';
import { runTenantSpanning, withTenantSession } from '../scope/tenant-session';
import { codeTokens, definitionScore, definitionStart, isLegendPage, isNavigationPage } from './chunker';
import { DocumentKind, EquipmentDocument } from './equipment-document.entity';

export interface MachineRef { sourceSystem: string; externalId: string }

export interface DocumentView {
  id: string;
  /** `class`: the library's manual for this machine type, shared by every machine of it. `machine`: this machine's own. */
  scope: 'class' | 'machine';
  classSlug: string | null;
  title: string;
  kind: DocumentKind;
  status: EquipmentDocument['status'];
  sizeBytes: number | null;
  pageCount: number | null;
  /** Pages read from the PDF's text layer, pages read from their image, pages nobody could read. */
  pages: { text: number; read: number; unreadable: number } | null;
  /** Why it failed, or what an otherwise-ready read could not do. */
  note: string | null;
  uploadedAt: string;
  indexedAt: string | null;
}

type MatchedBy = 'meaning' | 'words' | 'definition';

export interface ManualHit {
  rank: number;
  documentId: string;
  title: string;
  kind: DocumentKind;
  scope: 'class' | 'machine';
  page: number;
  /** The passage as stored, so the answer quotes the manual rather than paraphrasing it. */
  text: string;
  /** `read`: the page is a scan, and this text is a model's transcription of it. */
  extraction: 'text' | 'read';
  /** `definition`: a legend line defining the code asked about, or a piece of it. */
  matchedBy: MatchedBy[];
}

export interface ManualSearch {
  query: string;
  method: 'hybrid' | 'words';
  hits: ManualHit[];
  /** What was searched, so "nothing found" is never read as "the manual says nothing". */
  coverage: { documents: number; ready: number; waiting: number; failed: number };
}

const SNIPPET = 900;
/** Each branch's depth before fusion; enough that a passage both branches like surfaces. */
const BRANCH_K = 20;
export const MAX_HITS = 10;
/** Reciprocal-rank fusion's constant, the usual 60: ranks, not scores, so the two branches need no calibration. */
const RRF_K = 60;
/** Fused candidates checked for contents and legend pages before the cut to `limit`. */
const NAV_POOL = 40;
/**
 * The share of its fused score a page about the manual keeps — its contents or its legend.
 * A quarter puts it below a passage either branch ranked in its top 20 alone, so it shows
 * only when little else matched — still findable, never the first answer to "fuel filter".
 */
const NAV_WEIGHT = 0.25;
/** Legend passages put first for a code question — enough for each position of a long one. */
const DEFINITION_HITS = 4;
/** A definition needs two characters of the code: a two-letter piece, or two one-letter ones. */
const DEFINITION_MIN = 2;

/**
 * Equipment manuals (D68): attach, list, open at a page, and search.
 *
 * What a caller may see is decided by row-level security (the migration): an account's
 * own documents, and a library class's documents when the account holds the class. The
 * service adds what the database cannot know — which machines this person is assigned
 * — and nothing else.
 *
 * Search answers ranks and passages, never a similarity: a number between 0 and 1 beside
 * a maintenance step is read as a confidence, and it is not one (G07, as QEMB1).
 */
@Injectable()
export class ManualService {
  private readonly logger = new Logger(ManualService.name);

  constructor(
    private readonly ds: DataSource,
    @Inject(ASSET_STORAGE) private readonly storage: AssetStorage,
    @Inject(EMBEDDING_RUNTIME) private readonly runtime: EmbeddingRuntime,
  ) {}

  // ---------------------------------------------------------------- library class (Things Alive)

  async issueClassUpload(scope: RequestScope, classSlug: string, input: { title: string; kind: DocumentKind; contentType: string }) {
    this.requirePlatform(scope);
    this.requirePdf(input.contentType);
    this.requireStorage();
    // The class guard in the database refuses a slug that names no class.
    const doc = await this.library('uploads a library class manual', (m) => this.insertPending(m, scope, {
      scope: 'class', tenantId: null, classSlug, sourceSystem: null, externalId: null, ...input,
    }));
    return this.uploadAnswer(doc);
  }

  async confirmClass(scope: RequestScope, classSlug: string, id: string): Promise<DocumentView> {
    this.requirePlatform(scope);
    return this.confirmIn((fn) => this.library('confirms a library class manual', fn), id, { classSlug });
  }

  async listClass(scope: RequestScope, classSlug: string, includeArchived = false): Promise<DocumentView[]> {
    this.requirePlatform(scope);
    const rows = await this.library('lists a library class\'s manuals', (m) => m.getRepository(EquipmentDocument).find({
      where: { scope: 'class', classSlug }, order: { createdAt: 'ASC' },
    }));
    return rows.filter((d) => includeArchived || d.status !== 'archived').map(view);
  }

  async classFile(scope: RequestScope, classSlug: string, id: string, page?: number) {
    this.requirePlatform(scope);
    const doc = await this.library('opens a library class manual',
      (m) => m.getRepository(EquipmentDocument).findOne({ where: { id, scope: 'class', classSlug } }));
    return this.fileAnswer(doc, page);
  }

  async requeueClass(scope: RequestScope, classSlug: string, id: string): Promise<DocumentView> {
    this.requirePlatform(scope);
    return this.requeueIn((fn) => this.library('re-reads a library class manual', fn), id, { classSlug });
  }

  async archiveClass(scope: RequestScope, classSlug: string, id: string): Promise<DocumentView> {
    this.requirePlatform(scope);
    return this.archiveIn((fn) => this.library('archives a library class manual', fn), scope, id, { classSlug });
  }

  // ---------------------------------------------------------------- one machine (an account)

  async issueMachineUpload(scope: RequestScope, ref: MachineRef, input: { title: string; kind: DocumentKind; contentType: string }) {
    this.requireAccount(scope);
    this.requirePdf(input.contentType);
    this.requireStorage();
    const doc = await withTenantSession(this.ds, scope, async (m) => {
      await this.machine(m, scope, ref);
      return this.insertPending(m, scope, {
        scope: 'machine', tenantId: scope.tenantId, classSlug: null, ...ref, ...input,
      });
    });
    return this.uploadAnswer(doc);
  }

  async confirmMachine(scope: RequestScope, ref: MachineRef, id: string): Promise<DocumentView> {
    this.requireAccount(scope);
    return this.confirmIn((fn) => withTenantSession(this.ds, scope, async (m) => {
      await this.machine(m, scope, ref);
      return fn(m);
    }), id, ref);
  }

  async requeueMachine(scope: RequestScope, ref: MachineRef, id: string): Promise<DocumentView> {
    this.requireAccount(scope);
    return this.requeueIn((fn) => withTenantSession(this.ds, scope, async (m) => {
      await this.machine(m, scope, ref);
      return fn(m);
    }), id, ref);
  }

  async archiveMachine(scope: RequestScope, ref: MachineRef, id: string): Promise<DocumentView> {
    this.requireAccount(scope);
    return this.archiveIn((fn) => withTenantSession(this.ds, scope, async (m) => {
      await this.machine(m, scope, ref);
      return fn(m);
    }), scope, id, ref);
  }

  /** Everything a machine's page links to: its type's manuals first, then its own. */
  async listForMachine(scope: RequestScope, ref: MachineRef): Promise<DocumentView[]> {
    this.requireAccount(scope);
    return withTenantSession(this.ds, scope, async (m) => {
      const machine = await this.machine(m, scope, ref);
      const docs = await this.documentsFor(m, machine);
      return docs.filter((d) => d.status !== 'archived').map(view);
    });
  }

  /** A short-lived link to the PDF, opening at `page` in any browser viewer. */
  async machineFile(scope: RequestScope, ref: MachineRef, id: string, page?: number) {
    this.requireAccount(scope);
    const doc = await withTenantSession(this.ds, scope, async (m) => {
      const machine = await this.machine(m, scope, ref);
      return (await this.documentsFor(m, machine)).find((d) => d.id === id && d.status !== 'archived') ?? null;
    });
    return this.fileAnswer(doc, page);
  }

  async search(scope: RequestScope, ref: MachineRef, query: string, limit = MAX_HITS): Promise<ManualSearch> {
    this.requireAccount(scope);
    const q = query.trim();
    if (!q) throw new BadRequestException('Say what to look for in the manuals.');
    // The model runs before any transaction opens: its time is not a held connection (D67).
    const semantic = await this.queryVector(q);
    return withTenantSession(this.ds, scope, async (m) => {
      const machine = await this.machine(m, scope, ref);
      return this.searchIn(m, machine, q, semantic, Math.min(Math.max(1, limit), MAX_HITS));
    });
  }

  /**
   * The manual passages behind one alert on this machine: searched with the alert's own
   * words — the rule's name and description, what fired, and the recommended action
   * the account wrote. Nothing is composed or inferred; when no manual covers it, the
   * answer says so with its coverage.
   */
  async referencesForAlert(scope: RequestScope, ref: MachineRef, alertId: string, limit = 5): Promise<ManualSearch & { alertId: string }> {
    this.requireAccount(scope);
    const words = await withTenantSession(this.ds, scope, async (m) => {
      await this.machine(m, scope, ref);
      const event = await m.getRepository(AlertEvent).findOne({ where: { id: alertId, tenantId: scope.tenantId, ...ref } });
      if (!event) throw new NotFoundException('No such alert on this machine.');
      const rule = await m.getRepository(AlertRule).findOne({ where: { id: event.ruleId, tenantId: scope.tenantId } });
      return [event.ruleName, rule?.description, event.summary, rule?.recommendedAction].filter(Boolean).join('. ');
    });
    return { alertId, ...await this.search(scope, ref, words, limit) };
  }

  // ---------------------------------------------------------------- internals

  /**
   * Things Alive's own documents have no account, so no account's session can write
   * them: the policy refuses a NULL tenant on purpose. Staff work on them in a spanning
   * session, which logs its reason; the caller has already been checked as platform.
   */
  private library<R>(reason: string, fn: (m: EntityManager) => Promise<R>): Promise<R> {
    return runTenantSpanning(this.ds, `staff ${reason}`, fn);
  }

  private async insertPending(
    m: EntityManager, scope: RequestScope,
    input: Pick<EquipmentDocument, 'scope' | 'tenantId' | 'classSlug' | 'sourceSystem' | 'externalId' | 'title' | 'kind'> & { contentType: string },
  ): Promise<EquipmentDocument> {
    const repo = m.getRepository(EquipmentDocument);
    const doc = await repo.save(repo.create({
      scope: input.scope, tenantId: input.tenantId, classSlug: input.classSlug,
      sourceSystem: input.sourceSystem, externalId: input.externalId,
      title: input.title.trim(), kind: input.kind, contentType: input.contentType,
      status: 'upload_pending', uploadedBy: scope.userId,
    }));
    // Keyed by the document alone: the class slug or machine code would put a customer's
    // naming into a bucket path, and the row already says what the object belongs to.
    doc.pendingKey = `documents/${doc.id}.pdf`;
    return repo.save(doc);
  }

  private async uploadAnswer(doc: EquipmentDocument) {
    const uploadUrl = await this.storage.presignPut(doc.pendingKey!, doc.contentType);
    return {
      document: view(doc), uploadUrl, method: 'PUT' as const, headers: { 'Content-Type': doc.contentType },
      expiresInSeconds: UPLOAD_URL_TTL_SECONDS,
    };
  }

  /**
   * Idempotent: a second confirm of a confirmed document answers it as it stands. The
   * row lock makes two concurrent confirms one confirm and one answer.
   */
  private async confirmIn(
    run: (fn: (m: EntityManager) => Promise<DocumentView>) => Promise<DocumentView>, id: string, owner: object,
  ): Promise<DocumentView> {
    this.requireStorage();
    return run(async (m) => {
      const doc = await this.lockOwned(m, id, owner);
      if (doc.status !== 'upload_pending') return view(doc);
      const head = await this.storage.head(doc.pendingKey!);
      if (!head) throw new ConflictException({ code: 'upload_missing', message: 'Nothing has been uploaded to the URL yet.' });
      if (head.size > MAX_DOCUMENT_BYTES) {
        throw new BadRequestException(`The PDF is ${Math.ceil(head.size / 1024 / 1024)} MB; the limit is ${MAX_DOCUMENT_BYTES / 1024 / 1024} MB.`);
      }
      if (head.contentType && !(DOCUMENT_CONTENT_TYPES as readonly string[]).includes(head.contentType)) {
        throw new BadRequestException(`The uploaded file is ${head.contentType}, not a PDF.`);
      }
      doc.assetKey = doc.pendingKey;
      doc.pendingKey = null;
      doc.sizeBytes = String(head.size);
      doc.status = 'queued';
      doc.confirmedAt = new Date();
      return view(await m.getRepository(EquipmentDocument).save(doc));
    });
  }

  /** Reads a document again: after a failure, or once a page reader or the model files are in place. */
  private async requeueIn(
    run: (fn: (m: EntityManager) => Promise<DocumentView>) => Promise<DocumentView>, id: string, owner: object,
  ): Promise<DocumentView> {
    return run(async (m) => {
      const doc = await this.lockOwned(m, id, owner);
      if (doc.status === 'queued' || doc.status === 'indexing') return view(doc);
      if (doc.status !== 'ready' && doc.status !== 'failed') {
        throw new ConflictException(`A ${doc.status.replace('_', ' ')} document cannot be read again.`);
      }
      await m.query(
        `UPDATE "equipment_document" SET "status" = 'queued', "attempts" = 0, "lease_until" = NULL WHERE "id" = $1`, [id]);
      return view({ ...doc, status: 'queued', attempts: 0 });
    });
  }

  /** Idempotent. The passages stay, so a recommendation that cited the manual can still show what it cited. */
  private async archiveIn(
    run: (fn: (m: EntityManager) => Promise<DocumentView>) => Promise<DocumentView>, scope: RequestScope, id: string, owner: object,
  ): Promise<DocumentView> {
    return run(async (m) => {
      const doc = await this.lockOwned(m, id, owner);
      if (doc.status === 'archived') return view(doc);
      doc.status = 'archived';
      doc.archivedAt = new Date();
      doc.archivedBy = scope.userId;
      doc.leaseUntil = null;
      return view(await m.getRepository(EquipmentDocument).save(doc));
    });
  }

  private async lockOwned(m: EntityManager, id: string, owner: object): Promise<EquipmentDocument> {
    const doc = await m.getRepository(EquipmentDocument).createQueryBuilder('d')
      .where('d.id = :id', { id }).setLock('pessimistic_write').getOne();
    const matches = doc && Object.entries(owner).every(([k, v]) => (doc as unknown as Record<string, unknown>)[k] === v);
    // A class document seen through a machine is readable, never writable: it is not "this machine's".
    if (!doc || !matches || ('externalId' in owner && doc.scope !== 'machine')) {
      throw new NotFoundException('No such document here.');
    }
    return doc;
  }

  private async fileAnswer(doc: EquipmentDocument | null, page?: number) {
    if (!doc?.assetKey) throw new NotFoundException('No such document here.');
    this.requireStorage();
    if (page !== undefined && (!Number.isInteger(page) || page < 1 || (doc.pageCount !== null && page > doc.pageCount))) {
      throw new BadRequestException(`Page ${page} is not in this document${doc.pageCount ? ` (${doc.pageCount} pages)` : ''}.`);
    }
    const url = await this.storage.readUrl(doc.assetKey);
    // #page=N is the PDF open-parameters fragment: every browser viewer honours it, and a
    // fragment never reaches the server, so it does not disturb the signature.
    return { documentId: doc.id, title: doc.title, page: page ?? null, url, viewerUrl: page ? `${url}#page=${page}` : url };
  }

  /** The machine, if it is this person's to see. Assigned machines narrow it as every machine list does. */
  private async machine(m: EntityManager, scope: RequestScope, ref: MachineRef): Promise<EquipmentProfile> {
    const machine = await m.getRepository(EquipmentProfile).findOne({ where: { tenantId: scope.tenantId, ...ref } });
    if (!machine || (scope.equipmentIds !== undefined && !scope.equipmentIds.includes(ref.externalId))) {
      throw new NotFoundException('No such equipment in this account.');
    }
    return machine;
  }

  private async documentsFor(m: EntityManager, machine: EquipmentProfile): Promise<EquipmentDocument[]> {
    const repo = m.getRepository(EquipmentDocument);
    const own = await repo.find({
      where: { scope: 'machine', tenantId: machine.tenantId, sourceSystem: machine.sourceSystem, externalId: machine.externalId },
      order: { createdAt: 'ASC' },
    });
    const library = machine.equipmentClassSlug
      ? await repo.find({ where: { scope: 'class', classSlug: machine.equipmentClassSlug }, order: { createdAt: 'ASC' } })
      : [];
    return [...library, ...own];
  }

  private async queryVector(q: string): Promise<{ profileId: string; vector: number[] } | null> {
    const profile = await this.ds.getRepository(EmbeddingProfile).findOne({ where: { status: 'active' } });
    if (!profile || !this.runtime.available(profile)) return null;
    try {
      const [vector] = await (await this.runtime.forProfile(profile)).embed([profile.queryPrefix + q]);
      return { profileId: profile.id, vector };
    } catch (err) {
      // Words still work; a search that 500s because the model would not load helps nobody.
      this.logger.warn(`Manual search without meaning: ${(err as Error).message}`);
      return null;
    }
  }

  private async searchIn(
    m: EntityManager, machine: EquipmentProfile, q: string, semantic: { profileId: string; vector: number[] } | null, limit: number,
  ): Promise<ManualSearch> {
    const docs = (await this.documentsFor(m, machine)).filter((d) => d.status !== 'archived');
    const ready = docs.filter((d) => d.status === 'ready');
    const coverage = {
      documents: docs.length,
      ready: ready.length,
      waiting: docs.filter((d) => ['upload_pending', 'queued', 'indexing'].includes(d.status)).length,
      failed: docs.filter((d) => d.status === 'failed').length,
    };
    const method = semantic ? 'hybrid' as const : 'words' as const;
    if (!ready.length) return { query: q, method, hits: [], coverage };
    const ids = ready.map((d) => d.id);

    const byMeaning: { chunk_id: string; rank: number }[] = semantic
      ? await m.query(
        `SELECT "chunk_id", "rank" FROM equipment_document_nearest($1, $2::real[], $3, $4::uuid[]) ORDER BY "rank"`,
        [semantic.profileId, semantic.vector, BRANCH_K, ids])
      : [];
    // websearch_to_tsquery takes what a person types — quotes, "or", a minus — without
    // a syntax error for any of it. OR across words, so one rare part number is enough.
    const byWords: { chunk_id: string; rank: number }[] = await m.query(
      `WITH q AS (SELECT replace(websearch_to_tsquery('english', $1)::text, '&', '|')::tsquery AS tsq)
       SELECT c."id" AS "chunk_id", (row_number() OVER (ORDER BY ts_rank_cd(c."tsv", q.tsq) DESC, c."id"))::int AS "rank"
         FROM "equipment_document_chunk" c, q
        WHERE c."document_id" = ANY ($2::uuid[]) AND c."tsv" @@ q.tsq
        ORDER BY "rank" LIMIT $3`,
      [q, ids, BRANCH_K]);

    const pool = fuse(q, byMeaning, byWords).slice(0, NAV_POOL);
    const ranked = demote(pool, await this.pagesAboutTheManual(m, q, pool.map(([id]) => id)));
    const lookUp = asksForLegend(q) || isBareCode(q);
    const top = definitionsFirst(ranked, lookUp ? await this.definitions(m, ids, codeTokens(q)) : []).slice(0, limit);
    if (!top.length) return { query: q, method, hits: [], coverage };
    const chunks: { id: string; document_id: string; page: number; text: string; extraction: 'text' | 'read' }[] = await m.query(
      `SELECT "id", "document_id", "page", "text", "extraction" FROM "equipment_document_chunk" WHERE "id" = ANY ($1::uuid[])`,
      [top.map(([id]) => id)]);
    const chunkById = new Map(chunks.map((c) => [c.id, c]));
    const docById = new Map(ready.map((d) => [d.id, d]));
    const hits: ManualHit[] = top.flatMap(([id, f], i) => {
      const c = chunkById.get(id);
      const d = c && docById.get(c.document_id);
      if (!c || !d) return [];
      return [{
        rank: i + 1, documentId: d.id, title: d.title, kind: d.kind, scope: d.scope, page: c.page,
        text: excerpt(c.text, f.by.has('definition') ? definitionStart(c.text, codeTokens(q)) : 0),
        extraction: c.extraction, matchedBy: [...f.by].sort(),
      }];
    });
    return { query: q, method, hits, coverage };
  }

  /**
   * The candidates on a page about the manual rather than the machine — its contents or
   * its legend — judged on all of the page's passages, and leaving out the kind the query
   * asks for.
   */
  private async pagesAboutTheManual(m: EntityManager, q: string, ids: string[]): Promise<Set<string>> {
    const contents = !asksForContents(q);
    const legend = !asksForLegend(q);
    if (!ids.length || (!contents && !legend)) return new Set();
    const pages: { id: string; page_text: string }[] = await m.query(
      `SELECT c."id", string_agg(p."text", E'\n' ORDER BY p."ordinal") AS "page_text"
         FROM "equipment_document_chunk" c
         JOIN "equipment_document_chunk" p ON p."document_id" = c."document_id" AND p."page" = c."page"
        WHERE c."id" = ANY ($1::uuid[])
        GROUP BY c."id"`,
      [ids]);
    return new Set(pages
      .filter((r) => (contents && isNavigationPage(r.page_text)) || (legend && isLegendPage(r.page_text)))
      .map((r) => r.id));
  }

  /**
   * Legend passages defining the codes asked about, best first. Neither branch finds them:
   * the legend never prints the whole code, and reads nothing like the question. Legend
   * pages are found by their headings in SQL, confirmed on the whole page here.
   */
  private async definitions(m: EntityManager, ids: string[], tokens: string[]): Promise<{ id: string; score: number }[]> {
    if (!tokens.length) return [];
    const rows: { id: string; document_id: string; page: number; text: string }[] = await m.query(
      `WITH legend AS (
         SELECT "document_id", "page" FROM "equipment_document_chunk"
          WHERE "document_id" = ANY ($1::uuid[])
          GROUP BY "document_id", "page"
         HAVING bool_or("text" ~* '(explanation|abbreviations|glossary|how to use this manual|\(column \(\d+\)\))'))
       SELECT c."id", c."document_id", c."page", c."text"
         FROM "equipment_document_chunk" c JOIN legend l USING ("document_id", "page")
        ORDER BY c."document_id", c."page", c."ordinal"`,
      [ids]);
    const pageText = new Map<string, string>();
    for (const r of rows) {
      const key = `${r.document_id}:${r.page}`;
      pageText.set(key, pageText.has(key) ? `${pageText.get(key)}\n${r.text}` : r.text);
    }
    return rows
      .filter((r) => isLegendPage(pageText.get(`${r.document_id}:${r.page}`)!))
      .map((r) => ({ id: r.id, score: Math.max(...tokens.map((t) => definitionScore(r.text, t))) }))
      // One letter alone is too common to call a definition of anything.
      .filter((d) => d.score >= DEFINITION_MIN)
      .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
      .slice(0, DEFINITION_HITS);
  }

  private requirePdf(contentType: string): void {
    if (!(DOCUMENT_CONTENT_TYPES as readonly string[]).includes(contentType)) {
      throw new BadRequestException(`Content type "${contentType}" is not allowed; manuals are uploaded as ${DOCUMENT_CONTENT_TYPES.join(', ')}.`);
    }
  }

  private requireStorage(): void {
    if (!this.storage.configured) {
      throw new ServiceUnavailableException({ code: 'assets_unavailable', message: 'File storage is not configured on this server.' });
    }
  }

  private requirePlatform(scope: RequestScope): void {
    if (!scope.isPlatformRole) throw new ForbiddenException('Library manuals are managed by Things Alive.');
  }

  /** A machine's manuals live in one account; staff have no machine to attach them to here. */
  private requireAccount(scope: RequestScope): void {
    if (scope.isPlatformRole || !scope.tenantId) {
      throw new ForbiddenException('A machine\'s manuals are opened inside its account. Open it as that account\'s user.');
    }
  }
}

/**
 * Reciprocal-rank fusion of the two branches. A query naming a code — a part number, a
 * fault code, anything with a digit in it — counts the word branch twice: a code matches
 * or it does not, and a page that merely reads like one (a diagram's callout numbers)
 * outranked the only page printing "078504-000" on a tie (21 Dec).
 */
export function fuse(
  query: string, byMeaning: { chunk_id: string; rank: number }[], byWords: { chunk_id: string; rank: number }[],
): [string, { score: number; by: Set<MatchedBy> }][] {
  const wordWeight = /\d/.test(query) ? 2 : 1;
  const fused = new Map<string, { score: number; by: Set<MatchedBy> }>();
  for (const [rows, by, weight] of [[byMeaning, 'meaning', 1], [byWords, 'words', wordWeight]] as const) {
    for (const r of rows) {
      const f = fused.get(r.chunk_id) ?? { score: 0, by: new Set<MatchedBy>() };
      f.score += weight / (RRF_K + r.rank);
      f.by.add(by);
      fused.set(r.chunk_id, f);
    }
  }
  return [...fused.entries()].sort((a, b) => b[1].score - a[1].score || a[0].localeCompare(b[0]));
}

/** Someone looking for the contents page gets it at full weight. */
export function asksForContents(query: string): boolean {
  return /\b(contents|index|list of (figures|illustrations|tables))\b/i.test(query);
}

/**
 * Someone asking what a code or a term means gets the legend at full weight. "Code" alone
 * counts: a fault code is looked up in the legend as often as anywhere.
 */
export function asksForLegend(query: string): boolean {
  return /\b(codes?|abbreviations?|acronyms?|glossary|definitions?|define|means?|meaning|stands? for|legend|symbols?)\b/i.test(query);
}

/**
 * A search that is nothing but codes — "PAOZZ", "SMR code PAOZZ" — is a look-up of what
 * they mean. The assistant sent exactly that first, got only parts rows, and spent every
 * step rephrasing (21 Dec). "PAOZZ nut" is a search for the nut.
 */
export function isBareCode(query: string): boolean {
  const codes = codeTokens(query);
  if (!codes.length) return false;
  const rest = codes.reduce((s, c) => s.split(c).join(' '), query).replace(/\b(codes?|smr|the|a|an|of|for)\b/gi, ' ');
  return !/[a-z0-9]/i.test(rest);
}

/** Contents and legend passages keep NAV_WEIGHT of their score; the rest keep their order. */
export function demote<T extends { score: number }>(fused: [string, T][], nav: Set<string>): [string, T][] {
  if (!nav.size) return fused;
  const weighted = fused.map(([id, f]) => [id, { ...f, score: nav.has(id) ? f.score * NAV_WEIGHT : f.score }] as [string, T]);
  return weighted.sort((a, b) => b[1].score - a[1].score || a[0].localeCompare(b[0]));
}

/**
 * Legend lines that define the code go first: the question was what it means, and they
 * say. The rest follow in their fused order, each passage once.
 */
export function definitionsFirst(
  ranked: [string, { score: number; by: Set<MatchedBy> }][], defs: { id: string }[],
): [string, { score: number; by: Set<MatchedBy> }][] {
  if (!defs.length) return ranked;
  const fusedById = new Map(ranked);
  const first = defs.map((d) => {
    const f = fusedById.get(d.id);
    return [d.id, { score: f?.score ?? 0, by: new Set<MatchedBy>([...(f?.by ?? []), 'definition']) }] as [string, { score: number; by: Set<MatchedBy> }];
  });
  const taken = new Set(defs.map((d) => d.id));
  return [...first, ...ranked.filter(([id]) => !taken.has(id))];
}

/** SNIPPET characters of a passage from `from`, marked where it was cut at either end. */
export function excerpt(text: string, from: number): string {
  const start = text.length - from < SNIPPET ? Math.max(0, text.length - SNIPPET) : from;
  const body = text.slice(start, start + SNIPPET);
  return `${start > 0 ? '…' : ''}${body}${start + SNIPPET < text.length ? '…' : ''}`;
}

function view(d: EquipmentDocument): DocumentView {
  return {
    id: d.id, scope: d.scope, classSlug: d.classSlug, title: d.title, kind: d.kind, status: d.status,
    sizeBytes: d.sizeBytes === null || d.sizeBytes === undefined ? null : Number(d.sizeBytes),
    pageCount: d.pageCount ?? null,
    pages: d.pageCount === null || d.pageCount === undefined
      ? null : { text: d.pagesText ?? 0, read: d.pagesRead ?? 0, unreadable: d.pagesUnreadable ?? 0 },
    note: d.failureReason ?? null,
    uploadedAt: new Date(d.createdAt).toISOString(),
    indexedAt: d.indexedAt ? new Date(d.indexedAt).toISOString() : null,
  };
}


import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { createHash } from 'crypto';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { ASSET_STORAGE, AssetStorage, ObjectHead } from '../src/assets/asset-storage';
import { AssistantTools } from '../src/assistant/assistant-tools';
import { RequestScope } from '../src/auth/types/request-scope';
import { CatalogAuthoringService } from '../src/catalog/services/catalog-authoring.service';
import { Embedder, EmbeddingRuntime } from '../src/embedding/embedder';
import { chunkPage, codePieces, codeTokens, definitionScore, isLegendPage, stripPageLabel, isNavigationPage, MAX_CHARS, runningLines, stripDocument, stripRunningLines } from '../src/manuals/chunker';
import { EquipmentDocument } from '../src/manuals/equipment-document.entity';
import { MAX_ATTEMPTS, ManualIndexerService } from '../src/manuals/manual-indexer.service';
import { ManualService, fuse, isBareCode } from '../src/manuals/manual.service';
import { PageReader } from '../src/manuals/page-reader';
import { extractPdfText, hasUsefulText } from '../src/manuals/pdf-text';
import { createApp } from '../src/main';
import { mintPlatformToken } from '../src/platform/platform-token';
import { withTenantId } from '../src/scope/tenant-session';
import { createTestDataSource, describeDb, undoMigrationNamed } from './db';

const MIGRATION = 'EquipmentDocuments1767700000000';
const SECRET = 'test-secret-equipment-manuals';
const ISSUER = 'things-alive-equipment-manuals-test';
const S3_ENV = {
  ASSET_S3_ENDPOINT: 'http://127.0.0.1:9',
  ASSET_S3_BUCKET: 'ta-manuals',
  ASSET_S3_ACCESS_KEY_ID: 'AKIATESTMANUALS',
  ASSET_S3_SECRET_ACCESS_KEY: 'secret-that-must-never-be-returned',
  ASSET_S3_REGION: 'auto',
};
const SRC = 'ta-2.0';
const CLASS = 'manual-test-genset';
const DIM = 384;
const platform: RequestScope = { tenantId: '', userId: 'deepak', roles: ['master-admin'], isPlatformRole: true };
const acme: RequestScope = { tenantId: 'acme', userId: 'u-acme', roles: ['super admin'], isPlatformRole: false };
const globex: RequestScope = { tenantId: 'globex', userId: 'u-globex', roles: ['super admin'], isPlatformRole: false };

// ------------------------------------------------------------------ fixtures

/**
 * A real PDF, built here rather than checked in, so what each page says is readable in
 * the test. An empty string makes a page with no text layer at all — what a scan is to
 * the reader.
 */
function pdf(pages: string[]): Buffer {
  const objs: string[] = [];
  const kids = pages.map((_, i) => `${3 + i * 2} 0 R`).join(' ');
  objs.push('<< /Type /Catalog /Pages 2 0 R >>');
  objs.push(`<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`);
  const font = 3 + pages.length * 2;
  pages.forEach((text, i) => {
    const lines = text.split('\n').map((l, k) => `BT /F1 11 Tf 50 ${750 - k * 14} Td (${l.replace(/[()\\]/g, '')}) Tj ET`).join('\n');
    const stream = text ? lines : '';
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${4 + i * 2} 0 R /Resources << /Font << /F1 ${font} 0 R >> >> >>`);
    objs.push(`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`);
  });
  objs.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objs.forEach((o, i) => { offsets.push(Buffer.byteLength(out)); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

const COOLANT_PAGE = 'Section 4 Cooling system\nThe engine coolant temperature must not exceed 95 degrees C under load.\n'
  + 'If the coolant temperature alarm sounds, stop the engine and let it cool before opening the radiator cap.\n'
  + 'Check the coolant level and the radiator fins for blockage.';
const BELT_PAGE = 'Section 7 Fan belt\nCheck the fan belt tension every 250 running hours. Deflection should be 10 to 12 mm.\n'
  + 'Replace the belt with part number FB-2291 when it is cracked or glazed.';
/** What the fake reader "sees" on the scanned page. */
const SCANNED_TEXT = 'Section 9 Air filter\nThe air filter restriction indicator turns red when the element is clogged. '
  + 'Clean or replace the air filter element, part AF-7710.';
const MANUAL = pdf([COOLANT_PAGE, '', BELT_PAGE]);

/** A hashed bag of words, normalised: the same stand-in library-embedding.spec uses. */
class BagOfWords implements Embedder {
  async embed(texts: string[]): Promise<number[][]> {
    return texts.map((t) => {
      const v = new Array(DIM).fill(0);
      for (const w of t.toLowerCase().split(/[^a-z0-9]+/).filter((x) => x.length > 2)) {
        v[createHash('sha256').update(w).digest().readUInt16BE(0) % DIM] += 1;
      }
      const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
      return v.map((x) => x / n);
    });
  }
}
const withModel: EmbeddingRuntime = { available: () => true, forProfile: async () => new BagOfWords() };
const noModel: EmbeddingRuntime = { available: () => false, forProfile: async () => { throw new Error('no model'); } };

class FakeReader implements PageReader {
  readonly name = 'fake-reader';
  asked: number[][] = [];
  constructor(private readonly text: Record<number, string>, private readonly fail = false) {}
  async read(_pdf: Buffer, pages: number[]): Promise<Map<number, string>> {
    this.asked.push(pages);
    if (this.fail) throw new Error('reader is down');
    // Also answers for a page it was not asked about: the indexer must drop that.
    return new Map(Object.entries({ ...this.text, 99: 'not asked for' }).map(([k, v]) => [Number(k), v]));
  }
}

/**
 * Equipment manuals (D68): a library class's manuals shared with every account that
 * holds the class, a machine's own documents, read into page-numbered passages and
 * searched by meaning and by words. What is tested is what the database refuses as well
 * as what the service does — visibility is a policy, not a WHERE clause.
 */
describeDb('equipment manuals: upload, read, search and cite', () => {
  let owner: DataSource;
  let app: INestApplication;
  let ds: DataSource;
  let storage: AssetStorage;
  let headResult: ObjectHead | null;
  let bytes: Buffer;

  beforeAll(async () => {
    owner = await createTestDataSource();
    await owner.query(`DROP SCHEMA public CASCADE; CREATE SCHEMA public;`);
    await owner.runMigrations({ transaction: 'all' });
    Object.assign(process.env, S3_ENV, {
      AUTH_JWT_SECRET: SECRET, AUTH_JWT_ISSUER: ISSUER, AUTH_TENANT_CLAIM: 'client_id', CORS_ORIGINS: 'http://localhost:3000',
      EMBEDDING_MODEL_DIR: '/nonexistent-model-dir',
    });
    delete process.env.ASSET_S3_PUBLIC_BASE_URL;
    delete process.env.ASSISTANT_MODEL;
    app = await createApp({ database: true });
    await app.init();
    ds = app.get(DataSource);
    storage = app.get(ASSET_STORAGE);
    // The two network calls, faked; presigning is the real SDK, offline.
    storage.head = async () => headResult;
    storage.getBytes = async () => bytes;
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await owner?.destroy();
    for (const k of [...Object.keys(S3_ENV), 'EMBEDDING_MODEL_DIR']) delete process.env[k];
  });

  beforeEach(async () => {
    await owner.query(`
      TRUNCATE TABLE "equipment_document_chunk", "equipment_document", "alert_event", "alert_rule",
        "client_catalog_entitlement", "equipment_profile", "equipment_class_profile" RESTART IDENTITY CASCADE`);
    await owner.query(`INSERT INTO tenant (tenant_id, name) VALUES ('acme', 'Acme'), ('globex', 'Globex') ON CONFLICT DO NOTHING`);
    await app.get(CatalogAuthoringService).createClass(platform, CLASS, { name: 'Manual test genset', expectedSignals: [] });
    await machine('acme', 'GEN-1', CLASS);
    await machine('globex', 'GX-1', null);
    headResult = { contentType: 'application/pdf', size: MANUAL.length };
    bytes = MANUAL;
  });

  const machine = (tenant: string, code: string, cls: string | null) => owner.query(
    `INSERT INTO equipment_profile (tenant_id, source_system, external_id, name, equipment_class_slug, origin, status, tier, readiness)
       VALUES ($1, $2, $3, $3, $4, 'client', 'active', 'basic', '{}'::jsonb)`, [tenant, SRC, code, cls]);

  const service = (runtime: EmbeddingRuntime = withModel) => new ManualService(ds, storage, runtime);
  const indexer = (reader: PageReader | null = new FakeReader({ 2: SCANNED_TEXT }), runtime: EmbeddingRuntime = withModel) =>
    new ManualIndexerService(ds, storage, runtime, reader);

  /** A class manual, uploaded, confirmed and read. */
  const classManual = async (title = 'Genset operator manual', reader?: PageReader | null) => {
    const { document } = await service().issueClassUpload(platform, CLASS, { title, kind: 'manual', contentType: 'application/pdf' });
    await service().confirmClass(platform, CLASS, document.id);
    await indexer(reader).runOnce();
    return document.id;
  };
  const machineDoc = async (scope = acme, code = 'GEN-1', title = 'GEN-1 service bulletin') => {
    const { document } = await service().issueMachineUpload(scope, { sourceSystem: SRC, externalId: code },
      { title, kind: 'service_bulletin', contentType: 'application/pdf' });
    await service().confirmMachine(scope, { sourceSystem: SRC, externalId: code }, document.id);
    return document.id;
  };
  const gen1 = { sourceSystem: SRC, externalId: 'GEN-1' };

  const bearerPlatform = () => mintPlatformToken({ role: 'master-admin', subject: 'deepak@things-alive.io' }, { secret: SECRET, issuer: ISSUER }).token;
  const bearerTenant = (tenant: string, roles = ['super admin']) => app.get(JwtService).signAsync(
    { sub: '00000000-0000-4000-8000-0000000000f1', client_id: tenant, roles }, { secret: SECRET, issuer: ISSUER });

  // ================================================================ reading a PDF

  describe('reading', () => {
    it('1. reads each page\'s text layer, and a page with none comes back empty', async () => {
      const { pages } = await extractPdfText(MANUAL);
      expect(pages).toHaveLength(3);
      expect(pages[0]).toContain('must not exceed 95 degrees C');
      expect(pages[1]).toBe('');
      expect(pages[2]).toContain('FB-2291');
      expect(pages.map(hasUsefulText)).toEqual([true, false, true]);
    });

    it('2. refuses what is not a PDF, naming why', async () => {
      await expect(extractPdfText(Buffer.from('this is a word document'))).rejects.toThrow(/could not be opened/);
    });

    it('3. a long page splits into passages no longer than the limit, on line boundaries, and none crosses a page', () => {
      const long = Array.from({ length: 40 }, (_, i) => `Step ${i + 1}. Loosen the bolt and check the torque against the table.`).join('\n');
      const chunks = chunkPage(long);
      expect(chunks.length).toBeGreaterThan(1);
      expect(chunks.every((c) => c.length <= MAX_CHARS)).toBe(true);
      expect(chunks.every((c) => c.startsWith('Step '))).toBe(true);
      expect(chunks.join('\n')).toBe(long);
    });

    it('3b. a running header and footer come off every page; the same words inside a page stay', () => {
      const page = (n: number, body: string) => `ARMY TM 9-6115-672-24P\nMARINE CORPS TM 09244A\n${body}\n${n}-1`;
      const pages = [
        page(1, 'Remove the fuel filter element.'),
        page(2, 'The ARMY TM 9-6115-672-24P lists parts by figure.\nInspect the hose clamps.\nTighten the nuts.\nCheck the seals.\nRefit the cover.'),
        page(3, 'Drain the radiator.'), page(4, 'Replace the belt.'), page(5, 'Check the oil level.'),
      ];
      const running = runningLines(pages);
      expect(running).toEqual(new Set(['army tm #-#-#-#p', 'marine corps tm #a', '#-#']));
      expect(stripRunningLines(pages[0], running)).toBe('Remove the fuel filter element.');
      // In the body, not at an edge: kept, header words and all.
      expect(stripRunningLines(pages[1], running)).toContain('The ARMY TM 9-6115-672-24P lists parts by figure.');
      expect(stripRunningLines(pages[1], running)).not.toMatch(/^ARMY/);
      // Too few pages to call anything running.
      expect(runningLines(pages.slice(0, 3)).size).toBe(0);
    });

    it('3b2. a table heading under the page header comes off on the second pass; a page\'s own first line stays', () => {
      const parts = ['Filter element', 'Hose clamp', 'Fan belt', 'Radiator cap', 'Fuel pump'];
      // Four header lines, so the table heading is the fifth: past the edge until the header is gone.
      const pages = parts.map((part, n) => ['TM 9-6115', 'GENERATOR SET', 'MEP-806B', 'CHANGE 2', 'PART NUMBER QTY DESCRIPTION',
        `${part} ${n + 1} each`, `${part} gasket`, `${part} bolt set`, `${part} washer`, `${part} seal`, `${part} nut`].join('\n'));
      expect(runningLines(pages).has('part number qty description')).toBe(false);
      const { pages: out, running } = stripDocument(pages);
      expect(running.has('part number qty description')).toBe(true);
      expect(out[0].split('\n')[0]).toBe('Filter element 1 each');
      expect(out[0].split('\n')).toHaveLength(6);
    });

    it('3c. an indexed manual\'s passages carry no running header; a scan is judged on the page as printed', async () => {
      const hdr = 'GENSET OPERATOR MANUAL TM-77\n';
      bytes = pdf([hdr + COOLANT_PAGE, hdr + BELT_PAGE, hdr + 'Section 8 Battery\nKeep the battery terminals clean and tight.',
        hdr + 'Section 10 Storage\nDrain the fuel before storing the set for more than 30 days.', hdr.trim()]);
      const reader = new FakeReader({ 5: `${hdr}Section 11 Wiring\nThe wiring diagram is on the inside of the control box door.` });
      const id = await classManual('Headed manual', reader);
      expect(reader.asked).toEqual([[5]]);
      const texts: string[] = (await owner.query(
        `SELECT text FROM equipment_document_chunk WHERE document_id = $1 ORDER BY page`, [id])).map((r: { text: string }) => r.text);
      expect(texts).toHaveLength(5);
      expect(texts.some((t) => t.includes('GENSET OPERATOR MANUAL'))).toBe(false);
      expect(texts[4]).toBe('Section 11 Wiring\nThe wiring diagram is on the inside of the control box door.');
    });

    it('3e. a diagram page — a caption and callout numbers under a wordy header — is indexed from its text, not sent to the reader', async () => {
      const hdr = 'ARMY TECHNICAL MANUAL GENERATOR SET MAINTENANCE PARTS\n';
      bytes = pdf([hdr + COOLANT_PAGE, hdr + BELT_PAGE, hdr + 'Figure 4. Housing\n11 8 10 13 12', hdr + 'Section 10 Storage\nDrain the fuel first.']);
      const reader = new FakeReader({});
      const id = await classManual('Diagram manual', reader);
      expect(reader.asked).toEqual([]);
      const [p3] = await owner.query(`SELECT text, extraction FROM equipment_document_chunk WHERE document_id = $1 AND page = 3`, [id]);
      expect(p3).toEqual({ text: 'Figure 4. Housing\n11 8 10 13 12', extraction: 'text' });
    });

    it('3d. upload and download links carry no checksum parameters for the store to trip over', async () => {
      const put = new URL(await storage.presignPut('documents/x.pdf', 'application/pdf'));
      const get = new URL(await storage.readUrl('documents/x.pdf'));
      expect([...put.searchParams.keys()].filter((k) => /checksum/i.test(k))).toEqual([]);
      expect([...get.searchParams.keys()].filter((k) => /checksum/i.test(k))).toEqual([]);
    });

    it('4. indexes text pages as text and the scanned page through the reader, and only the pages asked for', async () => {
      const reader = new FakeReader({ 2: SCANNED_TEXT });
      const id = await classManual('Genset operator manual', reader);
      expect(reader.asked).toEqual([[2]]);
      const doc = await owner.getRepository(EquipmentDocument).findOneByOrFail({ id });
      expect(doc).toMatchObject({ status: 'ready', pageCount: 3, pagesText: 2, pagesRead: 1, pagesUnreadable: 0, failureReason: null });
      const chunks: { page: number; extraction: string; has_vector: boolean }[] = await owner.query(
        `SELECT page, extraction, vector IS NOT NULL AS has_vector FROM equipment_document_chunk WHERE document_id = $1 ORDER BY page`, [id]);
      expect(chunks.map((c) => [c.page, c.extraction, c.has_vector])).toEqual([[1, 'text', true], [2, 'read', true], [3, 'text', true]]);
    });

    it('5. with no reader the scanned page is counted as unread, and the rest is still ready, with a note saying so', async () => {
      const id = await classManual('No reader', null);
      const doc = await owner.getRepository(EquipmentDocument).findOneByOrFail({ id });
      expect(doc).toMatchObject({ status: 'ready', pagesText: 2, pagesRead: 0, pagesUnreadable: 1 });
      expect(doc.failureReason).toMatch(/1 page\(s\) have no text layer and no page reader/);
    });

    it('6. a reader that fails leaves the text pages indexed and says what was missed', async () => {
      const id = await classManual('Reader down', new FakeReader({}, true));
      const doc = await owner.getRepository(EquipmentDocument).findOneByOrFail({ id });
      expect(doc).toMatchObject({ status: 'ready', pagesUnreadable: 1 });
      expect(doc.failureReason).toMatch(/reader is down/);
    });

    it('7. a file that is not a PDF fails with the reason; no passages are written', async () => {
      bytes = Buffer.from('not a pdf at all');
      const id = await classManual('Broken');
      const doc = await owner.getRepository(EquipmentDocument).findOneByOrFail({ id });
      expect(doc.status).toBe('failed');
      expect(doc.failureReason).toMatch(/could not be opened/);
      expect(await owner.query(`SELECT 1 FROM equipment_document_chunk WHERE document_id = $1`, [id])).toHaveLength(0);
    });

    it('8. with no model files, passages are stored without vectors and still found by their words', async () => {
      const { document } = await service().issueClassUpload(platform, CLASS, { title: 'Words only', kind: 'manual', contentType: 'application/pdf' });
      await service().confirmClass(platform, CLASS, document.id);
      await indexer(null, noModel).runOnce();
      expect((await owner.query(`SELECT count(*)::int AS n FROM equipment_document_chunk WHERE vector IS NOT NULL`))[0].n).toBe(0);
      const found = await service(noModel).search(acme, gen1, 'FB-2291 belt');
      expect(found.method).toBe('words');
      expect(found.hits[0]).toMatchObject({ page: 3, matchedBy: ['words'] });
    });

    it('9. a storage error puts the document back in the queue, and it gives up after the attempt limit', async () => {
      const { document } = await service().issueClassUpload(platform, CLASS, { title: 'Flaky', kind: 'manual', contentType: 'application/pdf' });
      await service().confirmClass(platform, CLASS, document.id);
      storage.getBytes = async () => { throw new Error('bucket unreachable'); };
      try {
        for (let i = 0; i < MAX_ATTEMPTS; i++) expect(await indexer().runOnce()).toMatchObject({ status: 'queued' });
        expect(await indexer().runOnce()).toMatchObject({ status: 'failed' });
      } finally {
        storage.getBytes = async () => bytes;
      }
      expect(await indexer().runOnce()).toBeNull();
    });

    it('10. a document archived while it was being read stays archived; the read is dropped', async () => {
      const { document } = await service().issueClassUpload(platform, CLASS, { title: 'Race', kind: 'manual', contentType: 'application/pdf' });
      await service().confirmClass(platform, CLASS, document.id);
      const slow = indexer(null);
      const real = slow.read.bind(slow);
      slow.read = async (b: Buffer) => {
        const out = await real(b);
        await service().archiveClass(platform, CLASS, document.id);
        return out;
      };
      expect(await slow.runOnce()).toMatchObject({ status: 'skipped' });
      expect((await owner.getRepository(EquipmentDocument).findOneByOrFail({ id: document.id })).status).toBe('archived');
      expect(await owner.query(`SELECT 1 FROM equipment_document_chunk WHERE document_id = $1`, [document.id])).toHaveLength(0);
    });
  });

  // ================================================================ the database refuses

  describe('refused by the database', () => {
    const asTenant = (tenant: string, sql: string, params: unknown[] = []) => withTenantId(ds, tenant, (m) => m.query(sql, params));

    it('11. a class document naming no class', async () => {
      await expect(owner.query(
        `INSERT INTO equipment_document (scope, class_slug, title, kind, uploaded_by) VALUES ('class', 'no-such-class', 'x', 'manual', 'u')`,
      )).rejects.toThrow(/no equipment class "no-such-class"/);
    });

    it('12. a machine document naming another account\'s machine', async () => {
      await expect(asTenant('globex',
        `INSERT INTO equipment_document (tenant_id, scope, source_system, external_id, title, kind, uploaded_by)
           VALUES ('globex', 'machine', $1, 'GEN-1', 'x', 'manual', 'u')`, [SRC],
      )).rejects.toThrow(/fk_equipment_document_machine/);
    });

    it('13. an account writing a library document, or writing as another account', async () => {
      await expect(asTenant('acme',
        `INSERT INTO equipment_document (scope, class_slug, title, kind, uploaded_by) VALUES ('class', $1, 'x', 'manual', 'u')`, [CLASS],
      )).rejects.toThrow(/row-level security/);
      await expect(asTenant('acme',
        `INSERT INTO equipment_document (tenant_id, scope, source_system, external_id, title, kind, uploaded_by)
           VALUES ('globex', 'machine', $1, 'GX-1', 'x', 'manual', 'u')`, [SRC],
      )).rejects.toThrow(/row-level security/);
    });

    it('14. an account changing, archiving or re-chunking a library document it can read', async () => {
      const id = await classManual();
      // Readable: acme has a machine of the class.
      expect(await asTenant('acme', `SELECT id FROM equipment_document WHERE id = $1`, [id])).toHaveLength(1);
      // The UPDATE sees no row it may change, so nothing changes.
      await asTenant('acme', `UPDATE equipment_document SET title = 'mine now', status = 'archived', archived_at = now() WHERE id = $1`, [id]);
      await asTenant('acme', `DELETE FROM equipment_document_chunk WHERE document_id = $1`, [id]);
      expect((await owner.getRepository(EquipmentDocument).findOneByOrFail({ id })).title).toBe('Genset operator manual');
      expect((await owner.query(`SELECT count(*)::int AS n FROM equipment_document_chunk WHERE document_id = $1`, [id]))[0].n).toBe(3);
    });

    it('15. deleting a document at all, from an account session', async () => {
      const id = await machineDoc();
      await expect(asTenant('acme', `DELETE FROM equipment_document WHERE id = $1`, [id])).rejects.toThrow(/permission denied/);
    });

    it('16. a passage whose tenant is not its document\'s', async () => {
      const id = await classManual();
      await expect(owner.query(
        `INSERT INTO equipment_document_chunk (document_id, tenant_id, page, ordinal, text, extraction) VALUES ($1, 'acme', 9, 0, 'smuggled', 'text')`, [id],
      )).rejects.toThrow(/tenant acme on a passage of a document whose tenant is none/);
    });

    it('16b. a second passage at the same place in a document, a library one or an account\'s', async () => {
      const lib = await classManual();
      await expect(owner.query(
        `INSERT INTO equipment_document_chunk (document_id, tenant_id, page, ordinal, text, extraction) VALUES ($1, NULL, 1, 0, 'again', 'text')`, [lib],
      )).rejects.toThrow(/page 1 passage 0 of document .* already exists/);
      const own = await machineDoc();
      await indexer().runOnce();
      await expect(asTenant('acme',
        `INSERT INTO equipment_document_chunk (document_id, tenant_id, page, ordinal, text, extraction) VALUES ($1, 'acme', 1, 0, 'again', 'text')`, [own],
      )).rejects.toThrow(/uq_equipment_document_chunk/);
    });

    it('17. re-attaching a document, or un-archiving one', async () => {
      const id = await machineDoc();
      await expect(owner.query(`UPDATE equipment_document SET external_id = 'GEN-2' WHERE id = $1`, [id]))
        .rejects.toThrow(/what a document is attached to never changes/);
      await service().archiveMachine(acme, gen1, id);
      await expect(owner.query(`UPDATE equipment_document SET status = 'queued', archived_at = NULL WHERE id = $1`, [id]))
        .rejects.toThrow(/an archived document stays archived/);
    });
  });

  // ================================================================ who sees what

  describe('visibility', () => {
    it('18. a library manual is seen by an account with a machine of the class, or a live entitlement, and by nobody else', async () => {
      const id = await classManual();
      const sees = async (tenant: string) =>
        (await withTenantId(ds, tenant, (m) => m.query(`SELECT d.id, (SELECT count(*)::int FROM equipment_document_chunk c WHERE c.document_id = d.id) AS n FROM equipment_document d`)));
      expect(await sees('acme')).toEqual([{ id, n: 3 }]);
      expect(await sees('globex')).toEqual([]);
      await owner.query(`INSERT INTO client_catalog_entitlement (tenant_id, equipment_class_slug, granted_by) VALUES ('globex', $1, 'u')`, [CLASS]);
      expect(await sees('globex')).toEqual([{ id, n: 3 }]);
      await owner.query(`UPDATE client_catalog_entitlement SET revoked_at = now(), revoked_by = 'u' WHERE tenant_id = 'globex'`);
      expect(await sees('globex')).toEqual([]);
    });

    it('19. a machine\'s own document, and its passages, are its account\'s alone', async () => {
      const id = await machineDoc();
      await indexer().runOnce();
      const count = (tenant: string) => withTenantId(ds, tenant, async (m) => [
        (await m.query(`SELECT count(*)::int AS n FROM equipment_document WHERE id = $1`, [id]))[0].n,
        (await m.query(`SELECT count(*)::int AS n FROM equipment_document_chunk WHERE document_id = $1`, [id]))[0].n,
      ]);
      expect(await count('acme')).toEqual([1, 3]);
      expect(await count('globex')).toEqual([0, 0]);
    });

    it('20. a person assigned to other machines does not reach this one\'s manuals', async () => {
      await classManual();
      const operator: RequestScope = { ...acme, roles: ['operational'], equipmentIds: ['GEN-9'] };
      await expect(service().listForMachine(operator, gen1)).rejects.toThrow(/No such equipment/);
      await expect(service().search(operator, gen1, 'coolant')).rejects.toThrow(/No such equipment/);
    });

    it('21. an archived library manual disappears from accounts and from search, and the platform still lists it on request', async () => {
      const id = await classManual();
      await service().archiveClass(platform, CLASS, id);
      expect(await service().listForMachine(acme, gen1)).toEqual([]);
      expect((await service().search(acme, gen1, 'coolant temperature')).hits).toEqual([]);
      expect(await service().listClass(platform, CLASS)).toEqual([]);
      expect((await service().listClass(platform, CLASS, true)).map((d) => d.status)).toEqual(['archived']);
    });
  });

  // ================================================================ search and citations

  describe('search', () => {
    it('22. finds the page that answers, cites its document and page, and says how it matched', async () => {
      await classManual();
      const found = await service().search(acme, gen1, 'coolant temperature too high, what should I do');
      expect(found.method).toBe('hybrid');
      expect(found.hits[0]).toMatchObject({ title: 'Genset operator manual', scope: 'class', page: 1, extraction: 'text' });
      expect(found.hits[0].matchedBy).toEqual(['meaning', 'words']);
      expect(found.hits[0].text).toContain('must not exceed 95 degrees C');
      expect(found.coverage).toEqual({ documents: 1, ready: 1, waiting: 0, failed: 0 });
      // Ranks, never a similarity: a 0.83 beside a repair step reads as a confidence.
      expect(JSON.stringify(found)).not.toMatch(/score|similarity|confidence/);
    });

    it('23. a part number finds its page, and a scanned page is found and marked as read by a model', async () => {
      await classManual();
      expect((await service().search(acme, gen1, 'FB-2291')).hits[0]).toMatchObject({ page: 3 });
      expect((await service().search(acme, gen1, 'air filter clogged')).hits[0]).toMatchObject({ page: 2, extraction: 'read' });
    });

    it('24. searches the machine\'s own documents beside its type\'s, and says what is still being read', async () => {
      await classManual();
      await machineDoc();
      const before = await service().search(acme, gen1, 'fan belt');
      expect(before.coverage).toEqual({ documents: 2, ready: 1, waiting: 1, failed: 0 });
      await indexer().runOnce();
      const after = await service().search(acme, gen1, 'fan belt tension');
      expect(new Set(after.hits.filter((h) => h.page === 3).map((h) => h.scope))).toEqual(new Set(['class', 'machine']));
    });

    it('24b. a query naming a code puts the page printing it first, even when another page reads more like it', () => {
      const meaning = [{ chunk_id: 'diagram', rank: 1 }, { chunk_id: 'pin-page', rank: 2 }];
      const words = [{ chunk_id: 'pin-page', rank: 1 }];
      expect(fuse('078504-000', meaning, [{ chunk_id: 'pin-page', rank: 1 }]).map(([id]) => id)[0]).toBe('pin-page');
      // Plain words: the branches weigh the same, and agreement still wins.
      expect(fuse('radiator cap', meaning, words).map(([id]) => id)[0]).toBe('pin-page');
      expect(fuse('radiator cap', [{ chunk_id: 'a', rank: 1 }], [{ chunk_id: 'b', rank: 1 }]).map(([id]) => id)).toEqual(['a', 'b']);
      expect(fuse('part 7710', [{ chunk_id: 'a', rank: 1 }], [{ chunk_id: 'b', rank: 1 }]).map(([id]) => id)).toEqual(['b', 'a']);
    });

    it('24c. a contents page is told from a parts page and a part-number index', () => {
      expect(isNavigationPage('iv\nTABLE OF CONTENTS - continued\nGROUP 0502 RADIATOR\nNo Parts Authorized')).toBe(true);
      expect(isNavigationPage('List of Figures\nFigure 1 Generator')).toBe(true);
      // No heading, but five entries ending in a page label: the first page of a contents list.
      expect(isNavigationPage([1, 2, 3, 4, 5].map((n) => `Figure ${n} Housing ...............${n}-1`).join('\n'))).toBe(true);
      // Parts rows have dot leaders too, ending in a quantity.
      expect(isNavigationPage([1, 2, 3, 4, 5, 6].map((n) => `${n} PAOZZ 30554 88-2079${n} NUT,HEXAGON..........${n}`).join('\n'))).toBe(false);
      expect(isNavigationPage('PART NUMBER INDEX\nCAGEC PART NUMBER STOCK NUMBER FIG. ITEM\n30554 88-21610 21 35')).toBe(false);
      // A sentence pointing at the contents is not one.
      expect(isNavigationPage('Find the radiator in the table of contents before you start.')).toBe(false);
    });

    it('24d. a contents page that names the system ranks below the page about it, unless the contents are asked for', async () => {
      bytes = pdf([
        // Without the demotion this page wins both branches: it says "fuel filter" five times.
        'TABLE OF CONTENTS\nFuel filter ......2-1\nFuel filter housing ......2-1\nFuel filter element ......2-2\n'
          + 'Fuel filter gasket ......2-2\nFuel filter drain ......2-3',
        'Section 2\nEvery 500 hours, replace the fuel filter element and prime the pump before starting the engine again.',
        'Section 1 Cooling system\nCheck the radiator coolant level daily.',
      ]);
      await classManual('Contents manual', null);
      const hits = (await service().search(acme, gen1, 'fuel filter')).hits;
      expect(hits[0].page).toBe(2);
      expect(hits.map((h) => h.page)).toContain(1);
      expect((await service().search(acme, gen1, 'fuel filter in the contents')).hits[0].page).toBe(1);
    });

    it('24e. a legend page is told from a diagram and a safety page', () => {
      expect(isLegendPage('xi\nCode Explanation\nAO - (Assembled by unit) Items with these codes')).toBe(true);
      expect(isLegendPage('b. SMR CODE (Column (2)). The Source, Maintenance, and Recoverability code')).toBe(true);
      expect(isLegendPage('List of Abbreviations\nAC alternating current')).toBe(true);
      expect(isLegendPage('Glossary')).toBe(true);
      // A wiring diagram has a legend; it is still the diagram.
      expect(isLegendPage('Figure 7 Wiring diagram\nLegend\nB battery\nK1 relay')).toBe(false);
      expect(isLegendPage('WARNING\nHigh voltage is used in this equipment. Death on contact may result.')).toBe(false);
    });

    it('24f. a legend that uses the part words ranks below the parts page, unless a code is asked about', async () => {
      bytes = pdf([
        // Without the demotion this page wins: "air cleaner assembly" three times, in passing.
        'Code Explanation\nAO - Air cleaner assembly by unit. AF - Air cleaner assembly by support.\n'
          + 'AD - Air cleaner assembly by depot. XA - Do not requisition.',
        'Group 0402\nThe air cleaner assembly is replaced as one part, 88-21046.',
      ]);
      await classManual('Legend manual', null);
      expect((await service().search(acme, gen1, 'air cleaner assembly')).hits[0].page).toBe(2);
      expect((await service().search(acme, gen1, 'what does code AO mean for the air cleaner assembly')).hits[0].page).toBe(1);
    });

    it('24g. a code is split into the pieces a legend defines, and only an entry at a line\'s start counts', () => {
      expect(codeTokens('what does SMR code PAOZZ mean')).toEqual(['SMR', 'PAOZZ']);
      expect(codeTokens('fault P0420 and 1200 rpm, what does this mean')).toEqual(['P0420']);
      expect(codePieces('PAOZZ')).toEqual(['PAOZZ', 'PA', 'AO', 'OZ', 'ZZ', 'P', 'A', 'O', 'Z']);
      expect(definitionScore('Code Explanation\nPA\nPB Stocked items; use the NSN.', 'PAOZZ')).toBe(2);
      // The whole code, counted double; "X" is not an entry here, "XB" is.
      expect(definitionScore('XB - If an "XB" item is not available from salvage', 'XB')).toBe(4);
      // In a sentence, not an entry: nothing defined.
      expect(definitionScore('Order the PA item from the higher category.', 'PAOZZ')).toBe(0);
    });

    it('24h. asked what a code means, the legend lines defining its pieces come first, marked as definitions', async () => {
      bytes = pdf([
        'Group 03\n1 PAOZZ 30554 88-20791 NUT,HEXAGON......6\n2 PAOZZ 30554 88-20792 BOLT......4\n3 PAOZZ 30554 88-20793 WASHER......2',
        'b. SMR CODE (Column (2)). A five-position code.\nCode Explanation\nPA Stocked items; requisition by NSN.\nKD Part of a kit.',
        'Maintenance Code\nCode Application/Explanation\nO Unit can remove, replace and use the item.\nZ Nonrepairable. Condemn and dispose.',
      ]);
      await classManual('Code manual', null);
      const hits = (await service().search(acme, gen1, 'what does SMR code PAOZZ mean')).hits;
      expect(hits.slice(0, 2).map((h) => h.page).sort()).toEqual([2, 3]);
      expect(hits[0].matchedBy).toContain('definition');
      expect(hits.map((h) => h.page)).toContain(1);
      // A bare code is a look-up too — the assistant's first search was exactly this.
      expect((await service().search(acme, gen1, 'PAOZZ')).hits[0].matchedBy).toContain('definition');
      // Not a question about a code: no legend lookup, the parts page leads.
      expect((await service().search(acme, gen1, 'PAOZZ nut')).hits[0].page).toBe(1);
      expect([isBareCode('PAOZZ'), isBareCode('SMR code PAOZZ'), isBareCode('PAOZZ nut'), isBareCode('fuel filter')])
        .toEqual([true, true, false, false]);
    });

    it('24h2. a definition hit\'s excerpt starts at the definition, not the preamble above it', async () => {
      // Fifteen lines of preamble: past the 900-character excerpt, inside one 1200-character passage.
      const preamble = ['b. SMR CODE (Column (2)).', ...Array.from({ length: 14 }, (_, i) => `Line ${i + 1}: the source, maintenance and recoverability code is set out below.`)].join('\n');
      bytes = pdf([`${preamble}\nCode Explanation\nPA Stocked items; requisition by NSN.\nKD Part of a kit.`]);
      await classManual('Long legend', null);
      const [hit] = (await service().search(acme, gen1, 'what does PAOZZ mean')).hits;
      expect(hit.matchedBy).toContain('definition');
      expect(hit.text).toContain('PA Stocked items; requisition by NSN.');
      expect(hit.text.startsWith('…')).toBe(true);
      expect(hit.text).not.toContain('Line 1:');
      // The same passage found by its words starts at the top.
      expect((await service().search(acme, gen1, 'recoverability code explained')).hits[0].text.startsWith('b. SMR CODE')).toBe(true);
    });

    it('24i. a page\'s own label comes off its first or last line, and nothing else that looks like a number', () => {
      expect(stripPageLabel('xi\nCode Explanation\nAO - Assembled by unit')).toBe('Code Explanation\nAO - Assembled by unit');
      expect(stripPageLabel('Torque the bolts.\nTighten to 45 Nm.\n12\n')).toBe('Torque the bolts.\nTighten to 45 Nm.');
      expect(stripPageLabel('Step 1\n12\nStep 2')).toBe('Step 1\n12\nStep 2');
      const { pages } = stripDocument(['iv\nCooling', 'v\nFuel', 'vi\nBelts', 'vii\nOil']);
      expect(pages).toEqual(['Cooling', 'Fuel', 'Belts', 'Oil']);
    });

    it('25. a machine with no manuals answers no hits and zero coverage, not an error', async () => {
      expect(await service().search(acme, gen1, 'coolant')).toMatchObject({ hits: [], coverage: { documents: 0, ready: 0 } });
    });

    it('26. an alert\'s references are searched with the alert\'s own words, and only on its machine', async () => {
      await classManual();
      const [rule] = await owner.query(
        `INSERT INTO alert_rule (tenant_id, slug, name, description, recommended_action, trigger, params, enabled)
           VALUES ('acme', 'coolant-high', 'Coolant temperature high', 'Coolant above limit',
                   'Stop the engine and check the radiator', 'signal-threshold', '{"signal":"coolant_temp_c","max":95}', false)
         RETURNING id`);
      const [alert] = await owner.query(
        `INSERT INTO alert_event (tenant_id, rule_id, rule_name, source_system, external_id, severity, summary, evidence, state, fired_at)
           VALUES ('acme', $1, 'Coolant temperature high', $2, 'GEN-1', 'high', 'Coolant 101 C', '{}'::jsonb, 'open', now())
         RETURNING id`, [rule.id, SRC]);
      const refs = await service().referencesForAlert(acme, gen1, alert.id);
      expect(refs.query).toContain('Stop the engine and check the radiator');
      expect(refs.hits[0]).toMatchObject({ page: 1 });
      await expect(service().referencesForAlert(globex, { sourceSystem: SRC, externalId: 'GX-1' }, alert.id))
        .rejects.toThrow(/No such alert on this machine/);
    });

    it('27. the assistant\'s search_manuals tool answers from the same search, by machine code', async () => {
      await classManual();
      const tools = app.get(AssistantTools);
      expect(tools.available(acme).map((t) => t.name)).toContain('search_manuals');
      const out = await tools.run(acme, 'search_manuals', { code: 'GEN-1', query: 'radiator cap coolant' }) as { hits: { page: number; title: string }[] };
      expect(out.hits[0]).toMatchObject({ page: 1, title: 'Genset operator manual' });
    });
  });

  // ================================================================ the upload flow

  describe('upload, confirm, open', () => {
    it('28. refuses anything but a PDF, and an upload that never arrived', async () => {
      await expect(service().issueClassUpload(platform, CLASS, { title: 'x', kind: 'manual', contentType: 'image/png' }))
        .rejects.toThrow(/"image\/png" is not allowed/);
      const { document } = await service().issueClassUpload(platform, CLASS, { title: 'x', kind: 'manual', contentType: 'application/pdf' });
      headResult = null;
      await expect(service().confirmClass(platform, CLASS, document.id)).rejects.toMatchObject({ response: { code: 'upload_missing' } });
      headResult = { contentType: 'application/pdf', size: 300 * 1024 * 1024 };
      await expect(service().confirmClass(platform, CLASS, document.id)).rejects.toThrow(/the limit is 200 MB/);
    });

    it('29. two confirms at once: both answer, the document is confirmed once', async () => {
      const { document } = await service().issueMachineUpload(acme, gen1, { title: 'x', kind: 'manual', contentType: 'application/pdf' });
      const results = await Promise.allSettled([
        service().confirmMachine(acme, gen1, document.id), service().confirmMachine(acme, gen1, document.id),
      ]);
      expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
      expect(results.map((r) => (r as PromiseFulfilledResult<{ status: string }>).value.status)).toEqual(['queued', 'queued']);
      const [row] = await owner.query(`SELECT status, confirmed_at, asset_key, pending_key FROM equipment_document WHERE id = $1`, [document.id]);
      expect(row).toMatchObject({ status: 'queued', asset_key: `documents/${document.id}.pdf`, pending_key: null });
      // Confirmed once: a second confirm that wrote would have moved confirmed_at.
      const again = await service().confirmMachine(acme, gen1, document.id);
      expect(again.status).toBe('queued');
      expect((await owner.query(`SELECT confirmed_at FROM equipment_document WHERE id = $1`, [document.id]))[0].confirmed_at)
        .toEqual(row.confirmed_at);
    });

    it('30. two archives at once: both answer, archived once, by the first', async () => {
      const id = await machineDoc();
      const results = await Promise.allSettled([service().archiveMachine(acme, gen1, id), service().archiveMachine(acme, gen1, id)]);
      expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
      const rows = await owner.query(`SELECT status, archived_at FROM equipment_document WHERE id = $1`, [id]);
      expect(rows).toEqual([{ status: 'archived', archived_at: expect.any(Date) }]);
    });

    it('31. a library manual is read-only through a machine: it opens, but cannot be archived there', async () => {
      const id = await classManual();
      const file = await service().machineFile(acme, gen1, id, 3);
      expect(file.viewerUrl).toBe(`${file.url}#page=3`);
      expect(file.url).toContain(`documents/${id}.pdf`);
      expect(file.url).not.toContain('secret-that-must-never-be-returned');
      await expect(service().machineFile(acme, gen1, id, 4)).rejects.toThrow(/Page 4 is not in this document \(3 pages\)/);
      await expect(service().archiveMachine(acme, gen1, id)).rejects.toThrow(/No such document here/);
    });

    it('32. a failed document can be read again, and a re-read replaces its passages rather than adding to them', async () => {
      bytes = Buffer.from('broken');
      const id = await classManual();
      bytes = MANUAL;
      expect((await service().requeueClass(platform, CLASS, id)).status).toBe('queued');
      await indexer().runOnce();
      await service().requeueClass(platform, CLASS, id);
      await indexer().runOnce();
      expect((await owner.query(`SELECT count(*)::int AS n FROM equipment_document_chunk WHERE document_id = $1`, [id]))[0].n).toBe(3);
    });
  });

  describe('over HTTP', () => {
    it('33. Things Alive uploads a class manual; an account lists it on its machine, searches it and opens a page', async () => {
      const server = app.getHttpServer();
      const staff = `Bearer ${bearerPlatform()}`;
      const up = await request(server).post(`/api/v1/platform/catalog/equipment-classes/${CLASS}/documents/upload-url`)
        .set('Authorization', staff).send({ title: 'Genset manual', kind: 'manual', contentType: 'application/pdf' });
      expect(up.status).toBe(201);
      expect(up.body).toMatchObject({ method: 'PUT', headers: { 'Content-Type': 'application/pdf' }, document: { status: 'upload_pending' } });
      const id = up.body.document.id;
      const confirmed = await request(server).post(`/api/v1/platform/catalog/equipment-classes/${CLASS}/documents/${id}/confirm`)
        .set('Authorization', staff);
      expect(confirmed.status).toBe(200);
      expect(confirmed.body.status).toBe('queued');
      await indexer().runOnce();

      const tenant = `Bearer ${await bearerTenant('acme')}`;
      const list = await request(server).get(`/api/v1/equipment/${SRC}/GEN-1/documents`).set('Authorization', tenant);
      expect(list.status).toBe(200);
      expect(list.body).toEqual([expect.objectContaining({ id, scope: 'class', status: 'ready', pageCount: 3, pages: { text: 2, read: 1, unreadable: 0 } })]);

      // The app's own embedder has no model files here: words only, and still found.
      const found = await request(server).get(`/api/v1/equipment/${SRC}/GEN-1/manual-search`).query({ q: 'fan belt tension' })
        .set('Authorization', tenant);
      expect(found.status).toBe(200);
      expect(found.body).toMatchObject({ method: 'words', hits: [expect.objectContaining({ page: 3, documentId: id })] });

      const file = await request(server).get(`/api/v1/equipment/${SRC}/GEN-1/documents/${id}/file`).query({ page: 3 })
        .set('Authorization', tenant);
      expect(file.status).toBe(200);
      expect(file.body.viewerUrl).toMatch(/#page=3$/);
    });

    it('34. an account cannot manage library manuals, and a viewer cannot attach a document to a machine', async () => {
      const server = app.getHttpServer();
      const tenant = `Bearer ${await bearerTenant('acme')}`;
      const asTenant = await request(server).post(`/api/v1/platform/catalog/equipment-classes/${CLASS}/documents/upload-url`)
        .set('Authorization', tenant).send({ title: 'x', kind: 'manual', contentType: 'application/pdf' });
      expect(asTenant.status).toBe(403);
      const viewer = `Bearer ${await bearerTenant('acme', ['operational'])}`;
      const attach = await request(server).post(`/api/v1/equipment/${SRC}/GEN-1/documents/upload-url`)
        .set('Authorization', viewer).send({ title: 'x', kind: 'manual', contentType: 'application/pdf' });
      expect(attach.status).toBe(403);
      expect(await owner.getRepository(EquipmentDocument).count()).toBe(0);
    });

    it('35. refuses an unknown kind, and a search with nothing to look for', async () => {
      const server = app.getHttpServer();
      const tenant = `Bearer ${await bearerTenant('acme')}`;
      const kind = await request(server).post(`/api/v1/equipment/${SRC}/GEN-1/documents/upload-url`)
        .set('Authorization', tenant).send({ title: 'x', kind: 'brochure', contentType: 'application/pdf' });
      expect(kind.status).toBe(400);
      const empty = await request(server).get(`/api/v1/equipment/${SRC}/GEN-1/manual-search`).query({ q: '' }).set('Authorization', tenant);
      expect(empty.status).toBe(400);
    });
  });

  it('35b. an upload that never finished can be archived, a library one or a machine\'s', async () => {
    const lib = await service().issueClassUpload(platform, CLASS, { title: 'abandoned', kind: 'manual', contentType: 'application/pdf' });
    expect((await service().archiveClass(platform, CLASS, lib.document.id)).status).toBe('archived');
    const own = await service().issueMachineUpload(acme, gen1, { title: 'abandoned', kind: 'manual', contentType: 'application/pdf' });
    expect((await service().archiveMachine(acme, gen1, own.document.id)).status).toBe('archived');
    // Still refused: a document past the upload with no object behind it.
    await expect(owner.query(`UPDATE equipment_document SET status = 'queued' WHERE id = $1`, [lib.document.id]))
      .rejects.toThrow(/an archived document stays archived/);
    await expect(owner.query(
      `INSERT INTO equipment_document (scope, class_slug, title, kind, uploaded_by, status) VALUES ('class', $1, 'x', 'manual', 'u', 'queued')`, [CLASS],
    )).rejects.toThrow(/ck_equipment_document_confirmed/);
  });

  // Last two: they take the schema down past these migrations.
  it('35c. the archive-unconfirmed migration comes down, refusing while an archived upload has no file, and goes back up', async () => {
    await service().issueClassUpload(platform, CLASS, { title: 'abandoned', kind: 'manual', contentType: 'application/pdf' })
      .then((u) => service().archiveClass(platform, CLASS, u.document.id));
    await expect(undoMigrationNamed(owner, 'EquipmentDocumentArchiveUnconfirmed1767710000000')).rejects.toThrow(/ck_equipment_document_confirmed/);
    await owner.query(`DELETE FROM equipment_document`);
    await undoMigrationNamed(owner, 'EquipmentDocumentArchiveUnconfirmed1767710000000');
    expect((await owner.query(`SELECT name FROM migrations ORDER BY id DESC LIMIT 1`))[0].name).toBe(MIGRATION);
    await owner.runMigrations({ transaction: 'all' });
  });

  it('36. the migration comes down cleanly and goes back up', async () => {
    await undoMigrationNamed(owner, MIGRATION);
    const [t] = await owner.query(`SELECT to_regclass('equipment_document') AS d, to_regclass('equipment_document_chunk') AS c`);
    expect(t).toEqual({ d: null, c: null });
    await owner.runMigrations({ transaction: 'all' });
    expect((await owner.query(`SELECT to_regclass('equipment_document')::text AS d`))[0].d).toBe('equipment_document');
  });
});

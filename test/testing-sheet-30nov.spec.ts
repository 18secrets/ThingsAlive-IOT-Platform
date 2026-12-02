import { INestApplication } from '@nestjs/common';
import { Workbook } from 'exceljs';
import { DataSource } from 'typeorm';
import { AssistantProposalService } from '../src/assistant/assistant-proposal.service';
import { RequestScope } from '../src/auth/types/request-scope';
import { CatalogImportApplyService } from '../src/catalog-import/services/catalog-import-apply.service';
import { CatalogImportDiffService } from '../src/catalog-import/services/catalog-import-diff.service';
import { CatalogImportValidatorService } from '../src/catalog-import/services/catalog-import-validator.service';
import { CatalogTemplateService } from '../src/catalog-import/services/catalog-template.service';
import { WorkbookParserService } from '../src/catalog-import/services/workbook-parser.service';
import { createApp } from '../src/main';
import { createTestDataSource, describeDb, undoMigrationNamed } from './db';

/**
 * The testing sheet's re-opened rows of 30 Nov: TC_283 (a machine name holding the field
 * after it) and TC_287 (a refused machine type row whose signals were applied anyway).
 * TC_295 is the bindings screen's alone and has no server change.
 *
 * TC_287 goes through the real upload path — template, parser, validator — because the
 * fault was between the two passes, where the 27 Nov test, which inserted rows already
 * marked invalid, could not see it.
 */
describeDb('testing sheet 30 Nov', () => {
  let owner: DataSource;
  let app: INestApplication;

  const acme: RequestScope = { tenantId: 'acme', userId: 'u-acme', roles: ['admin'], isPlatformRole: false };

  beforeAll(async () => {
    owner = await createTestDataSource();
    await owner.query(`DROP SCHEMA public CASCADE; CREATE SCHEMA public;`);
    await owner.runMigrations({ transaction: 'all' });
    process.env.AUTH_JWT_SECRET = 'test-secret-30nov';
    process.env.AUTH_JWT_ISSUER = 'things-alive-30nov-test';
    process.env.AUTH_TENANT_CLAIM = 'client_id';
    process.env.CORS_ORIGINS = 'http://localhost:3000';
    for (const k of ['ASSISTANT_VERTEX_PROJECT', 'ASSISTANT_VERTEX_LOCATION', 'ASSISTANT_MODEL', 'ASSISTANT_GEMINI_API_KEY']) {
      delete process.env[k];
    }
    app = await createApp({ database: true });
    await app.init();
  }, 60_000);

  afterAll(async () => { await app?.close(); await owner?.destroy(); });

  describe('TC_283: a machine name with the next field folded into it', () => {
    let proposals: AssistantProposalService;

    beforeAll(() => { proposals = app.get(AssistantProposalService); });

    beforeEach(async () => {
      await owner.query(
        `TRUNCATE TABLE "assistant_proposal", "assistant_usage", "equipment_placement_event", "equipment_profile",
          "client_equipment_class", "plant" CASCADE`,
      );
      await owner.query(
        `INSERT INTO client_equipment_class (tenant_id, slug, name) VALUES ('acme', 'qa-blk-excavator', 'QA-BLK Excavator')`,
      );
    });

    it('is cut back to the name when the type is also given, and saved that way', async () => {
      const p = await proposals.propose(acme, 'create_equipment', {
        code: 'RT-001', name: 'RT Unit 001, type QA-BLK Excavator', classSlug: 'qa-blk-excavator',
      });
      expect(p.payload).toMatchObject({ name: 'RT Unit 001', classSlug: 'qa-blk-excavator' });
      expect(p.summary).toBe('Add the machine "RT Unit 001" (code RT-001), type QA-BLK Excavator, with no site yet.');
      await proposals.confirm(acme, p.id);
      expect(await owner.query(`SELECT name FROM equipment_profile WHERE external_id = 'RT-001'`))
        .toEqual([{ name: 'RT Unit 001' }]);
    });

    it('is cut when the part after the comma is the type\'s own name, with no word before it', async () => {
      const p = await proposals.propose(acme, 'create_equipment', {
        code: 'RT-002', name: 'RT Unit 002, QA-BLK Excavator', classSlug: 'qa-blk-excavator',
      });
      expect(p.payload).toMatchObject({ name: 'RT Unit 002' });
    });

    it('is refused, saying where it goes, when the type is only in the name: cutting would lose it', async () => {
      await expect(proposals.propose(acme, 'create_equipment', { code: 'RT-003', name: 'RT Unit 003, type QA-BLK Excavator' }))
        .rejects.toThrow(/also holds the machine type \("type QA-BLK Excavator"\)\. Put it in classSlug/);
      expect((await owner.query(`SELECT count(*)::int AS n FROM assistant_proposal`))[0].n).toBe(0);
    });

    it('keeps the name exactly as written up to the field, its own commas and semicolons included', async () => {
      const p = await proposals.propose(acme, 'create_equipment', {
        code: 'GEN-8', name: 'Genset 8; Bay 2, serial SN-9', serialNumber: 'SN-9',
      });
      expect(p.payload).toMatchObject({ name: 'Genset 8; Bay 2', serialNumber: 'SN-9' });
    });

    it('leaves a name with a comma and no field after it alone', async () => {
      const p = await proposals.propose(acme, 'create_equipment', { code: 'GEN-9', name: 'Genset 9, Bay 2' });
      expect(p.payload).toMatchObject({ name: 'Genset 9, Bay 2' });
    });
  });

  describe('TC_287: a machine type row the parser refused', () => {
    const EXISTING = 'tc287-genset';
    const SIGNALS = ['coolant_temp_c', 'oil_pressure_kpa', 'fuel_level_pct', 'engine_rpm'];

    /** The current template, emptied of its examples, with one class row and four signals. */
    const workbook = async (classRow: Record<string, unknown>, classSlug: string): Promise<Buffer> => {
      const wb = new Workbook();
      // exceljs types its Buffer against an older @types/node, as the parser notes.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await wb.xlsx.load((await app.get(CatalogTemplateService).build()) as any);
      for (const ws of wb.worksheets) {
        if (ws.name !== '_meta' && ws.rowCount > 1) ws.spliceRows(2, ws.rowCount - 1);
      }
      const put = (sheet: string, values: Record<string, unknown>) => {
        const ws = wb.getWorksheet(sheet)!;
        const row: unknown[] = [];
        ws.getRow(1).eachCell((c, i) => { if (String(c.value) in values) row[i] = values[String(c.value)]; });
        ws.addRow(row);
      };
      put('equipment_class', classRow);
      for (const s of SIGNALS) put('signal', { class_slug: classSlug, signal: s, unit: s.split('_').pop(), required: true });
      return Buffer.from(await wb.xlsx.writeBuffer());
    };

    /** As the upload endpoint does it: parse, then validate. */
    const upload = async (buf: Buffer): Promise<string> => {
      const { id } = await app.get(WorkbookParserService).parse(buf, 'tc287.xlsx', 'u-master');
      await app.get(CatalogImportValidatorService).validate(id);
      return id;
    };
    const classRow = async (batchId: string) => (await owner.query(
      `SELECT status, rejected_at_parse, message FROM catalog_import_row WHERE batch_id = $1 AND sheet = 'equipment_class'`,
      [batchId],
    ))[0];
    const versions = async (slug: string) => (await owner.query(
      `SELECT version, name FROM equipment_class_profile WHERE slug = $1 ORDER BY version`, [slug],
    ));

    beforeEach(async () => {
      await owner.query(
        `TRUNCATE TABLE "catalog_import_row", "catalog_import_batch", "equipment_class_formula",
          "equipment_class_sensor_requirement", "equipment_class_profile" RESTART IDENTITY CASCADE`,
      );
      const seed = await upload(await workbook({ slug: EXISTING, name: 'TC287 Genset', category: 'power' }, EXISTING));
      await app.get(CatalogImportApplyService).apply(seed, 'u-master', true);
    });

    it('a type row with no name stays refused through validation, and apply refuses its signals', async () => {
      const id = await upload(await workbook({ slug: EXISTING }, EXISTING));

      expect(await classRow(id)).toMatchObject({
        status: 'invalid', rejected_at_parse: true, message: expect.stringMatching(/missing required value for "name"/),
      });
      const diff = await app.get(CatalogImportDiffService).buildDiff(id);
      expect(diff.rejectedRows).toEqual([expect.objectContaining({ sheet: 'equipment_class', rowNumber: 2 })]);

      await expect(app.get(CatalogImportApplyService).apply(id, 'u-master', true))
        .rejects.toThrow(/machine type row for "tc287-genset" \(equipment_class row 2\) was rejected, and 4 valid row/);
      expect(await versions(EXISTING)).toEqual([{ version: 1, name: 'TC287 Genset' }]);
    });

    it('stays refused when the batch is validated again, as approving a proposed sensor does', async () => {
      const id = await upload(await workbook({ slug: EXISTING }, EXISTING));
      await app.get(CatalogImportValidatorService).validate(id);
      await app.get(CatalogImportValidatorService).validate(id);
      expect(await classRow(id)).toMatchObject({ status: 'invalid', rejected_at_parse: true });
    });

    it('a new type with no name is not created, and neither are its signals', async () => {
      const id = await upload(await workbook({ slug: 'tc287-new' }, 'tc287-new'));
      expect(await classRow(id)).toMatchObject({ status: 'invalid', rejected_at_parse: true });
      await app.get(CatalogImportApplyService).apply(id, 'u-master', true).catch(() => undefined);
      expect(await versions('tc287-new')).toEqual([]);
    });

    it('a refused type row with no slug blocks apply: its rows cannot be told from the rest', async () => {
      const id = await upload(await workbook({ name: 'TC287 Genset' }, EXISTING));
      expect(await classRow(id)).toMatchObject({ status: 'invalid', rejected_at_parse: true });
      await expect(app.get(CatalogImportApplyService).apply(id, 'u-master', true))
        .rejects.toThrow(/machine type row 2 was rejected and names no slug/);
      expect(await versions(EXISTING)).toEqual([{ version: 1, name: 'TC287 Genset' }]);
    });

    it('the database refuses to move a parser\'s refusal off invalid', async () => {
      const id = await upload(await workbook({ slug: EXISTING }, EXISTING));
      for (const status of ['parsed', 'valid', 'applied']) {
        await expect(owner.query(
          `UPDATE catalog_import_row SET status = $2 WHERE batch_id = $1 AND sheet = 'equipment_class'`, [id, status],
        )).rejects.toThrow(/ck_catalog_import_row_parse_rejected/);
      }
      // Apply's own move for a refused row is still allowed.
      await owner.query(`UPDATE catalog_import_row SET status = 'skipped' WHERE batch_id = $1 AND sheet = 'equipment_class'`, [id]);
    });
  });

  // Last: it undoes the newest migration, which is this one only while nothing is newer.
  describe('migration 1766600000000-ParseRejectedImportRows', () => {
    it('down removes the flag and its check, and up puts them back', async () => {
      await undoMigrationNamed(owner, 'ParseRejectedImportRows1766600000000');
      expect(await owner.query(
        `SELECT column_name FROM information_schema.columns WHERE table_name = 'catalog_import_row' AND column_name = 'rejected_at_parse'`,
      )).toEqual([]);
      expect(await owner.query(`SELECT conname FROM pg_constraint WHERE conname = 'ck_catalog_import_row_parse_rejected'`)).toEqual([]);

      await owner.runMigrations({ transaction: 'all' });
      expect(await owner.query(`SELECT conname FROM pg_constraint WHERE conname = 'ck_catalog_import_row_parse_rejected'`))
        .toEqual([{ conname: 'ck_catalog_import_row_parse_rejected' }]);
    });
  });
});

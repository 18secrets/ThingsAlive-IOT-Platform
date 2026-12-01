import { INestApplication } from '@nestjs/common';
import { Workbook } from 'exceljs';
import { DataSource } from 'typeorm';
import { RequestScope } from '../src/auth/types/request-scope';
import { CatalogImportApplyService } from '../src/catalog-import/services/catalog-import-apply.service';
import { CatalogImportValidatorService } from '../src/catalog-import/services/catalog-import-validator.service';
import { CatalogTemplateService } from '../src/catalog-import/services/catalog-template.service';
import { WorkbookParserService } from '../src/catalog-import/services/workbook-parser.service';
import { CONTENT_SHEETS } from '../src/catalog-import/template-schema';
import { CatalogAuthoringService } from '../src/catalog/services/catalog-authoring.service';
import { createApp } from '../src/main';
import { createTestDataSource, describeDb, undoMigrationNamed } from './db';

/**
 * A machine type row is judged on its own (follow-up to TC_287, 30 Nov): a new slug has
 * the catalog's shape, the service interval is a whole number of hours above 0, and a
 * number column holds a number. Reproducing TC_287 made a type called "TC 287 New!" and
 * read "abc" hours as no interval, both without a word. Each case uploads a real workbook
 * and reads what the batch and the catalog kept; the database's own refusal is asserted by
 * attempting the insert.
 */
describeDb('import: the machine type row', () => {
  let owner: DataSource;
  let app: INestApplication;

  const PLATFORM: RequestScope = { tenantId: '', userId: 'author', roles: ['master-admin'], isPlatformRole: true };
  const SIGNALS = ['coolant_temp_c', 'oil_pressure_kpa'];

  beforeAll(async () => {
    owner = await createTestDataSource();
    await owner.query(`DROP SCHEMA public CASCADE; CREATE SCHEMA public;`);
    await owner.runMigrations({ transaction: 'all' });
    process.env.AUTH_JWT_SECRET = 'test-secret-class-row';
    process.env.AUTH_JWT_ISSUER = 'things-alive-class-row-test';
    process.env.AUTH_TENANT_CLAIM = 'client_id';
    process.env.CORS_ORIGINS = 'http://localhost:3000';
    app = await createApp({ database: true });
    await app.init();
  }, 60_000);

  afterAll(async () => { await app?.close(); await owner?.destroy(); });

  beforeEach(async () => {
    await owner.query(
      `TRUNCATE TABLE "catalog_import_row", "catalog_import_batch", "equipment_class_formula",
        "equipment_class_sensor_requirement", "equipment_class_profile" RESTART IDENTITY CASCADE`,
    );
    // The cascade reaches most of the catalog; under a full test:db run it outlasts 5 s.
  }, 30_000);

  /** The current template, emptied of its examples, with one class row and its signals. */
  const workbook = async (classRow: Record<string, unknown>): Promise<Buffer> => {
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
    put('equipment_class', { name: 'Test type', ...classRow });
    for (const s of SIGNALS) {
      put('signal', { class_slug: classRow.slug, signal: s, unit: s.split('_').pop(), required: true });
    }
    return Buffer.from(await wb.xlsx.writeBuffer());
  };

  const upload = async (classRow: Record<string, unknown>): Promise<string> => {
    const { id } = await app.get(WorkbookParserService).parse(await workbook(classRow), 'types.xlsx', 'u-master');
    await app.get(CatalogImportValidatorService).validate(id);
    return id;
  };
  const classRowOf = async (batchId: string) => (await owner.query(
    `SELECT status, message FROM catalog_import_row WHERE batch_id = $1 AND sheet = 'equipment_class'`, [batchId],
  ))[0];
  const versions = async (slug: string) => (await owner.query(
    `SELECT version, service_interval_hours FROM equipment_class_profile WHERE slug = $1 ORDER BY version`, [slug],
  ));

  describe('a new slug', () => {
    it('of the wrong shape is refused, saying the shape, and no type is made', async () => {
      const id = await upload({ slug: 'TC 287 New!' });
      expect(await classRowOf(id)).toMatchObject({
        status: 'invalid',
        message: expect.stringMatching(/slug "TC 287 New!" must be lowercase letters and digits joined by single hyphens/),
      });
      await app.get(CatalogImportApplyService).apply(id, 'u-master', true).catch(() => undefined);
      expect(await owner.query(`SELECT count(*)::int AS n FROM equipment_class_profile`)).toEqual([{ n: 0 }]);
    });

    it.each(['Diesel-Generator', 'diesel_generator', 'diesel--generator', '-diesel', 'diesel generator'])(
      '"%s" is refused', async (slug) => {
        expect(await classRowOf(await upload({ slug }))).toMatchObject({ status: 'invalid' });
      },
    );

    it('of the right shape is valid', async () => {
      expect(await classRowOf(await upload({ slug: 'dg-180-kva' }))).toMatchObject({ status: 'valid' });
    });

    it('that the catalog already holds is left alone whatever its shape, and takes a new version', async () => {
      // A type made before the rule: written past the trigger, as a migration's data would be.
      await owner.query(`ALTER TABLE equipment_class_profile DISABLE TRIGGER trg_class_slug_shape`);
      await owner.query(`INSERT INTO equipment_class_profile (slug, version, status, name) VALUES ('Old_Type', 1, 'published', 'Old')`);
      await owner.query(`ALTER TABLE equipment_class_profile ENABLE TRIGGER trg_class_slug_shape`);

      const id = await upload({ slug: 'Old_Type' });
      expect(await classRowOf(id)).toMatchObject({ status: 'valid' });
      await app.get(CatalogImportApplyService).apply(id, 'u-master', true);
      expect((await versions('Old_Type')).map((v: { version: number }) => v.version)).toEqual([1, 2]);
    });
  });

  describe('the number columns', () => {
    it.each([['abc'], ['0'], ['-4'], ['2.5']])('service_interval_hours "%s" is refused', async (hours) => {
      expect(await classRowOf(await upload({ slug: 'dg', service_interval_hours: hours }))).toMatchObject({
        status: 'invalid',
        message: expect.stringMatching(new RegExp(`service_interval_hours "${hours}" must be a whole number of hours above 0`)),
      });
    });

    it('a whole number of hours is kept as that number', async () => {
      const id = await upload({ slug: 'dg', service_interval_hours: '250' });
      expect(await classRowOf(id)).toMatchObject({ status: 'valid' });
      await app.get(CatalogImportApplyService).apply(id, 'u-master', true);
      expect(await versions('dg')).toEqual([{ version: 1, service_interval_hours: 250 }]);
    });

    it('a word in an OEM figure is refused rather than read as blank', async () => {
      expect(await classRowOf(await upload({ slug: 'dg', rated_power_kw: 'abc' }))).toMatchObject({
        status: 'invalid', message: expect.stringMatching(/rated_power_kw "abc" must be a number/),
      });
    });

    it('every problem on the row is named at once', async () => {
      const { message } = await classRowOf(await upload({ slug: 'Bad Slug', service_interval_hours: 'x', working_share: 'y' }));
      expect(message).toMatch(/slug "Bad Slug".*service_interval_hours "x".*working_share "y"/);
    });
  });

  describe('every other writer', () => {
    it('the database refuses a new slug of the wrong shape', async () => {
      await expect(owner.query(`INSERT INTO equipment_class_profile (slug, version, status, name) VALUES ('New Type', 1, 'draft', 'x')`))
        .rejects.toThrow(/ck_class_slug_shape/);
    });

    it('the New Class form is told why, as a 400 rather than the database\'s refusal', async () => {
      await expect(app.get(CatalogAuthoringService).createClass(PLATFORM, 'My Type', { name: 'My type' }))
        .rejects.toMatchObject({ status: 400, message: expect.stringMatching(/slug "My Type" must be lowercase/) });
    });
  });

  describe('the downloaded template', () => {
    /** The template as a person opens it, and where each equipment_class column sits. */
    const opened = async () => {
      const wb = new Workbook();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await wb.xlsx.load((await app.get(CatalogTemplateService).build()) as any);
      const ws = wb.getWorksheet('equipment_class')!;
      const at: Record<string, number> = {};
      ws.getRow(1).eachCell((c, i) => { at[String(c.value)] = i; });
      const noteOf = (col: string) => {
        const n = ws.getRow(1).getCell(at[col]).note as unknown;
        return typeof n === 'string' ? n : ((n as { texts?: { text: string }[] })?.texts ?? []).map((t) => t.text).join('');
      };
      const checkOf = (col: string, row = 2) => ws.getCell(`${ws.getColumn(at[col]).letter}${row}`).dataValidation;
      return { noteOf, checkOf };
    };

    it('says each rule on the column it governs, as a header note and a cell prompt', async () => {
      const { noteOf, checkOf } = await opened();
      expect(noteOf('slug')).toMatch(/lowercase letters and digits joined by single hyphens, such as diesel-generator/);
      expect(noteOf('name')).toMatch(/Required/);
      expect(noteOf('service_interval_hours')).toMatch(/whole number of hours above 0/);
      expect(noteOf('rated_power_kw')).toMatch(/A number/);
      expect(checkOf('slug')).toMatchObject({ showInputMessage: true, prompt: noteOf('slug') });
      expect(noteOf('description')).toBe('');
      expect(checkOf('description')).toBeUndefined();
    });

    it('lets Excel stop a wrong number as it is typed, on every row a sheet could use', async () => {
      const { checkOf } = await opened();
      expect(checkOf('service_interval_hours')).toMatchObject({ type: 'whole', operator: 'greaterThan', showErrorMessage: true });
      expect(checkOf('rated_power_kw')).toMatchObject({ type: 'decimal', showErrorMessage: true });
      expect(checkOf('working_share', 1001)).toMatchObject({ type: 'decimal' });
      // The slug is prompted, not checked: Excel cannot test its pattern, the importer does.
      // exceljs writes no flag at all for a check that does not stop anything.
      expect(checkOf('slug')?.showErrorMessage).toBeFalsy();
    });

    it('states every rule within Excel\'s 255-character prompt limit', () => {
      const long = CONTENT_SHEETS.flatMap((s) => s.columns).filter((c) => c.rule && c.rule.text.length > 255);
      expect(long.map((c) => c.name)).toEqual([]);
    });

    it('the number columns it marks are the ones the importer refuses words in', async () => {
      const marked = CONTENT_SHEETS.find((s) => s.sheet === 'equipment_class')!.columns
        .filter((c) => c.rule?.excel === 'number').map((c) => c.name);
      for (const col of marked) {
        expect(await classRowOf(await upload({ slug: 'dg', [col]: 'words' }))).toMatchObject({
          status: 'invalid', message: expect.stringContaining(`${col} "words" must be a number`),
        });
      }
    });
  });

  // Last: it undoes the newest migration, which is this one only while nothing is newer.
  describe('migration 1766700000000-ClassSlugShape', () => {
    it('down removes the trigger and its function, and up puts them back', async () => {
      await undoMigrationNamed(owner, 'ClassSlugShape1766700000000');
      await owner.query(`INSERT INTO equipment_class_profile (slug, version, status, name) VALUES ('Any Shape', 1, 'draft', 'x')`);
      await owner.query(`DELETE FROM equipment_class_profile WHERE slug = 'Any Shape'`);

      await owner.runMigrations({ transaction: 'all' });
      await expect(owner.query(`INSERT INTO equipment_class_profile (slug, version, status, name) VALUES ('Any Shape', 1, 'draft', 'x')`))
        .rejects.toThrow(/ck_class_slug_shape/);
    });
  });
});

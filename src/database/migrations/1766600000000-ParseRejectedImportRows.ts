import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * A row the parser refused stays refused (TC_287).
 *
 * The parser rejects a row whose required cell is blank — a machine type with no name, a
 * signal with no class — as `invalid`. The validator, which runs straight after on every
 * upload and again on every sensor approval, began each pass by setting every `valid` and
 * `invalid` row back to `parsed` (QIMP5, so a re-run sees rows fresh). The parser's
 * refusals were in that set. They came back `valid`, and apply wrote a machine type with a
 * blank name and the signals under it: the class row the person was told was rejected was
 * applied after all, and the guard added for TC_287 never saw a rejected class row to
 * refuse on.
 *
 * Which pass refused a row is now a fact on the row, and the database holds it: a row
 * refused at parse is `invalid` until apply skips it, whatever any later pass writes. The
 * validator's reset loses to this check rather than to a reviewer noticing.
 *
 * No backfill: every batch already staged went through the reset, so no row still says
 * which refusals were the parser's. Those batches are re-uploaded, not repaired.
 */
export class ParseRejectedImportRows1766600000000 implements MigrationInterface {
  name = 'ParseRejectedImportRows1766600000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "catalog_import_row" ADD COLUMN "rejected_at_parse" boolean NOT NULL DEFAULT false`);
    await q.query(`
      ALTER TABLE "catalog_import_row" ADD CONSTRAINT "ck_catalog_import_row_parse_rejected"
        CHECK (NOT "rejected_at_parse" OR "status" IN ('invalid', 'skipped'))`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "catalog_import_row" DROP CONSTRAINT "ck_catalog_import_row_parse_rejected"`);
    await q.query(`ALTER TABLE "catalog_import_row" DROP COLUMN "rejected_at_parse"`);
  }
}

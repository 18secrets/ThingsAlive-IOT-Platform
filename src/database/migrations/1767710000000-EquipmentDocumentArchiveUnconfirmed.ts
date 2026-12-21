import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * An upload that was started and never finished can be archived (D68).
 *
 * `ck_equipment_document_confirmed` asked for an object behind every row past
 * `upload_pending` — archived included — so archiving an abandoned upload, the one thing
 * anyone would want to do with it, failed the check and answered 500. Found by the
 * end-to-end run of 21 December, not by the suite: every test archived a confirmed
 * document. A new migration rather than an edit of 1767700000000, which is committed.
 */
export class EquipmentDocumentArchiveUnconfirmed1767710000000 implements MigrationInterface {
  name = 'EquipmentDocumentArchiveUnconfirmed1767710000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "equipment_document" DROP CONSTRAINT "ck_equipment_document_confirmed"`);
    await q.query(`
      ALTER TABLE "equipment_document" ADD CONSTRAINT "ck_equipment_document_confirmed"
        CHECK ("status" IN ('upload_pending', 'archived') OR "asset_key" IS NOT NULL)`);
  }

  public async down(q: QueryRunner): Promise<void> {
    // Fails, and should, while an archived row has no object: putting the old rule back
    // would have to invent one.
    await q.query(`ALTER TABLE "equipment_document" DROP CONSTRAINT "ck_equipment_document_confirmed"`);
    await q.query(`
      ALTER TABLE "equipment_document" ADD CONSTRAINT "ck_equipment_document_confirmed"
        CHECK ("status" = 'upload_pending' OR "asset_key" IS NOT NULL)`);
  }
}

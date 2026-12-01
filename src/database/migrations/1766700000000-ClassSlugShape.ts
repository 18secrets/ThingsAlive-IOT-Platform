import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * A new machine type's slug has the catalog's shape (src/catalog/class-slug.ts).
 *
 * Nothing checked it: an import made a type called "TC 287 New!", and that string would
 * then sit in every scenario, activation and URL that names the type, for good. The
 * import validator and the authoring service now refuse it with a sentence; this refuses
 * it for any writer, so a path that forgets cannot make one.
 *
 * A trigger, not a CHECK: only a slug the table has never held is judged. A slug already
 * here takes new versions whatever its shape, because a type in use cannot be renamed and
 * refusing its next version would strand the machines on it. A CHECK, even NOT VALID,
 * would judge every new version row.
 */
export class ClassSlugShape1766700000000 implements MigrationInterface {
  name = 'ClassSlugShape1766700000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE FUNCTION "class_slug_shape"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW."slug" !~ '^[a-z0-9]+(-[a-z0-9]+)*$'
           AND NOT EXISTS (SELECT 1 FROM "equipment_class_profile" WHERE "slug" = NEW."slug") THEN
          RAISE EXCEPTION 'ck_class_slug_shape: machine type slug "%" must be lowercase letters and digits joined by single hyphens.', NEW."slug"
            USING ERRCODE = 'check_violation';
        END IF;
        RETURN NEW;
      END $$`);
    await q.query(`
      CREATE TRIGGER "trg_class_slug_shape" BEFORE INSERT ON "equipment_class_profile"
        FOR EACH ROW EXECUTE FUNCTION "class_slug_shape"()`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TRIGGER "trg_class_slug_shape" ON "equipment_class_profile"`);
    await q.query(`DROP FUNCTION "class_slug_shape"()`);
  }
}

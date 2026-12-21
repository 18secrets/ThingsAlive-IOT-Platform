import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Equipment manuals: PDFs attached to a library class or to one machine, read into
 * page-numbered passages that recommendations and the assistant can cite (D68).
 *
 * - `equipment_document` — one uploaded PDF. Two scopes in one table, told apart by
 *   `scope` and held to their shape by a CHECK:
 *     `class`   — Things Alive's, attached to a library class by slug; no tenant. Every
 *                 version of the class shares it: a manual describes the machine, not
 *                 our version of its signal list.
 *     `machine` — an account's, attached to one of its machines by the same key the
 *                 rest of the API uses, as a real foreign key, so a document cannot
 *                 name another account's machine.
 *   The bytes are in object storage (D44); the row holds the key. Never deleted by the
 *   app: `archived` hides it, and the grant has no DELETE. A recommendation that cited
 *   page 42 must still be able to show page 42.
 *
 * - `equipment_document_chunk` — the passages, each with its page. `vector` is the
 *   active embedding profile's (D47: `real[]`, no pgvector) and may be NULL when the
 *   server had no model files: the passage is still found by the lexical branch, which
 *   is also what finds part numbers and fault codes, where a sentence model is weak.
 *   `tsv` is generated, so it cannot drift from the text.
 *
 * Who sees what is decided here, not in the service (D09: one predicate over the
 * semantic branch, the lexical branch and the download):
 *   - an account's own documents, by the usual `tenant_isolation` policy;
 *   - a class document, read-only, when the account holds a live entitlement to the
 *     class or has a machine of it. A second SELECT-only policy, so it widens reads and
 *     nothing else — a tenant session cannot update, archive or re-chunk Things Alive's
 *     manual. A chunk is visible when its document is: the EXISTS below runs under the
 *     document's own policies.
 */
export class EquipmentDocuments1767700000000 implements MigrationInterface {
  name = 'EquipmentDocuments1767700000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE "equipment_document" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "tenant_id" text,
        "scope" text NOT NULL,
        "class_slug" text,
        "source_system" text,
        "external_id" text,
        "title" text NOT NULL,
        "kind" text NOT NULL,
        "content_type" text NOT NULL DEFAULT 'application/pdf',
        "asset_key" text,
        "pending_key" text,
        "size_bytes" bigint,
        "status" text NOT NULL DEFAULT 'upload_pending',
        "page_count" int,
        "pages_text" int,
        "pages_read" int,
        "pages_unreadable" int,
        "failure_reason" text,
        "attempts" int NOT NULL DEFAULT 0,
        "lease_until" timestamptz,
        "uploaded_by" text NOT NULL,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "confirmed_at" timestamptz,
        "indexed_at" timestamptz,
        "archived_at" timestamptz,
        "archived_by" text,
        CONSTRAINT "ck_equipment_document_scope" CHECK (
          ("scope" = 'class' AND "tenant_id" IS NULL AND "class_slug" IS NOT NULL
             AND "source_system" IS NULL AND "external_id" IS NULL)
          OR ("scope" = 'machine' AND "tenant_id" IS NOT NULL AND "class_slug" IS NULL
             AND "source_system" IS NOT NULL AND "external_id" IS NOT NULL)),
        CONSTRAINT "ck_equipment_document_title" CHECK (length(btrim("title")) BETWEEN 1 AND 200),
        CONSTRAINT "ck_equipment_document_kind"
          CHECK ("kind" IN ('manual', 'service_bulletin', 'parts_catalogue', 'wiring_diagram', 'other')),
        -- PDF only, for now: it is the one format with page numbers to cite.
        CONSTRAINT "ck_equipment_document_content_type" CHECK ("content_type" = 'application/pdf'),
        CONSTRAINT "ck_equipment_document_status"
          CHECK ("status" IN ('upload_pending', 'queued', 'indexing', 'ready', 'failed', 'archived')),
        -- Past the upload, there is an object; a ready document knows its pages.
        CONSTRAINT "ck_equipment_document_confirmed"
          CHECK ("status" = 'upload_pending' OR "asset_key" IS NOT NULL),
        CONSTRAINT "ck_equipment_document_ready"
          CHECK ("status" <> 'ready' OR ("page_count" IS NOT NULL AND "indexed_at" IS NOT NULL)),
        CONSTRAINT "ck_equipment_document_archived"
          CHECK (("status" = 'archived') = ("archived_at" IS NOT NULL)),
        CONSTRAINT "fk_equipment_document_machine"
          FOREIGN KEY ("tenant_id", "source_system", "external_id")
          REFERENCES "equipment_profile" ("tenant_id", "source_system", "external_id") ON DELETE CASCADE
      )`);
    await q.query(`CREATE INDEX "ix_equipment_document_class" ON "equipment_document" ("class_slug") WHERE "scope" = 'class'`);
    await q.query(`
      CREATE INDEX "ix_equipment_document_machine" ON "equipment_document" ("tenant_id", "source_system", "external_id")
        WHERE "scope" = 'machine'`);
    // The indexer's queue: only the rows it can claim.
    await q.query(`
      CREATE INDEX "ix_equipment_document_queue" ON "equipment_document" ("created_at")
        WHERE "status" IN ('queued', 'indexing')`);
    // The chunk's composite key below needs a unique target. NULLs are distinct in a
    // unique index, which is harmless here: id alone is already unique.
    await q.query(`CREATE UNIQUE INDEX "uq_equipment_document_id_tenant" ON "equipment_document" ("id", "tenant_id")`);

    // A class document must name a class that exists. A foreign key cannot (the class
    // key is slug plus version), and a manual attached to a misspelt slug is invisible
    // to everybody, forever, without an error.
    await q.query(`
      CREATE FUNCTION "equipment_document_class_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW."scope" = 'class' AND NOT EXISTS (
          SELECT 1 FROM "equipment_class_profile" c WHERE c."slug" = NEW."class_slug"
        ) THEN
          RAISE EXCEPTION 'equipment_document: no equipment class "%"', NEW."class_slug"
            USING ERRCODE = 'foreign_key_violation';
        END IF;
        IF TG_OP = 'UPDATE' AND (
          NEW."scope", NEW."tenant_id", NEW."class_slug", NEW."source_system", NEW."external_id", NEW."uploaded_by", NEW."created_at"
        ) IS DISTINCT FROM (
          OLD."scope", OLD."tenant_id", OLD."class_slug", OLD."source_system", OLD."external_id", OLD."uploaded_by", OLD."created_at"
        ) THEN
          RAISE EXCEPTION 'equipment_document %: what a document is attached to never changes; upload it again', OLD."id"
            USING ERRCODE = 'check_violation';
        END IF;
        IF TG_OP = 'UPDATE' AND OLD."status" = 'archived' AND NEW."status" <> 'archived' THEN
          RAISE EXCEPTION 'equipment_document %: an archived document stays archived', OLD."id"
            USING ERRCODE = 'check_violation';
        END IF;
        RETURN NEW;
      END $$`);
    await q.query(`
      CREATE TRIGGER "trg_equipment_document_class_guard" BEFORE INSERT OR UPDATE ON "equipment_document"
        FOR EACH ROW EXECUTE FUNCTION "equipment_document_class_guard"()`);

    await q.query(`
      CREATE TABLE "equipment_document_chunk" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "document_id" uuid NOT NULL REFERENCES "equipment_document" ("id") ON DELETE CASCADE,
        "tenant_id" text,
        "page" int NOT NULL,
        "ordinal" int NOT NULL,
        "text" text NOT NULL,
        "extraction" text NOT NULL,
        "profile_id" uuid REFERENCES "embedding_profile" ("id"),
        "vector" real[],
        "tsv" tsvector GENERATED ALWAYS AS (to_tsvector('english', "text")) STORED,
        CONSTRAINT "ck_equipment_document_chunk_page" CHECK ("page" >= 1 AND "ordinal" >= 0),
        CONSTRAINT "ck_equipment_document_chunk_text" CHECK (length(btrim("text")) > 0),
        -- 'text' came from the PDF's own text layer; 'read' from a model reading a page
        -- image. Kept per passage, because a reader quoting page 42 should know which.
        CONSTRAINT "ck_equipment_document_chunk_extraction" CHECK ("extraction" IN ('text', 'read')),
        CONSTRAINT "ck_equipment_document_chunk_vector" CHECK (("profile_id" IS NULL) = ("vector" IS NULL)),
        CONSTRAINT "ck_equipment_document_chunk_vector_shape"
          CHECK ("vector" IS NULL OR (array_ndims("vector") = 1 AND array_position("vector", NULL) IS NULL))
      )`);
    // One passage per place in a document. The key carries tenant_id, as every unique
    // key on an account's table does (rls-coverage); a library document's passages have
    // a NULL tenant, which a unique index treats as distinct, so the guard below holds
    // them to the same rule.
    await q.query(`
      CREATE UNIQUE INDEX "uq_equipment_document_chunk" ON "equipment_document_chunk" ("tenant_id", "document_id", "page", "ordinal")`);
    await q.query(`CREATE INDEX "ix_equipment_document_chunk_tsv" ON "equipment_document_chunk" USING gin ("tsv")`);
    await q.query(`CREATE INDEX "ix_equipment_document_chunk_document" ON "equipment_document_chunk" ("document_id")`);

    // The chunk's tenant is its document's, checked rather than trusted: with a NULL
    // tenant a composite foreign key checks nothing, and a class document's passage
    // carrying an account's id would be readable to that account alone.
    // The vector is held to its profile as library_embedding's is (QEMB1).
    await q.query(`
      CREATE FUNCTION "equipment_document_chunk_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE
        doc_tenant text;
        p "embedding_profile"%ROWTYPE;
        norm double precision;
      BEGIN
        SELECT d."tenant_id" INTO doc_tenant FROM "equipment_document" d WHERE d."id" = NEW."document_id";
        IF NEW."tenant_id" IS DISTINCT FROM doc_tenant THEN
          RAISE EXCEPTION 'equipment_document_chunk: tenant % on a passage of a document whose tenant is %',
            coalesce(NEW."tenant_id", 'none'), coalesce(doc_tenant, 'none')
            USING ERRCODE = 'check_violation';
        END IF;
        IF NEW."tenant_id" IS NULL THEN
          -- The document row lock serialises writers, so the check cannot lose to a
          -- concurrent insert of the same passage.
          PERFORM 1 FROM "equipment_document" d WHERE d."id" = NEW."document_id" FOR UPDATE;
          IF EXISTS (SELECT 1 FROM "equipment_document_chunk" c
                      WHERE c."document_id" = NEW."document_id" AND c."page" = NEW."page"
                        AND c."ordinal" = NEW."ordinal" AND c."id" <> NEW."id") THEN
            RAISE EXCEPTION 'equipment_document_chunk: page % passage % of document % already exists',
              NEW."page", NEW."ordinal", NEW."document_id" USING ERRCODE = 'unique_violation';
          END IF;
        END IF;
        IF NEW."vector" IS NOT NULL THEN
          SELECT * INTO p FROM "embedding_profile" WHERE "id" = NEW."profile_id";
          IF p."status" IS DISTINCT FROM 'active' THEN
            RAISE EXCEPTION 'equipment_document_chunk: profile % is %, and only the active profile is indexed', NEW."profile_id", p."status"
              USING ERRCODE = 'check_violation';
          END IF;
          IF coalesce(array_length(NEW."vector", 1), 0) <> p."dimension" THEN
            RAISE EXCEPTION 'equipment_document_chunk: a vector of % elements under a profile of dimension %',
              coalesce(array_length(NEW."vector", 1), 0), p."dimension"
              USING ERRCODE = 'check_violation';
          END IF;
          SELECT sum(x::double precision * x::double precision) INTO norm FROM unnest(NEW."vector") AS t(x);
          IF abs(norm - 1) > 1e-3 THEN
            RAISE EXCEPTION 'equipment_document_chunk: the vector is not unit length (squared norm %)', norm
              USING ERRCODE = 'check_violation';
          END IF;
        END IF;
        RETURN NEW;
      END $$`);
    await q.query(`
      CREATE TRIGGER "trg_equipment_document_chunk_guard" BEFORE INSERT OR UPDATE ON "equipment_document_chunk"
        FOR EACH ROW EXECUTE FUNCTION "equipment_document_chunk_guard"()`);

    // ------------------------------------------------------------------ visibility
    // SECURITY INVOKER: equipment_profile is read under the caller's own policy, so
    // "has a machine of this class" can only ever mean the caller's machines.
    await q.query(`
      CREATE FUNCTION "equipment_document_class_visible"(p_class text) RETURNS boolean
      LANGUAGE sql STABLE SECURITY INVOKER AS $$
        SELECT current_setting('ta.tenant_id', true) IS NOT NULL AND (
          EXISTS (SELECT 1 FROM "client_catalog_entitlement" e
                   WHERE e."tenant_id" = current_setting('ta.tenant_id', true)
                     AND e."equipment_class_slug" = p_class AND e."revoked_at" IS NULL)
          OR EXISTS (SELECT 1 FROM "equipment_profile" ep
                      WHERE ep."tenant_id" = current_setting('ta.tenant_id', true)
                        AND ep."equipment_class_slug" = p_class))
      $$`);
    await q.query(`GRANT EXECUTE ON FUNCTION "equipment_document_class_visible"(text) TO "ta_app"`);

    for (const table of ['equipment_document', 'equipment_document_chunk']) {
      await q.query(`ALTER TABLE "${table}" ENABLE ROW LEVEL SECURITY`);
      await q.query(`ALTER TABLE "${table}" FORCE ROW LEVEL SECURITY`);
      await q.query(`
        CREATE POLICY "tenant_isolation" ON "${table}"
          USING (current_setting('ta.bypass', true) = 'on' OR "tenant_id" = current_setting('ta.tenant_id', true))
          WITH CHECK (current_setting('ta.bypass', true) = 'on' OR "tenant_id" = current_setting('ta.tenant_id', true))`);
    }
    await q.query(`
      CREATE POLICY "class_document_read" ON "equipment_document" FOR SELECT
        USING ("tenant_id" IS NULL AND "status" <> 'archived' AND "equipment_document_class_visible"("class_slug"))`);
    await q.query(`
      CREATE POLICY "class_document_read" ON "equipment_document_chunk" FOR SELECT
        USING ("tenant_id" IS NULL AND EXISTS (SELECT 1 FROM "equipment_document" d WHERE d."id" = "document_id"))`);

    // No DELETE on documents: archived, never removed (see above). Chunks are replaced
    // whole when a document is read again, so the indexer deletes its own.
    await q.query(`GRANT SELECT, INSERT, UPDATE ON "equipment_document" TO "ta_app"`);
    await q.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON "equipment_document_chunk" TO "ta_app"`);

    // The semantic branch. Like library_embedding_nearest: one profile's vectors only, a
    // query of the profile's length only, SECURITY INVOKER so the policies above apply.
    await q.query(`
      CREATE FUNCTION "equipment_document_nearest"(p_profile uuid, p_query real[], p_k int, p_documents uuid[])
      RETURNS TABLE ("chunk_id" uuid, "rank" int)
      LANGUAGE plpgsql STABLE SECURITY INVOKER AS $$
      DECLARE
        dim int;
      BEGIN
        SELECT p."dimension" INTO dim FROM "embedding_profile" p WHERE p."id" = p_profile;
        IF dim IS NULL THEN
          RAISE EXCEPTION 'equipment_document_nearest: no profile %', p_profile USING ERRCODE = 'check_violation';
        END IF;
        IF coalesce(array_length(p_query, 1), 0) <> dim OR array_ndims(p_query) <> 1 THEN
          RAISE EXCEPTION 'equipment_document_nearest: a query of % elements against a profile of dimension %',
            coalesce(array_length(p_query, 1), 0), dim USING ERRCODE = 'check_violation';
        END IF;
        IF p_k IS NULL OR p_k < 1 OR p_k > 50 THEN
          RAISE EXCEPTION 'equipment_document_nearest: k must be 1 to 50, not %', p_k USING ERRCODE = 'check_violation';
        END IF;
        RETURN QUERY
          SELECT scored."id", (row_number() OVER (ORDER BY scored."score" DESC, scored."id"))::int
            FROM (
              SELECT c."id", (SELECT sum(a * b) FROM unnest(c."vector", p_query) AS t(a, b)) AS "score"
                FROM "equipment_document_chunk" c
               WHERE c."profile_id" = p_profile AND c."document_id" = ANY (p_documents)
            ) scored
           ORDER BY scored."score" DESC, scored."id"
           LIMIT p_k;
      END $$`);
    await q.query(`GRANT EXECUTE ON FUNCTION "equipment_document_nearest"(uuid, real[], int, uuid[]) TO "ta_app"`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP FUNCTION IF EXISTS "equipment_document_nearest"(uuid, real[], int, uuid[])`);
    await q.query(`DROP TABLE IF EXISTS "equipment_document_chunk"`);
    await q.query(`DROP FUNCTION IF EXISTS "equipment_document_chunk_guard"()`);
    await q.query(`DROP TABLE IF EXISTS "equipment_document"`);
    await q.query(`DROP FUNCTION IF EXISTS "equipment_document_class_visible"(text)`);
    await q.query(`DROP FUNCTION IF EXISTS "equipment_document_class_guard"()`);
  }
}

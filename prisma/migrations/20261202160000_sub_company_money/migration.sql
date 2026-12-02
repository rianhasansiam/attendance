BEGIN;
SET LOCAL lock_timeout = '10s';
SET LOCAL statement_timeout = '60s';

CREATE TYPE "SubCompanyMoneyStatus" AS ENUM ('PENDING', 'APPROVED');
CREATE TYPE "SubCompanyMoneyMutationOperation" AS ENUM ('CREATE', 'UPDATE', 'DELETE', 'APPROVE');

CREATE TABLE "SubCompanyMoneyTransaction" (
  "id" TEXT NOT NULL,
  "requestId" UUID NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 1,
  "status" "SubCompanyMoneyStatus" NOT NULL DEFAULT 'PENDING',
  "amount" DECIMAL(12,2) NOT NULL,
  "date" DATE NOT NULL,
  "note" VARCHAR(500),
  "createdById" TEXT,
  "approvedById" TEXT,
  "approvedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "SubCompanyMoneyTransaction_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "SubCompanyMoneyTransaction_positive_amount" CHECK ("amount" > 0 AND "amount" != 'NaN'::numeric),
  CONSTRAINT "SubCompanyMoneyTransaction_positive_version" CHECK ("version" > 0),
  CONSTRAINT "SubCompanyMoneyTransaction_approval_valid" CHECK (
    ("status" = 'PENDING' AND "approvedById" IS NULL AND "approvedAt" IS NULL)
    OR ("status" = 'APPROVED' AND "approvedAt" IS NOT NULL)
  ),
  CONSTRAINT "SubCompanyMoneyTransaction_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "SubCompanyMoneyTransaction_approvedById_fkey" FOREIGN KEY ("approvedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "SubCompanyMoneyTransaction_requestId_key" ON "SubCompanyMoneyTransaction"("requestId");
CREATE INDEX "SubCompanyMoneyTransaction_date_createdAt_id_idx" ON "SubCompanyMoneyTransaction"("date" DESC, "createdAt" DESC, "id" DESC);
CREATE INDEX "SubCompanyMoneyTransaction_status_date_idx" ON "SubCompanyMoneyTransaction"("status", "date" DESC);
CREATE INDEX "SubCompanyMoneyTransaction_createdById_idx" ON "SubCompanyMoneyTransaction"("createdById");
CREATE INDEX "SubCompanyMoneyTransaction_approvedById_idx" ON "SubCompanyMoneyTransaction"("approvedById");

CREATE TABLE "SubCompanyMoneyMutationReceipt" (
  "requestId" UUID NOT NULL,
  "operation" "SubCompanyMoneyMutationOperation" NOT NULL,
  "transactionId" TEXT NOT NULL,
  "actorId" TEXT,
  "payload" JSONB NOT NULL,
  "resultVersion" INTEGER NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "SubCompanyMoneyMutationReceipt_pkey" PRIMARY KEY ("requestId"),
  CONSTRAINT "SubCompanyMoneyMutationReceipt_positive_version" CHECK ("resultVersion" > 0),
  CONSTRAINT "SubCompanyMoneyMutationReceipt_payload_object" CHECK (jsonb_typeof("payload") = 'object'),
  CONSTRAINT "SubCompanyMoneyMutationReceipt_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE INDEX "SubCompanyMoneyMutationReceipt_transactionId_idx" ON "SubCompanyMoneyMutationReceipt"("transactionId");
CREATE INDEX "SubCompanyMoneyMutationReceipt_actorId_idx" ON "SubCompanyMoneyMutationReceipt"("actorId");

ALTER TABLE "CompanyMoneyTransaction" ADD COLUMN "subCompanyTransactionId" TEXT;
CREATE UNIQUE INDEX "CompanyMoneyTransaction_subCompanyTransactionId_key" ON "CompanyMoneyTransaction"("subCompanyTransactionId");
ALTER TABLE "CompanyMoneyTransaction" ADD CONSTRAINT "CompanyMoneyTransaction_subCompanyTransactionId_fkey"
  FOREIGN KEY ("subCompanyTransactionId") REFERENCES "SubCompanyMoneyTransaction"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE FUNCTION preserve_sub_company_money_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD."actorId" IS NOT NULL AND NEW."actorId" IS NULL
    AND (to_jsonb(NEW) - 'actorId') = (to_jsonb(OLD) - 'actorId')
    AND NULLIF(current_setting('app.deleted_user_id', true), '') = OLD."actorId"
    AND EXISTS (SELECT 1 FROM "User"
      WHERE "id" = NULLIF(current_setting('app.user_deletion_actor_id', true), '')
      AND "role" = 'SUPER_ADMIN' AND "status" = 'ACTIVE')
    AND NOT EXISTS (SELECT 1 FROM "User" WHERE "id" = OLD."actorId") THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Sub company money mutation receipts are immutable' USING ERRCODE = '23514';
END;
$$;
CREATE TRIGGER "SubCompanyMoneyMutationReceipt_immutable" BEFORE UPDATE OR DELETE ON "SubCompanyMoneyMutationReceipt"
  FOR EACH ROW EXECUTE FUNCTION preserve_sub_company_money_receipt();

CREATE FUNCTION validate_sub_company_money_transaction() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  editor_id TEXT;
  editor_role "Role";
  deleted_id TEXT;
BEGIN
  -- Exact identity detachment preserves money, versions, approval and provenance.
  IF TG_OP = 'UPDATE' THEN
    deleted_id := NULLIF(current_setting('app.deleted_user_id', true), '');
    IF (to_jsonb(NEW) - 'createdById' - 'approvedById') = (to_jsonb(OLD) - 'createdById' - 'approvedById')
      AND (NEW."createdById" IS NOT DISTINCT FROM OLD."createdById"
        OR (OLD."createdById" = deleted_id AND NEW."createdById" IS NULL))
      AND (NEW."approvedById" IS NOT DISTINCT FROM OLD."approvedById"
        OR (OLD."approvedById" = deleted_id AND NEW."approvedById" IS NULL))
      AND (NEW."createdById" IS DISTINCT FROM OLD."createdById" OR NEW."approvedById" IS DISTINCT FROM OLD."approvedById")
      AND EXISTS (SELECT 1 FROM "User"
        WHERE "id" = NULLIF(current_setting('app.user_deletion_actor_id', true), '')
        AND "role" = 'SUPER_ADMIN' AND "status" = 'ACTIVE')
      AND NOT EXISTS (SELECT 1 FROM "User" WHERE "id" = deleted_id) THEN
      RETURN NEW;
    END IF;
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'Sub company money writes require READ COMMITTED isolation' USING ERRCODE = '23514';
  END IF;
  -- The main and sub ledgers share one lock, including direct SQL writers.
  PERFORM pg_advisory_xact_lock(187463, 1);
  editor_id := NULLIF(current_setting('app.sub_company_money_editor_id', true), '');
  SELECT "role" INTO editor_role FROM "User" WHERE "id" = editor_id AND "status" = 'ACTIVE'
    AND ("role" = 'SUPER_ADMIN' OR lower(btrim("email")) = 'sayed@gmail.com') FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Sub company money requires an authorized active editor' USING ERRCODE = '42501';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" <> 'PENDING' OR NEW."version" <> 1 OR NEW."createdById" IS DISTINCT FROM editor_id THEN
      RAISE EXCEPTION 'New sub company receipts must start pending at version 1' USING ERRCODE = '23514';
    END IF;
    IF EXISTS (SELECT 1 FROM "SubCompanyMoneyMutationReceipt"
      WHERE "requestId" = NEW."requestId" OR ("transactionId" = NEW.id AND "operation" = 'CREATE')) THEN
      RAISE EXCEPTION 'Existing sub company money submissions cannot be recreated' USING ERRCODE = '23514';
    END IF;
    INSERT INTO "SubCompanyMoneyMutationReceipt" ("requestId","operation","transactionId","actorId","payload","resultVersion")
      VALUES (NEW."requestId",'CREATE',NEW.id,editor_id,
        jsonb_build_object('amount',NEW."amount"::text,'date',to_char(NEW."date",'YYYY-MM-DD'),'note',NEW."note"),1);
    RETURN NEW;
  END IF;
  IF OLD."status" = 'APPROVED' THEN
    RAISE EXCEPTION 'Approved sub company money records are locked' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  IF (NEW.id,NEW."requestId",NEW."createdById",NEW."createdAt") IS DISTINCT FROM
    (OLD.id,OLD."requestId",OLD."createdById",OLD."createdAt") THEN
    RAISE EXCEPTION 'Sub company money transaction identity cannot change' USING ERRCODE = '23514';
  END IF;
  IF NEW."version"::bigint <> OLD."version"::bigint + 1 THEN
    RAISE EXCEPTION 'Sub company money changes must advance the record version' USING ERRCODE = '23514';
  END IF;
  IF NEW."status" = 'APPROVED' THEN
    IF editor_role <> 'SUPER_ADMIN' OR NEW."approvedById" IS DISTINCT FROM editor_id
      OR NEW."approvedAt" IS NULL
      OR (NEW."amount",NEW."date",NEW."note") IS DISTINCT FROM (OLD."amount",OLD."date",OLD."note") THEN
      RAISE EXCEPTION 'Only a super administrator can approve the unchanged pending receipt' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "SubCompanyMoneyTransaction_validate" BEFORE INSERT OR UPDATE OR DELETE ON "SubCompanyMoneyTransaction"
  FOR EACH ROW EXECUTE FUNCTION validate_sub_company_money_transaction();

CREATE FUNCTION validate_company_money_source_link() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  source "SubCompanyMoneyTransaction"%ROWTYPE;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD."createdById" IS NOT NULL AND NEW."createdById" IS NULL
      AND (to_jsonb(NEW) - 'createdById') = (to_jsonb(OLD) - 'createdById')
      AND NULLIF(current_setting('app.deleted_user_id', true), '') = OLD."createdById"
      AND EXISTS (SELECT 1 FROM "User"
        WHERE "id" = NULLIF(current_setting('app.user_deletion_actor_id', true), '')
        AND "role" = 'SUPER_ADMIN' AND "status" = 'ACTIVE')
      AND NOT EXISTS (SELECT 1 FROM "User" WHERE "id" = OLD."createdById") THEN
      RETURN NEW;
    END IF;
    IF NEW."subCompanyTransactionId" IS DISTINCT FROM OLD."subCompanyTransactionId" THEN
      RAISE EXCEPTION 'Company money transfer provenance cannot change' USING ERRCODE = '23514';
    END IF;
  END IF;
  IF TG_OP IN ('UPDATE','DELETE') THEN
    IF OLD."subCompanyTransactionId" IS NOT NULL THEN
      RAISE EXCEPTION 'Approved sub company money transfers are locked' USING ERRCODE = '23514';
    END IF;
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF NEW."subCompanyTransactionId" IS NULL THEN RETURN NEW; END IF;
  PERFORM pg_advisory_xact_lock(187463, 1);
  SELECT * INTO source FROM "SubCompanyMoneyTransaction" WHERE id = NEW."subCompanyTransactionId";
  IF NOT FOUND OR source.status <> 'APPROVED' OR NEW."type" <> 'ADD'
    OR (NEW."amount",NEW."date",NEW."note",NEW."createdById") IS DISTINCT FROM
      (source."amount",source."date",source."note",source."approvedById") THEN
    RAISE EXCEPTION 'A transfer must match an approved sub company receipt' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "CompanyMoneyTransaction_source_link" BEFORE INSERT OR UPDATE OR DELETE ON "CompanyMoneyTransaction"
  FOR EACH ROW EXECUTE FUNCTION validate_company_money_source_link();

-- Approval cannot commit without exactly one matching destination credit.
CREATE FUNCTION check_sub_company_money_transfer() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  source "SubCompanyMoneyTransaction"%ROWTYPE;
  destination "CompanyMoneyTransaction"%ROWTYPE;
  source_id TEXT;
BEGIN
  source_id := CASE WHEN TG_OP = 'DELETE' THEN OLD.id ELSE NEW.id END;
  SELECT * INTO source FROM "SubCompanyMoneyTransaction" WHERE id = source_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO destination FROM "CompanyMoneyTransaction" WHERE "subCompanyTransactionId" = source_id;
  IF source.status = 'PENDING' THEN
    IF FOUND THEN
      RAISE EXCEPTION 'Pending sub company money cannot have a destination credit' USING ERRCODE = '23514';
    END IF;
  ELSIF NOT FOUND OR destination."type" <> 'ADD'
    OR (destination."amount",destination."date",destination."note",destination."createdById") IS DISTINCT FROM
      (source."amount",source."date",source."note",source."approvedById") THEN
    RAISE EXCEPTION 'Approved sub company money requires its matching destination credit' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER "SubCompanyMoneyTransaction_transfer_consistency"
  AFTER INSERT OR UPDATE OR DELETE ON "SubCompanyMoneyTransaction"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_sub_company_money_transfer();

COMMIT;

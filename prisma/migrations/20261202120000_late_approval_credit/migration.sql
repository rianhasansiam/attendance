-- Active shifts use one five-minute grace policy. Original punches and
-- historical attendance/approval facts are retained.
UPDATE "Shift" SET "graceMinutes" = 5 WHERE "graceMinutes" <> 5;
ALTER TABLE "Shift" ALTER COLUMN "graceMinutes" SET DEFAULT 5;

-- Existing requests retain their original physical-arrival calculation basis.
ALTER TABLE "OvertimeRequest" ADD COLUMN "creditedStartAt" TIMESTAMP(3);
ALTER TABLE "OvertimeRequest" DROP CONSTRAINT "OvertimeRequest_eligible_minutes";
ALTER TABLE "OvertimeRequest" ADD CONSTRAINT "OvertimeRequest_eligible_minutes" CHECK (
  "checkOutAt" >= "checkInAt" AND
  ("creditedStartAt" IS NULL OR "creditedStartAt" <= "checkInAt") AND
  (
    ("ruleVersion" = 1 AND "creditedStartAt" IS NULL AND
     "requiredWorkMinutes" IS NULL AND "unpaidBreakMinutes" IS NULL AND
     "requestedMinutes" >= 60 AND
     "requestedMinutes" = FLOOR(EXTRACT(EPOCH FROM
       ("checkOutAt" - GREATEST("checkInAt", "scheduledEndAt"))) / 60)::INTEGER)
    OR
    ("ruleVersion" = 2 AND "requiredWorkMinutes" IS NOT NULL AND
     "unpaidBreakMinutes" IS NOT NULL AND
     "requiredWorkMinutes" BETWEEN 1 AND 2880 AND
     "unpaidBreakMinutes" BETWEEN 0 AND 1439 AND "requestedMinutes" > 60 AND
     "requestedMinutes" = LEAST(
       GREATEST(0, FLOOR(EXTRACT(EPOCH FROM
         ("checkOutAt" - GREATEST("checkInAt", "scheduledEndAt"))) / 60)::INTEGER),
       GREATEST(0, FLOOR(EXTRACT(EPOCH FROM
         ("checkOutAt" - COALESCE("creditedStartAt", "checkInAt"))) / 60)::INTEGER -
         "unpaidBreakMinutes" - "requiredWorkMinutes")
     ))
  )
);

-- Earlier regular-work credit must be backed by the same approved late facts.
-- Decision updates do not rewrite this frozen calculation basis.
CREATE FUNCTION validate_overtime_arrival_credit() RETURNS TRIGGER AS $$
BEGIN
  IF NEW."creditedStartAt" IS NOT NULL AND NEW."creditedStartAt" < NEW."checkInAt" THEN
    IF NOT EXISTS (
      SELECT 1 FROM "Attendance" a
      JOIN "LateApprovalRequest" l ON l."attendanceId" = a.id
      WHERE a.id = NEW."attendanceId"
        AND a."ruleVersion" = 2 AND NEW."ruleVersion" = 2
        AND a."checkInAt" = NEW."checkInAt"
        AND a."checkOutAt" = NEW."checkOutAt"
        AND a."scheduledEndAt" = NEW."scheduledEndAt"
        AND a."requiredWorkMinutes" = NEW."requiredWorkMinutes"
        AND a."unpaidBreakMinutes" = NEW."unpaidBreakMinutes"
        AND a."scheduledStartAt" = NEW."creditedStartAt"
        AND l.status = 'APPROVED'
        AND l."checkInAt" = a."checkInAt"
        AND l."scheduledStartAt" = a."scheduledStartAt"
        AND EXTRACT(EPOCH FROM (a."checkInAt" - a."scheduledStartAt")) > 300
        AND l."lateMinutes" = CEIL(EXTRACT(EPOCH FROM
          (a."checkInAt" - a."scheduledStartAt")) / 60)::INTEGER
    ) THEN
      RAISE EXCEPTION 'Overtime arrival credit requires matching approved late facts'
        USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "OvertimeRequest_arrival_credit_valid"
BEFORE INSERT OR UPDATE OF "creditedStartAt", "checkInAt", "checkOutAt", "scheduledEndAt",
  "requestedMinutes", "attendanceId", "requiredWorkMinutes", "unpaidBreakMinutes", "ruleVersion"
ON "OvertimeRequest" FOR EACH ROW EXECUTE FUNCTION validate_overtime_arrival_credit();

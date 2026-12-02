-- Preserve historical facts and decisions. Only new attendance uses version 2.
ALTER TABLE "Shift" ADD COLUMN "officeId" TEXT;
ALTER TABLE "Shift" ADD COLUMN "unpaidBreakMinutes" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "Shift" ALTER COLUMN "unpaidBreakMinutes" SET DEFAULT 30;
ALTER TABLE "Shift" ADD CONSTRAINT "Shift_officeId_fkey"
  FOREIGN KEY ("officeId") REFERENCES "Office"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "Shift_officeId_active_idx" ON "Shift"("officeId", "active");
ALTER TABLE "Shift" ADD CONSTRAINT "Shift_break_valid" CHECK (
  "unpaidBreakMinutes" >= 0 AND
  "unpaidBreakMinutes" < CASE WHEN "startTime" = "endTime" THEN 1440 ELSE
    MOD((EXTRACT(EPOCH FROM
      ("endTime"::TIME - "startTime"::TIME)) / 60)::INTEGER + 1440, 1440) END
);

ALTER TABLE "Attendance"
  ADD COLUMN "ruleVersion" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN "requiredWorkMinutes" INTEGER,
  ADD COLUMN "unpaidBreakMinutes" INTEGER,
  ADD COLUMN "halfDayThresholdMinutes" INTEGER,
  ADD COLUMN "shiftTimezone" TEXT;
ALTER TABLE "Attendance" ALTER COLUMN "ruleVersion" SET DEFAULT 2;
ALTER TABLE "Attendance" ADD CONSTRAINT "Attendance_work_policy_valid" CHECK (
  "ruleVersion" IN (1, 2) AND
  (
    ("requiredWorkMinutes" IS NULL AND "unpaidBreakMinutes" IS NULL AND
     "halfDayThresholdMinutes" IS NULL AND "shiftTimezone" IS NULL AND
     ("ruleVersion" = 1 OR "checkInAt" IS NULL))
    OR
    ("requiredWorkMinutes" IS NOT NULL AND "unpaidBreakMinutes" IS NOT NULL AND
     "halfDayThresholdMinutes" IS NOT NULL AND
     "scheduledStartAt" IS NOT NULL AND "scheduledEndAt" IS NOT NULL AND
     "scheduledEndAt" > "scheduledStartAt" AND
     "requiredWorkMinutes" + "unpaidBreakMinutes" =
       FLOOR(EXTRACT(EPOCH FROM ("scheduledEndAt" - "scheduledStartAt")) / 60)::INTEGER AND
     "requiredWorkMinutes" BETWEEN 1 AND 2880 AND
     "unpaidBreakMinutes" BETWEEN 0 AND 1439 AND
     "halfDayThresholdMinutes" BETWEEN 1 AND "requiredWorkMinutes" AND
     "shiftTimezone" IS NOT NULL AND length("shiftTimezone") > 0)
  )
);

ALTER TABLE "OvertimeRequest"
  ADD COLUMN "ruleVersion" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN "requiredWorkMinutes" INTEGER,
  ADD COLUMN "unpaidBreakMinutes" INTEGER;
ALTER TABLE "OvertimeRequest" ALTER COLUMN "ruleVersion" SET DEFAULT 2;
ALTER TABLE "OvertimeRequest" DROP CONSTRAINT "OvertimeRequest_eligible_minutes";
ALTER TABLE "OvertimeRequest" ADD CONSTRAINT "OvertimeRequest_eligible_minutes" CHECK (
  "checkOutAt" >= "checkInAt" AND
  (
    ("ruleVersion" = 1 AND "requiredWorkMinutes" IS NULL AND
     "unpaidBreakMinutes" IS NULL AND "requestedMinutes" >= 60 AND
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
         ("checkOutAt" - "checkInAt")) / 60)::INTEGER -
         "unpaidBreakMinutes" - "requiredWorkMinutes")
     ))
  )
);

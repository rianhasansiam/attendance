BEGIN;
SET LOCAL lock_timeout = '10s';
SET LOCAL statement_timeout = '60s';

CREATE TABLE "EmployeeOfficeAssignment" (
  "id" TEXT NOT NULL,
  "employeeId" TEXT,
  "officeId" TEXT NOT NULL,
  "startDate" DATE NOT NULL,
  "endDate" DATE,
  "createdById" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "EmployeeOfficeAssignment_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "EmployeeOfficeAssignment_date_valid" CHECK (
    "endDate" IS NULL OR "endDate" >= "startDate"
  ),
  CONSTRAINT "EmployeeOfficeAssignment_employeeId_fkey" FOREIGN KEY ("employeeId")
    REFERENCES "Employee"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "EmployeeOfficeAssignment_officeId_fkey" FOREIGN KEY ("officeId")
    REFERENCES "Office"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "EmployeeOfficeAssignment_createdById_fkey" FOREIGN KEY ("createdById")
    REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "EmployeeOfficeAssignment_employeeId_startDate_key"
  ON "EmployeeOfficeAssignment"("employeeId", "startDate");
CREATE INDEX "EmployeeOfficeAssignment_employeeId_endDate_idx"
  ON "EmployeeOfficeAssignment"("employeeId", "endDate");
CREATE INDEX "EmployeeOfficeAssignment_officeId_startDate_endDate_idx"
  ON "EmployeeOfficeAssignment"("officeId", "startDate", "endDate");
CREATE INDEX "EmployeeOfficeAssignment_createdById_idx"
  ON "EmployeeOfficeAssignment"("createdById");

CREATE TABLE "OfficePolicyVersion" (
  "id" TEXT NOT NULL,
  "officeId" TEXT NOT NULL,
  "effectiveDate" DATE NOT NULL,
  "timezone" VARCHAR(100) NOT NULL,
  "weekendDays" INTEGER[] NOT NULL,
  "createdById" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "OfficePolicyVersion_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "OfficePolicyVersion_timezone_valid" CHECK (char_length(btrim("timezone")) BETWEEN 1 AND 100),
  CONSTRAINT "OfficePolicyVersion_createdById_fkey" FOREIGN KEY ("createdById")
    REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "OfficePolicyVersion_officeId_fkey" FOREIGN KEY ("officeId")
    REFERENCES "Office"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "OfficePolicyVersion_officeId_effectiveDate_key"
  ON "OfficePolicyVersion"("officeId", "effectiveDate");
CREATE INDEX "OfficePolicyVersion_officeId_effectiveDate_idx"
  ON "OfficePolicyVersion"("officeId", "effectiveDate" DESC);
CREATE INDEX "OfficePolicyVersion_createdById_idx"
  ON "OfficePolicyVersion"("createdById");

-- Existing rows have captured Attendance.officeId and schedule facts already.
-- Seed only the policy history needed to interpret derived days and payroll;
-- never rewrite a punch or approval record.
INSERT INTO "EmployeeOfficeAssignment"
  ("id", "employeeId", "officeId", "startDate", "createdAt", "updatedAt")
SELECT
  'employee-office-' || md5(employee."id" || ':initial'),
  employee."id",
  employee."officeId",
  employee."joinedAt"::date,
  CURRENT_TIMESTAMP,
  CURRENT_TIMESTAMP
FROM "Employee" employee
ON CONFLICT ("employeeId", "startDate") DO NOTHING;

INSERT INTO "OfficePolicyVersion"
  ("id", "officeId", "effectiveDate", "timezone", "weekendDays", "createdAt", "updatedAt")
SELECT
  'office-policy-' || md5(office."id" || ':initial'),
  office."id",
  DATE '0001-01-01',
  office."timezone",
  office."weekendDays",
  CURRENT_TIMESTAMP,
  CURRENT_TIMESTAMP
FROM "Office" office
ON CONFLICT ("officeId", "effectiveDate") DO NOTHING;

COMMIT;

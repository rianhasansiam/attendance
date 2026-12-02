import assert from "node:assert/strict";
import { after, before, beforeEach, mock, test } from "node:test";
import type { Prisma } from "@prisma/client";

const day = new Date("2026-11-12T00:00:00.000Z");
const now = new Date("2026-11-12T12:00:00.000Z");
const actor = { id: "admin", role: "ADMIN" as const };
const filters = {
  from: "2026-11-12",
  to: "2026-11-12",
  format: "json" as const,
  page: 1,
  pageSize: 25,
};
function shift(id: string) {
  return {
    id,
    name: `Shift ${id}`,
    startTime: "09:00",
    endTime: "17:00",
    graceMinutes: 5,
    halfDayThreshold: 240,
    timezone: "UTC",
    active: true,
    officeId: null,
    unpaidBreakMinutes: 0,
  };
}
const office = {
  id: "office",
  name: "Office",
  timezone: "UTC",
  weekendDays: [],
};
function employee(id = "employee") {
  return {
    id,
    employeeCode: `EMP-${id}`,
    userId: `user-${id}`,
    departmentId: null,
    officeId: office.id,
    joinedAt: new Date("2020-01-01T00:00:00Z"),
    user: {
      id: `user-${id}`,
      name: `Employee ${id}`,
      email: `${id}@example.test`,
      status: "ACTIVE",
    },
    office,
    department: null,
    leaves: [],
    // An administrator edited the assignment after a shift-A punch was saved.
    shifts: [
      {
        shiftId: "B",
        startDate: new Date("2026-11-01T00:00:00Z"),
        endDate: null,
        shift: shift("B"),
      },
    ],
  };
}
function attendance() {
  return {
    id: "attendance",
    employeeId: "employee",
    officeId: office.id,
    attendanceDate: day,
    status: "PRESENT",
    checkInAt: new Date("2026-11-12T09:00:00Z"),
    checkOutAt: null as Date | null,
    scheduledStartAt: new Date("2026-11-12T09:00:00Z"),
    scheduledEndAt: new Date("2026-11-12T17:00:00Z"),
    ruleVersion: 1,
    requiredWorkMinutes: null as number | null,
    unpaidBreakMinutes: null as number | null,
    halfDayThresholdMinutes: null as number | null,
    shiftTimezone: null as string | null,
    lateMinutes: 0,
    lateReason: null,
    workedMinutes: 0,
    overtimeMinutes: 0,
    lateApproval: null as {
      status: "PENDING" | "APPROVED" | "REJECTED";
      checkInAt: Date;
      lateMinutes: number;
      scheduledStartAt: Date | null;
    } | null,
    overtimeRequest: null,
    employee: employee(),
    office,
    shift: shift("A"),
  };
}
let records = [attendance()];
let employees = [employee()];
let hydratedWorkTarget: number | undefined;
let hydratedLateApproval:
  ReturnType<typeof attendance>["lateApproval"] | undefined;
const findAttendance = mock.fn(
  async ({ where }: Prisma.AttendanceFindManyArgs) => {
    const ids = typeof where?.id === "object" ? where.id.in : undefined;
    if (Array.isArray(ids))
      return records
        .filter((record) => ids.includes(record.id))
        .map((record) => ({
          ...record,
          requiredWorkMinutes: hydratedWorkTarget ?? record.requiredWorkMinutes,
          lateApproval:
            hydratedLateApproval === undefined
              ? record.lateApproval
              : hydratedLateApproval,
        }));
    const employeeIds =
      where?.employeeId && typeof where.employeeId === "object"
        ? where.employeeId.in
        : undefined;
    return records.filter(
      (record) =>
        (!where?.shiftId || record.shift.id === where.shiftId) &&
        (!where?.officeId || record.officeId === where.officeId) &&
        (!Array.isArray(employeeIds) ||
          employeeIds.includes(record.employeeId)),
    );
  },
);
let reportRecords: typeof import("../src/modules/reports/service").reportRecords;
let getReport: typeof import("../src/modules/reports/service").getReport;

before(async () => {
  mock.module("../src/lib/db.ts", {
    namedExports: {
      db: {
        attendance: { findMany: findAttendance },
        employee: {
          findMany: async ({ where }: Prisma.EmployeeFindManyArgs) =>
            employees.filter(
              (employee) =>
                !where?.officeId || employee.officeId === where.officeId,
            ),
        },
        holiday: { findMany: async () => [] },
      },
    },
  });
  ({ reportRecords, getReport } =
    await import("../src/modules/reports/service"));
});
beforeEach(() => {
  records = [attendance()];
  employees = [employee()];
  findAttendance.mock.resetCalls();
  hydratedWorkTarget = undefined;
  hydratedLateApproval = undefined;
});
after(() => mock.restoreAll());

test("historical actual attendance remains present after a shift assignment changes", async () => {
  const rows = await reportRecords(actor, filters, now);
  assert.deepEqual(
    rows.map(({ id, status, derived, shift }) => ({
      id,
      status,
      derived,
      shiftId: shift.id,
    })),
    [{ id: "attendance", status: "PRESENT", derived: false, shiftId: "A" }],
  );
});

test("filtering the replacement shift does not fabricate absence over an existing punch", async () => {
  const rows = await reportRecords(actor, { ...filters, shiftId: "B" }, now);
  assert.deepEqual(rows, []);
});

test("an absent-only replacement-shift report also excludes already attended days", async () => {
  const rows = await reportRecords(
    actor,
    { ...filters, shiftId: "B", status: "ABSENT" },
    now,
  );
  assert.deepEqual(rows, []);
});

test("the original shift filter retains the recorded attendance", async () => {
  const rows = await reportRecords(actor, { ...filters, shiftId: "A" }, now);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, "attendance");
  assert.equal(rows[0].status, "PRESENT");
  assert.equal(rows[0].derived, false);
});

test("a replacement-shift day with no attendance is still derived as absent", async () => {
  records = [];
  const rows = await reportRecords(actor, { ...filters, shiftId: "B" }, now);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "ABSENT");
  assert.equal(rows[0].derived, true);
  assert.equal(rows[0].shift.id, "B");
});

test("another employee's punch does not suppress a genuinely missing day", async () => {
  employees.push(employee("missing"));
  const rows = await reportRecords(actor, { ...filters, shiftId: "B" }, now);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].employee?.id, "missing");
  assert.equal(rows[0].status, "ABSENT");
  assert.equal(rows[0].derived, true);
});

function transferEmployee() {
  employees[0] = {
    ...employees[0],
    officeId: "new-office",
    office: { ...office, id: "new-office", name: "New office" },
  };
  records[0].employee = employees[0];
}

test("filtering a transferred employee's new office does not invent absence over the old-office punch", async () => {
  transferEmployee();
  const rows = await reportRecords(
    actor,
    { ...filters, officeId: "new-office" },
    now,
  );
  assert.deepEqual(rows, []);
});

test("the captured original office retains actual history after an employee transfer", async () => {
  transferEmployee();
  const rows = await reportRecords(
    actor,
    { ...filters, officeId: office.id },
    now,
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, "attendance");
  assert.equal(rows[0].status, "PRESENT");
  assert.equal(rows[0].derived, false);
  assert.equal(rows[0].office.id, office.id);
  assert.equal(rows[0].employee?.officeId, "new-office");
});

test("an office filter still derives a genuinely missing day for a transferred employee", async () => {
  transferEmployee();
  records = [];
  const rows = await reportRecords(
    actor,
    { ...filters, officeId: "new-office" },
    now,
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "ABSENT");
  assert.equal(rows[0].derived, true);
  assert.equal(rows[0].office.id, "new-office");
});

test("derived absence uses fixed five-minute grace rather than the legacy shift setting", async () => {
  records = [];
  employees[0].shifts[0].shift.graceMinutes = 15;
  assert.deepEqual(
    await reportRecords(actor, filters, new Date("2026-11-12T09:05:00Z")),
    [],
  );
  const rows = await reportRecords(
    actor,
    filters,
    new Date("2026-11-12T09:05:00.001Z"),
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "ABSENT");
});

test("report totals use the captured regular target instead of a fixed 510 minutes", async () => {
  records[0] = {
    ...records[0],
    ruleVersion: 2,
    requiredWorkMinutes: 450,
    unpaidBreakMinutes: 60,
    halfDayThresholdMinutes: 240,
    shiftTimezone: "Asia/Dhaka",
    checkOutAt: new Date("2026-11-12T17:30:00Z"),
    scheduledEndAt: new Date("2026-11-12T17:30:00Z"),
    workedMinutes: 450,
  };
  const result = await getReport(actor, filters);
  assert.ok("summary" in result);
  assert.equal(result.summary.overtimeMinutes, 0);
  assert.equal(result.items[0].regularWorkedMinutes, 450);
  assert.equal(result.items[0].workShortageMinutes, 0);
  assert.equal(result.items[0].timezone, "Asia/Dhaka");
});

test("hydration retains the captured work target used for report totals", async () => {
  records[0] = {
    ...records[0],
    ruleVersion: 2,
    requiredWorkMinutes: 450,
    unpaidBreakMinutes: 60,
    checkOutAt: new Date("2026-11-12T17:30:00Z"),
    scheduledEndAt: new Date("2026-11-12T17:30:00Z"),
    workedMinutes: 450,
  };
  hydratedWorkTarget = 510;
  const result = await getReport(actor, filters);
  assert.ok("summary" in result);
  assert.equal(result.summary.overtimeMinutes, 0);
  assert.equal(result.items[0].requiredWorkMinutes, 450);
  assert.equal(result.items[0].payableOvertimeMinutes, 0);
});

function lateRecord(status: "PENDING" | "APPROVED" | "REJECTED") {
  const actualArrival = new Date("2026-11-12T09:40:00Z");
  return {
    ...attendance(),
    status: "LATE",
    checkInAt: actualArrival,
    checkOutAt: new Date("2026-11-12T17:30:00Z"),
    scheduledEndAt: new Date("2026-11-12T17:30:00Z"),
    ruleVersion: 2,
    requiredWorkMinutes: 450,
    unpaidBreakMinutes: 60,
    halfDayThresholdMinutes: 240,
    shiftTimezone: "UTC",
    lateMinutes: 40,
    workedMinutes: 410,
    lateApproval: {
      status,
      checkInAt: actualArrival,
      lateMinutes: 40,
      scheduledStartAt: new Date("2026-11-12T09:00:00Z"),
    },
  };
}

for (const status of ["PENDING", "APPROVED", "REJECTED"] as const) {
  test(`JSON report uses the centralized ${status} late-approval outcome for rows and totals`, async () => {
    records = [lateRecord(status)];
    const result = await getReport(actor, filters);
    assert.ok("summary" in result);
    const expected = status === "APPROVED" ? 0 : -80;
    assert.equal(result.summary.overtimeMinutes, expected);
    assert.equal(result.items[0].payableOvertimeMinutes, expected);
    assert.equal(result.items[0].workedMinutes, 410);
    assert.equal(result.items[0].lateMinutes, 40);
    assert.equal(
      result.items[0].regularWorkedMinutes,
      status === "APPROVED" ? 450 : 410,
    );
    assert.equal(
      result.items[0].workShortageMinutes,
      status === "APPROVED" ? 0 : 40,
    );
    assert.equal(
      result.items[0].creditedWorkMinutes,
      status === "APPROVED" ? 450 : 410,
    );
    assert.equal(
      result.items[0].creditedArrivalMinutes,
      status === "APPROVED" ? 40 : 0,
    );
  });
}

test("report hydration retains the same late-approval facts as its summary", async () => {
  records = [lateRecord("APPROVED")];
  hydratedLateApproval = { ...records[0].lateApproval!, status: "REJECTED" };
  const result = await getReport(actor, filters);
  assert.ok("summary" in result);
  assert.equal(result.summary.overtimeMinutes, 0);
  assert.equal(result.items[0].payableOvertimeMinutes, 0);
  assert.equal(result.items[0].isExcusedLate, true);
  assert.equal(result.items[0].lateApprovalStatus, "APPROVED");
});

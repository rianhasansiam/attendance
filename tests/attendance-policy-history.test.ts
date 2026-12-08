import assert from "node:assert/strict";
import { test } from "node:test";
import { attendanceOutcome } from "../src/modules/attendance/outcome";
import {
  officeAt,
  type OfficeAssignmentShape,
  type OfficePolicyVersionShape,
} from "../src/modules/office-history";
import { countSalaryPayableDaysByDate } from "../src/modules/salary/calculations";

const oldOffice = {
  id: "old-office",
  name: "Old office",
  timezone: "UTC",
  weekendDays: [0, 6],
};
const newOffice = {
  id: "new-office",
  name: "New office",
  timezone: "Asia/Dhaka",
  weekendDays: [5],
};
const assignments: OfficeAssignmentShape[] = [
  {
    officeId: oldOffice.id,
    startDate: new Date("2026-11-01T00:00:00Z"),
    endDate: new Date("2026-11-14T00:00:00Z"),
    office: oldOffice,
  },
  {
    officeId: newOffice.id,
    startDate: new Date("2026-11-15T00:00:00Z"),
    endDate: null,
    office: newOffice,
  },
];
const policies: OfficePolicyVersionShape[] = [
  {
    officeId: oldOffice.id,
    effectiveDate: new Date("0001-01-01T00:00:00Z"),
    timezone: "UTC",
    weekendDays: [0, 6],
  },
  {
    officeId: newOffice.id,
    effectiveDate: new Date("0001-01-01T00:00:00Z"),
    timezone: "UTC",
    weekendDays: [],
  },
  {
    officeId: newOffice.id,
    effectiveDate: new Date("2026-11-20T00:00:00Z"),
    timezone: "Asia/Dhaka",
    weekendDays: [5],
  },
];

test("office history resolves the assigned office and policy for each day", () => {
  const current = officeAt(
    oldOffice,
    assignments,
    policies,
    new Date("2026-11-16T00:00:00Z"),
  );
  assert.equal(current.id, newOffice.id);
  assert.deepEqual(current.weekendDays, []);

  const afterPolicy = officeAt(
    oldOffice,
    assignments,
    policies,
    new Date("2026-11-21T00:00:00Z"),
  );
  assert.equal(afterPolicy.id, newOffice.id);
  assert.deepEqual(afterPolicy.weekendDays, [5]);
});

test("salary payable days count weekend changes across an office transfer", () => {
  const result = countSalaryPayableDaysByDate(
    "2026-11-01",
    "2026-11-30",
    (date) =>
      officeAt(oldOffice, assignments, policies, new Date(`${date}T00:00:00Z`))
        .weekendDays,
  );
  assert.equal(result.calendarDays, 30);
  assert.equal(result.weekendDays, 6);
  assert.equal(result.payableDays, 24);
  assert.deepEqual(result.weekendDates, [
    "2026-11-01",
    "2026-11-07",
    "2026-11-08",
    "2026-11-14",
    "2026-11-20",
    "2026-11-27",
  ]);
});

test("live projections use the current shift for an open legacy attendance", () => {
  const result = attendanceOutcome(
    {
      attendanceDate: new Date("2026-11-01T00:00:00Z"),
      status: "PRESENT",
      checkInAt: new Date("2026-11-01T09:10:00Z"),
      checkOutAt: null,
      lateMinutes: 0,
      overtimeMinutes: 0,
      scheduledStartAt: new Date("2026-11-01T08:00:00Z"),
      scheduledEndAt: new Date("2026-11-01T17:00:00Z"),
      ruleVersion: 1,
      shift: {
        timezone: "UTC",
        startTime: "09:00",
        endTime: "18:00",
        graceMinutes: 5,
        halfDayThreshold: 300,
        unpaidBreakMinutes: 30,
      },
    },
    new Date("2026-11-01T19:00:00Z"),
  );
  assert.equal(result.actualLateMinutes, 10);
  assert.equal(
    result.scheduledStartAt?.toISOString(),
    "2026-11-01T09:00:00.000Z",
  );
  assert.equal(
    result.scheduledEndAt?.toISOString(),
    "2026-11-01T18:00:00.000Z",
  );
  assert.equal(result.requiredWorkMinutes, 510);
  assert.equal(result.timezone, "UTC");
});

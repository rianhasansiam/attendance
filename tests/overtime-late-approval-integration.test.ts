import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { db } from "../src/lib/db";
import { attendanceOutcome } from "../src/modules/attendance/outcome";
import { reviewLateApproval } from "../src/modules/attendance/late-approval";
import { correctAttendance } from "../src/modules/management/workflows";
import { getReport } from "../src/modules/reports/service";
import {
  calculateSalaries,
  salaryStatementForExport,
} from "../src/modules/salary/service";

const database = process.env.TEST_DATABASE_URL;
if (database) {
  const url = new URL(database);
  assert.ok(
    ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) &&
      url.pathname.includes("test"),
    "Use an explicitly disposable local test database.",
  );
  process.env.DATABASE_URL = database;
}
Object.assign(process.env, {
  AUTH_SECRET: "late-reapproval-test-secret-never-for-production",
  AUTH_URL: "https://late-reapproval.invalid",
  GOOGLE_CLIENT_ID: "late-reapproval-test",
  GOOGLE_CLIENT_SECRET: "late-reapproval-test",
  WEBAUTHN_RP_ID: "late-reapproval.invalid",
  WEBAUTHN_ORIGIN: "https://late-reapproval.invalid",
  TRUSTED_PROXY_MODE: "none",
});
const integration = database ? test : test.skip;
after(async () => {
  if (database) await db.$disconnect();
});

async function fixture(extraMinutes = 0) {
  const key = randomUUID();
  const day = new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10);
  const start = new Date(`${day}T08:30:00Z`);
  const end = new Date(`${day}T17:30:00Z`);
  const originalArrival = new Date(start.getTime() + 15 * 60_000);
  const correctedArrival = new Date(start.getTime() + 40 * 60_000);
  const departure = new Date(end.getTime() + extraMinutes * 60_000);
  const oldReviewer = await db.user.create({
    data: {
      name: "Original late reviewer",
      email: `${key}-old@example.test`,
      role: "ADMIN",
    },
  });
  const reviewer = await db.user.create({
    data: {
      name: "Current late reviewer",
      email: `${key}-new@example.test`,
      role: "SUPER_ADMIN",
    },
  });
  const office = await db.office.create({
    data: {
      name: `Reapproval office ${key}`,
      address: "Disposable test fixture",
      latitude: 0,
      longitude: 0,
      timezone: "UTC",
      weekendDays: [],
    },
  });
  const user = await db.user.create({
    data: {
      name: "Late employee",
      email: `${key}-employee@example.test`,
      role: "EMPLOYEE",
    },
  });
  const employee = await db.employee.create({
    data: {
      employeeCode: `RE-${key}`,
      userId: user.id,
      officeId: office.id,
      joinedAt: new Date("2020-01-01Z"),
    },
  });
  const shift = await db.shift.create({
    data: {
      name: `Reapproval shift ${key}`,
      officeId: office.id,
      startTime: "08:30",
      endTime: "17:30",
      unpaidBreakMinutes: 30,
      graceMinutes: 5,
      halfDayThreshold: 240,
      timezone: "UTC",
    },
  });
  await db.employeeShift.create({
    data: {
      employeeId: employee.id,
      shiftId: shift.id,
      startDate: new Date("2020-01-01Z"),
    },
  });
  const attendance = await db.attendance.create({
    data: {
      employeeId: employee.id,
      officeId: office.id,
      shiftId: shift.id,
      attendanceDate: new Date(`${day}T00:00:00Z`),
      checkInAt: originalArrival,
      checkOutAt: departure,
      scheduledStartAt: start,
      scheduledEndAt: end,
      ruleVersion: 2,
      requiredWorkMinutes: 510,
      unpaidBreakMinutes: 30,
      halfDayThresholdMinutes: 240,
      shiftTimezone: "UTC",
      lateMinutes: 15,
      lateReason: "Traffic caused the recorded arrival delay.",
      workedMinutes: 495 + extraMinutes,
      overtimeMinutes: Math.max(0, extraMinutes - 15),
      status: "LATE",
    },
  });
  const lateApproval = await db.lateApprovalRequest.create({
    data: {
      attendanceId: attendance.id,
      checkInAt: originalArrival,
      scheduledStartAt: start,
      lateMinutes: 15,
      reason: "Traffic caused the recorded arrival delay.",
      status: "APPROVED",
      requestedAt: new Date(originalArrival.getTime() + 60_000),
      reviewedAt: new Date(originalArrival.getTime() + 2 * 60_000),
      reviewedById: oldReviewer.id,
    },
  });
  await correctAttendance(reviewer, attendance.id, {
    checkInAt: correctedArrival.toISOString(),
    reason:
      "Corrected the employee's physical arrival time using the original shift snapshot.",
  });
  return {
    reviewer,
    oldReviewer,
    employee,
    user,
    attendance,
    lateApproval,
    day,
    period: day.slice(0, 7),
    originalArrival,
    correctedArrival,
    start,
    end,
    departure,
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function saved(f: Fixture) {
  return db.attendance.findUniqueOrThrow({
    where: { id: f.attendance.id },
    include: { lateApproval: true, overtimeRequest: true, shift: true },
  });
}
function currentFacts(f: Fixture) {
  return {
    checkInAt: f.correctedArrival.toISOString(),
    scheduledStartAt: f.start.toISOString(),
    lateMinutes: 40,
  };
}
function reapprove(f: Fixture) {
  return reviewLateApproval(f.reviewer, f.lateApproval.id, {
    status: "APPROVED",
    reviewNote:
      "Reviewed the corrected physical arrival and approve the current attendance facts.",
    currentAttendance: currentFacts(f),
  });
}
async function financialViews(f: Fixture) {
  const report = await getReport(f.reviewer, {
    from: f.day,
    to: f.day,
    employeeId: f.employee.id,
    format: "json",
    page: 1,
    pageSize: 25,
  });
  assert.ok("summary" in report);
  const [salary] = await calculateSalaries(f.reviewer, {
    period: f.period,
    from: f.day,
    to: f.day,
    employeeIds: [f.employee.id],
  });
  assert.equal(report.summary.overtimeMinutes, salary.payableOvertimeMinutes);
  return { report, salary };
}

integration(
  "a stale finalized late approval waives nothing until explicit current-facts reapproval",
  async () => {
    const f = await fixture();
    await db.salarySetting.create({
      data: {
        employeeId: f.employee.id,
        effectiveMonth: new Date(`${f.period}-01T00:00:00Z`),
        revision: 1,
        baseSalary: "26000.00",
        overtimeHourlyRate: "60.00",
        createdById: f.reviewer.id,
      },
    });
    const before = await saved(f);
    assert.equal(attendanceOutcome(before).isExcusedLate, false);
    const oldViews = await financialViews(f);
    assert.equal(oldViews.salary.payableOvertimeMinutes, -80);
    assert.equal(oldViews.salary.totalSalary, "920.00");
    await assert.rejects(
      reviewLateApproval(f.reviewer, f.lateApproval.id, { status: "APPROVED" }),
      { code: "LATE_APPROVAL_ALREADY_REVIEWED", status: 409 },
    );
    const result = await reapprove(f);
    assert.equal(result.status, "APPROVED");
    assert.equal(result.checkInAt.getTime(), f.correctedArrival.getTime());
    assert.equal(result.scheduledStartAt?.getTime(), f.start.getTime());
    assert.equal(result.lateMinutes, 40);
    assert.equal(result.reviewedBy?.id, f.reviewer.id);
    assert.equal(result.reason, f.lateApproval.reason);
    assert.equal(
      result.requestedAt.getTime(),
      f.lateApproval.requestedAt.getTime(),
    );
    const after = await saved(f);
    assert.equal(after.checkInAt?.getTime(), before.checkInAt?.getTime());
    assert.equal(after.checkOutAt?.getTime(), before.checkOutAt?.getTime());
    assert.equal(after.workedMinutes, 470);
    assert.equal(after.workedMinutes, before.workedMinutes);
    const outcome = attendanceOutcome(after);
    assert.equal(outcome.isExcusedLate, true);
    assert.equal(outcome.creditedWorkMinutes, 510);
    assert.equal(outcome.payableOvertimeMinutes, 0);
    const newViews = await financialViews(f);
    assert.equal(newViews.salary.payableOvertimeMinutes, 0);
    assert.equal(newViews.salary.totalSalary, "1000.00");
    await assert.rejects(
      salaryStatementForExport(f.reviewer, {
        employeeId: f.employee.id,
        period: f.period,
        from: f.day,
        to: f.day,
        token: oldViews.salary.token,
      }),
      { code: "SALARY_SOURCE_CHANGED" },
    );
    const audit = await db.auditLog.findFirstOrThrow({
      where: {
        resourceId: f.lateApproval.id,
        action: "LATE_APPROVAL_REAPPROVED",
      },
    });
    const previous = audit.previousState as Record<string, unknown>;
    const next = audit.newState as Record<string, unknown>;
    assert.equal(previous.checkInAt, f.originalArrival.toISOString());
    assert.equal(previous.lateMinutes, 15);
    assert.equal(
      (previous.reviewedBy as Record<string, unknown>).id,
      f.oldReviewer.id,
    );
    assert.equal(next.checkInAt, f.correctedArrival.toISOString());
    assert.equal(next.lateMinutes, 40);
    assert.equal(
      (next.reviewedBy as Record<string, unknown>).id,
      f.reviewer.id,
    );
    assert.equal(
      await db.attendanceEvent.count({
        where: {
          attendanceId: f.attendance.id,
          type: "LATE_APPROVAL_REAPPROVED",
        },
      }),
      1,
    );
    assert.equal(
      await db.overtimeRequest.count({
        where: { attendanceId: f.attendance.id },
      }),
      0,
    );
    await assert.rejects(reapprove(f), {
      code: "ATTENDANCE_CHANGED",
      status: 409,
    });
    assert.equal(
      await db.auditLog.count({
        where: {
          resourceId: f.lateApproval.id,
          action: "LATE_APPROVAL_REAPPROVED",
        },
      }),
      1,
    );
  },
);

integration(
  "reapproval rejects stale confirmation facts without replacing the original decision",
  async () => {
    const f = await fixture();
    for (const changed of [
      { checkInAt: f.originalArrival.toISOString() },
      { scheduledStartAt: new Date(f.start.getTime() + 60_000).toISOString() },
      { lateMinutes: 41 },
    ]) {
      await assert.rejects(
        reviewLateApproval(f.reviewer, f.lateApproval.id, {
          status: "APPROVED",
          reviewNote:
            "Reviewing the corrected arrival after comparing the displayed facts.",
          currentAttendance: { ...currentFacts(f), ...changed },
        }),
        { code: "ATTENDANCE_CHANGED", status: 409 },
      );
    }
    const result = await saved(f);
    assert.equal(
      result.lateApproval!.checkInAt.getTime(),
      f.originalArrival.getTime(),
    );
    assert.equal(result.lateApproval!.lateMinutes, 15);
    assert.equal(result.lateApproval!.reviewedById, f.oldReviewer.id);
    assert.equal(attendanceOutcome(result).isExcusedLate, false);
  },
);

integration(
  "an administrator cannot reapprove their own corrected arrival",
  async () => {
    const f = await fixture();
    await db.user.update({ where: { id: f.user.id }, data: { role: "ADMIN" } });
    await assert.rejects(
      reviewLateApproval({ id: f.user.id, role: "ADMIN" }, f.lateApproval.id, {
        status: "APPROVED",
        reviewNote: "Attempted review of my corrected arrival.",
        currentAttendance: currentFacts(f),
      }),
      { code: "SELF_APPROVAL", status: 403 },
    );
    assert.equal(attendanceOutcome(await saved(f)).isExcusedLate, false);
  },
);

integration(
  "reapproving current late facts does not resize an independently approved overtime request",
  async () => {
    const f = await fixture(115);
    const attendance = await saved(f);
    const request = await db.overtimeRequest.create({
      data: {
        attendanceId: attendance.id,
        checkInAt: attendance.checkInAt!,
        scheduledEndAt: attendance.scheduledEndAt!,
        checkOutAt: attendance.checkOutAt!,
        requestedMinutes: 75,
        ruleVersion: 2,
        requiredWorkMinutes: 510,
        unpaidBreakMinutes: 30,
        reason: "Completed the requested work after regular duty.",
        status: "APPROVED",
        reviewedById: f.reviewer.id,
        reviewedAt: new Date(),
      },
    });
    assert.equal(attendanceOutcome(await saved(f)).payableOvertimeMinutes, 35);
    await reapprove(f);
    const result = await saved(f);
    const outcome = attendanceOutcome(result);
    assert.equal(outcome.extraWorkedMinutes, 115);
    assert.equal(outcome.requestedOvertimeMinutes, 75);
    assert.equal(outcome.approvedOvertimeMinutes, 75);
    assert.equal(outcome.payableOvertimeMinutes, 75);
    assert.deepEqual(result.overtimeRequest, request);
  },
);

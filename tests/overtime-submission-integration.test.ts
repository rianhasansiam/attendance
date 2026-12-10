import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { Client } from "pg";
import { db } from "../src/lib/db";
import { attendanceOutcome } from "../src/modules/attendance/outcome";
import { reviewLateApproval } from "../src/modules/attendance/late-approval";
import { reviewOvertimeRequest } from "../src/modules/attendance/overtime-approval";
import { submitOvertimeRequest } from "../src/modules/attendance/overtime-submission";
import { calculateCheckOut } from "../src/modules/shifts/calculations";
import { correctAttendance } from "../src/modules/management/workflows";
import { reportFilterSchema } from "../src/modules/management/validation";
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
  AUTH_SECRET: "overtime-submission-test-secret-never-for-production",
  AUTH_URL: "https://overtime.invalid",
  GOOGLE_CLIENT_ID: "overtime-test",
  GOOGLE_CLIENT_SECRET: "overtime-test",
  WEBAUTHN_RP_ID: "overtime.invalid",
  WEBAUTHN_ORIGIN: "https://overtime.invalid",
  TRUSTED_PROXY_MODE: "none",
});
const integration = database ? test : test.skip;
const reason =
  "Completed the stock reconciliation and verified outstanding orders.";
after(async () => {
  if (database) await db.$disconnect();
});

async function fixture({
  extraMinutes = 75,
  lateMinutes = 40,
  lateStatus = "PENDING",
  complete = true,
  ruleVersion = 2,
}: {
  extraMinutes?: number;
  lateMinutes?: number;
  lateStatus?: "PENDING" | "APPROVED" | "REJECTED";
  complete?: boolean;
  ruleVersion?: number;
} = {}) {
  const key = randomUUID();
  // A completed date in the past proves submission cannot grow time using now.
  const day = new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10);
  const scheduledStartAt = new Date(`${day}T08:30:00Z`);
  const scheduledEndAt = new Date(`${day}T17:30:00Z`);
  const checkInAt = new Date(scheduledStartAt.getTime() + lateMinutes * 60_000);
  const checkOutAt = new Date(scheduledEndAt.getTime() + extraMinutes * 60_000);
  const policy = { requiredWorkMinutes: 510, unpaidBreakMinutes: 30 };
  const office = await db.office.create({
    data: {
      name: `Late credit office ${key}`,
      address: "Disposable test fixture",
      latitude: 0,
      longitude: 0,
      timezone: "UTC",
      weekendDays: [],
      requireWebAuthn: false,
      requireApprovedDevice: false,
      requireGeofence: false,
      requireOfficeNetwork: false,
    },
  });
  const user = await db.user.create({
    data: {
      name: `Late credit employee ${key}`,
      email: `${key}@example.test`,
      role: "EMPLOYEE",
      googleAccountId: `google-${key}`,
    },
  });
  const employee = await db.employee.create({
    data: {
      userId: user.id,
      officeId: office.id,
      employeeCode: `LC-${key}`,
      joinedAt: new Date("2020-01-01Z"),
    },
  });
  const shift = await db.shift.create({
    data: {
      name: `Late credit shift ${key}`,
      startTime: "08:30",
      endTime: "17:30",
      unpaidBreakMinutes: 30,
      graceMinutes: 5,
      officeId: office.id,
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
  const reviewer = await db.user.create({
    data: {
      name: "Late credit reviewer",
      email: `${randomUUID()}@example.test`,
      role: "SUPER_ADMIN",
    },
  });
  const session = await db.session.create({
    data: {
      userId: user.id,
      sessionToken: randomUUID(),
      expires: new Date(Date.now() + 86_400_000),
    },
  });
  const departure = calculateCheckOut(
    checkInAt,
    checkOutAt,
    240,
    lateMinutes,
    scheduledEndAt,
    ruleVersion === 2 ? policy : undefined,
  );
  const attendance = await db.attendance.create({
    data: {
      employeeId: employee.id,
      officeId: office.id,
      shiftId: shift.id,
      attendanceDate: new Date(`${day}T00:00:00Z`),
      scheduledStartAt,
      scheduledEndAt,
      ruleVersion,
      requiredWorkMinutes: ruleVersion === 2 ? 510 : null,
      unpaidBreakMinutes: ruleVersion === 2 ? 30 : null,
      halfDayThresholdMinutes: ruleVersion === 2 ? 240 : null,
      shiftTimezone: ruleVersion === 2 ? "UTC" : null,
      checkInAt,
      checkOutAt: complete ? checkOutAt : null,
      status: complete ? departure.status : "LATE",
      lateMinutes,
      workedMinutes: complete ? departure.workedMinutes : 0,
      overtimeMinutes: complete ? departure.overtimeMinutes : 0,
    },
  });
  const lateApproval = await db.lateApprovalRequest.create({
    data: {
      attendanceId: attendance.id,
      checkInAt,
      scheduledStartAt,
      lateMinutes,
      reason: "Transport disruption delayed arrival.",
      status: lateStatus,
      ...(lateStatus !== "PENDING"
        ? { reviewedById: reviewer.id, reviewedAt: new Date() }
        : {}),
    },
  });
  return {
    actor: { ...user, employee, sessionId: session.id },
    attendance,
    lateApproval,
    reviewer,
    day,
    period: day.slice(0, 7),
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
async function saved(f: Fixture) {
  return db.attendance.findUniqueOrThrow({
    where: { id: f.attendance.id },
    include: { lateApproval: true, overtimeRequest: true, shift: true },
  });
}
async function configureSalary(f: Fixture) {
  await db.salarySetting.create({
    data: {
      employeeId: f.actor.employee.id,
      effectiveMonth: new Date(`${f.period}-01T00:00:00Z`),
      revision: 1,
      baseSalary: "26000.00",
      overtimeHourlyRate: "60.00",
      createdById: f.reviewer.id,
    },
  });
}
async function reportAndSalary(f: Fixture) {
  const report = await getReport(
    f.reviewer,
    reportFilterSchema.parse({
      from: f.day,
      to: f.day,
      employeeId: f.actor.employee.id,
      format: "json",
      page: 1,
      pageSize: 25,
    }),
  );
  assert.ok("summary" in report);
  const [salary] = await calculateSalaries(f.reviewer, {
    period: f.period,
    from: f.day,
    to: f.day,
    employeeIds: [f.actor.employee.id],
  });
  assert.equal(report.summary.overtimeMinutes, salary.payableOvertimeMinutes);
  return { report, salary };
}

integration(
  "late approval after checkout permits a reasoned pending request using saved times",
  async () => {
    const f = await fixture();
    await assert.rejects(
      () => submitOvertimeRequest(f.actor, f.attendance.id, { reason }),
      { code: "OVERTIME_NOT_ELIGIBLE", status: 409 },
    );
    await reviewLateApproval(f.reviewer, f.lateApproval.id, {
      status: "APPROVED",
    });
    assert.equal(
      await db.overtimeRequest.count({
        where: { attendanceId: f.attendance.id },
      }),
      0,
    );
    const result = await submitOvertimeRequest(f.actor, f.attendance.id, {
      reason,
    });
    assert.equal(result.overtimeRequestStatus, "PENDING");
    assert.equal(result.requestedOvertimeMinutes, 75);
    assert.equal(result.approvedOvertimeMinutes, 0);
    assert.equal(result.payableOvertimeMinutes, 0);
    const attendance = await saved(f);
    assert.equal(
      attendance.checkInAt?.getTime(),
      f.attendance.checkInAt?.getTime(),
    );
    assert.equal(
      attendance.checkOutAt?.getTime(),
      f.attendance.checkOutAt?.getTime(),
    );
    assert.equal(attendance.workedMinutes, f.attendance.workedMinutes);
    assert.equal(
      attendance.overtimeRequest!.creditedStartAt?.getTime(),
      f.attendance.scheduledStartAt?.getTime(),
    );
    assert.equal(
      attendance.overtimeRequest!.checkOutAt.getTime(),
      f.attendance.checkOutAt!.getTime(),
    );
    assert.equal(attendance.overtimeRequest!.reason, reason);
    assert.equal(
      await db.attendanceEvent.count({
        where: { attendanceId: attendance.id, type: "OVERTIME_REQUESTED" },
      }),
      1,
    );
    assert.equal(
      await db.auditLog.count({
        where: {
          resourceId: attendance.overtimeRequest!.id,
          action: "OVERTIME_REQUESTED",
        },
      }),
      1,
    );
    await reviewOvertimeRequest(f.reviewer, attendance.overtimeRequest!.id, {
      status: "APPROVED",
    });
    const approved = attendanceOutcome(await saved(f));
    assert.equal(approved.approvedOvertimeMinutes, 75);
    assert.equal(approved.payableOvertimeMinutes, 75);
  },
);

integration(
  "post-checkout requests keep the strict 60/61-minute boundary",
  async () => {
    for (const extraMinutes of [60, 61]) {
      const f = await fixture({ extraMinutes, lateStatus: "APPROVED" });
      if (extraMinutes === 60) {
        await assert.rejects(
          () => submitOvertimeRequest(f.actor, f.attendance.id, { reason }),
          { code: "OVERTIME_NOT_ELIGIBLE" },
        );
        assert.equal(
          await db.overtimeRequest.count({
            where: { attendanceId: f.attendance.id },
          }),
          0,
        );
      } else {
        const result = await submitOvertimeRequest(f.actor, f.attendance.id, {
          reason,
        });
        assert.equal(result.requestedOvertimeMinutes, 61);
        assert.equal(result.approvedOvertimeMinutes, 0);
      }
    }
  },
);

integration(
  "an existing pending, approved or rejected request cannot be resized or reopened",
  async () => {
    for (const status of ["PENDING", "APPROVED", "REJECTED"] as const) {
      const f = await fixture({ lateStatus: "APPROVED" });
      await submitOvertimeRequest(f.actor, f.attendance.id, { reason });
      const request = (await saved(f)).overtimeRequest!;
      if (status !== "PENDING")
        await reviewOvertimeRequest(f.reviewer, request.id, { status });
      await assert.rejects(
        () =>
          submitOvertimeRequest(f.actor, f.attendance.id, {
            reason: `${reason} Additional explanation.`,
          }),
        { code: "OVERTIME_ALREADY_REQUESTED" },
      );
      const retained = (await saved(f)).overtimeRequest!;
      assert.equal(retained.id, request.id);
      assert.equal(retained.status, status);
      assert.equal(retained.requestedMinutes, 75);
      assert.equal(retained.reason, reason);
      assert.equal(
        await db.attendanceEvent.count({
          where: { attendanceId: f.attendance.id, type: "OVERTIME_REQUESTED" },
        }),
        1,
      );
    }
  },
);

integration(
  "concurrent submissions create one pending request and one audit/event pair",
  async () => {
    const f = await fixture({ lateStatus: "APPROVED" });
    const results = await Promise.allSettled([
      submitOvertimeRequest(f.actor, f.attendance.id, { reason }),
      submitOvertimeRequest(f.actor, f.attendance.id, { reason }),
    ]);
    assert.equal(
      results.filter((result) => result.status === "fulfilled").length,
      1,
    );
    const request = (await saved(f)).overtimeRequest!;
    assert.equal(request.status, "PENDING");
    assert.equal(
      await db.overtimeRequest.count({
        where: { attendanceId: f.attendance.id },
      }),
      1,
    );
    assert.equal(
      await db.attendanceEvent.count({
        where: { attendanceId: f.attendance.id, type: "OVERTIME_REQUESTED" },
      }),
      1,
    );
    assert.equal(
      await db.auditLog.count({
        where: { resourceId: request.id, action: "OVERTIME_REQUESTED" },
      }),
      1,
    );
  },
);

integration(
  "post-checkout submission rechecks ownership, active identity and persisted session",
  async () => {
    const f = await fixture({ lateStatus: "APPROVED" });
    const other = await fixture({ lateStatus: "APPROVED" });
    await assert.rejects(
      () => submitOvertimeRequest(other.actor, f.attendance.id, { reason }),
      { code: "ATTENDANCE_NOT_FOUND" },
    );
    await db.session.delete({ where: { id: f.actor.sessionId } });
    await assert.rejects(
      () => submitOvertimeRequest(f.actor, f.attendance.id, { reason }),
      { code: "USER_NOT_AUTHORIZED" },
    );
    await db.user.update({
      where: { id: other.actor.id },
      data: { status: "INACTIVE" },
    });
    await assert.rejects(
      () => submitOvertimeRequest(other.actor, other.attendance.id, { reason }),
      { code: "USER_INACTIVE" },
    );
    assert.equal(
      await db.overtimeRequest.count({
        where: { attendanceId: { in: [f.attendance.id, other.attendance.id] } },
      }),
      0,
    );
  },
);

integration(
  "open, legacy and stale-late-approval attendance cannot submit new requests",
  async () => {
    const open = await fixture({ complete: false, lateStatus: "APPROVED" });
    await assert.rejects(
      () => submitOvertimeRequest(open.actor, open.attendance.id, { reason }),
      { code: "ATTENDANCE_INCOMPLETE" },
    );
    const legacy = await fixture({ ruleVersion: 1, lateStatus: "APPROVED" });
    await assert.rejects(
      () =>
        submitOvertimeRequest(legacy.actor, legacy.attendance.id, { reason }),
      { code: "OVERTIME_NOT_ELIGIBLE" },
    );
    const stale = await fixture({ lateStatus: "APPROVED" });
    await db.lateApprovalRequest.update({
      where: { id: stale.lateApproval.id },
      data: { checkInAt: new Date(stale.attendance.checkInAt!.getTime() + 1) },
    });
    await assert.rejects(
      () => submitOvertimeRequest(stale.actor, stale.attendance.id, { reason }),
      { code: "OVERTIME_NOT_ELIGIBLE" },
    );
  },
);

integration(
  "a corrected credited request synchronizes its facts and remains reviewable",
  async () => {
    const f = await fixture({ lateStatus: "APPROVED" });
    await submitOvertimeRequest(f.actor, f.attendance.id, { reason });
    const request = (await saved(f)).overtimeRequest!;
    const correctedCheckout = new Date(
      f.attendance.checkOutAt!.getTime() + 60_000,
    );
    await correctAttendance(f.reviewer, f.attendance.id, {
      checkOutAt: correctedCheckout.toISOString(),
      reason: "Corrected the recorded checkout time.",
    });
    const synchronized = (await saved(f)).overtimeRequest!;
    assert.equal(
      synchronized.checkOutAt.getTime(),
      correctedCheckout.getTime(),
    );
    assert.equal(synchronized.requestedMinutes, request.requestedMinutes + 1);
    await reviewOvertimeRequest(f.reviewer, request.id, { status: "APPROVED" });
    assert.equal(
      attendanceOutcome(await saved(f)).approvedOvertimeMinutes,
      synchronized.requestedMinutes,
    );
  },
);

integration(
  "later late approval preserves existing approved overtime and invalidates the salary preview",
  async () => {
    const f = await fixture({ extraMinutes: 115 });
    await configureSalary(f);
    await submitOvertimeRequest(f.actor, f.attendance.id, { reason });
    const request = (await saved(f)).overtimeRequest!;
    assert.equal(request.requestedMinutes, 75);
    assert.equal(request.creditedStartAt, null);
    await reviewOvertimeRequest(f.reviewer, request.id, { status: "APPROVED" });
    const before = await reportAndSalary(f);
    assert.equal(before.salary.payableOvertimeMinutes, 35);
    await reviewLateApproval(f.reviewer, f.lateApproval.id, {
      status: "APPROVED",
    });
    const result = attendanceOutcome(await saved(f));
    assert.equal(result.extraWorkedMinutes, 115);
    assert.equal(result.approvedOvertimeMinutes, 75);
    assert.equal(result.payableOvertimeMinutes, 75);
    await assert.rejects(
      () => submitOvertimeRequest(f.actor, f.attendance.id, { reason }),
      { code: "OVERTIME_ALREADY_REQUESTED" },
    );
    await assert.rejects(
      () =>
        salaryStatementForExport(f.reviewer, {
          employeeId: f.actor.employee.id,
          period: f.period,
          from: f.day,
          to: f.day,
          token: before.salary.token,
        }),
      { code: "SALARY_SOURCE_CHANGED" },
    );
    const after = await reportAndSalary(f);
    assert.equal(after.salary.payableOvertimeMinutes, 75);
  },
);

integration(
  "late approval waives arrival shortage and tiered penalty consistently in reports and salary",
  async () => {
    for (const lateStatus of ["PENDING", "REJECTED", "APPROVED"] as const) {
      const f = await fixture({ extraMinutes: 0, lateStatus });
      await configureSalary(f);
      const attendance = await saved(f);
      const outcome = attendanceOutcome(attendance);
      const excused = lateStatus === "APPROVED";
      assert.equal(attendance.workedMinutes, 470);
      assert.equal(outcome.creditedWorkMinutes, excused ? 510 : 470);
      assert.equal(outcome.workShortageMinutes, excused ? 0 : 40);
      assert.equal(outcome.payableOvertimeMinutes, excused ? 0 : -80);
      assert.equal(
        attendance.checkInAt?.getTime(),
        f.attendance.checkInAt?.getTime(),
      );
      assert.equal(
        attendance.checkOutAt?.getTime(),
        f.attendance.checkOutAt?.getTime(),
      );
      const { salary } = await reportAndSalary(f);
      assert.equal(salary.payableOvertimeMinutes, excused ? 0 : -80);
      assert.equal(salary.totalSalary, excused ? "1000.00" : "920.00");
    }
  },
);

integration(
  "database rejects an earlier overtime credit basis without matching approved late facts",
  async () => {
    const f = await fixture();
    const client = new Client({ connectionString: database });
    await client.connect();
    try {
      await assert.rejects(
        client.query(
          `INSERT INTO "OvertimeRequest" (id,"attendanceId","checkInAt","checkOutAt","scheduledEndAt","requestedMinutes","ruleVersion","requiredWorkMinutes","unpaidBreakMinutes","creditedStartAt",reason,"updatedAt") VALUES ($1,$2,$3,$4,$5,75,2,510,30,$6,$7,NOW())`,
          [
            randomUUID(),
            f.attendance.id,
            f.attendance.checkInAt,
            f.attendance.checkOutAt,
            f.attendance.scheduledEndAt,
            f.attendance.scheduledStartAt,
            reason,
          ],
        ),
        { code: "23514" },
      );
    } finally {
      await client.end();
    }
    assert.equal(
      await db.overtimeRequest.count({
        where: { attendanceId: f.attendance.id },
      }),
      0,
    );
  },
);

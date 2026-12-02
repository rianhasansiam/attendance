import assert from "node:assert/strict";
import { test } from "node:test";
import {
  calculateEligibleOvertime,
  countedOvertimeMinutes,
  MINIMUM_ELIGIBLE_OVERTIME_MINUTES,
  resolveWorkingTimePolicy,
} from "../src/modules/attendance/overtime-policy";
import {
  attendanceOutcome,
  overtimeRequestMatchesAttendance,
} from "../src/modules/attendance/outcome";
import {
  calculateCheckOut,
  getShiftWindow,
} from "../src/modules/shifts/calculations";

const checkInAt = new Date("2026-11-12T08:30:00Z");
const scheduledEndAt = new Date("2026-11-12T17:30:00Z");
const policy = { requiredWorkMinutes: 510, unpaidBreakMinutes: 30 };
const checkout = (minutes: number) =>
  new Date(scheduledEndAt.getTime() + minutes * 60_000);
const facts = {
  ruleVersion: 2,
  ...policy,
  scheduledStartAt: checkInAt,
  halfDayThresholdMinutes: 240,
  shiftTimezone: "UTC",
  status: "PRESENT",
  lateMinutes: 0,
  checkInAt,
  checkOutAt: checkout(75),
  scheduledEndAt,
  overtimeMinutes: 75,
  workedMinutes: 585,
};
const request = {
  id: "request-1",
  status: "APPROVED" as const,
  ruleVersion: 2,
  ...policy,
  checkInAt,
  checkOutAt: facts.checkOutAt,
  scheduledEndAt,
  requestedMinutes: 75,
  updatedAt: new Date("2026-11-12T19:00:00Z"),
};

test("required regular work is derived from each configured schedule and unpaid break", () => {
  assert.deepEqual(
    resolveWorkingTimePolicy(checkInAt, scheduledEndAt, 30),
    policy,
  );
  assert.deepEqual(
    resolveWorkingTimePolicy(
      new Date("2026-11-12T09:00:00Z"),
      scheduledEndAt,
      60,
    ),
    { requiredWorkMinutes: 450, unpaidBreakMinutes: 60 },
  );
  for (const invalid of [-1, 540, 541, 0.5, Number.NaN])
    assert.throws(() =>
      resolveWorkingTimePolicy(checkInAt, scheduledEndAt, invalid),
    );
});

for (const minutes of [0, 1, 29, 30, 45, 59, 60, 61, 75, 120]) {
  test(`${minutes} extra minutes: new rules require more than 60 and credit the full approved duration`, () => {
    assert.equal(
      calculateEligibleOvertime(
        checkInAt,
        checkout(minutes),
        scheduledEndAt,
        policy,
      ),
      minutes,
    );
    const result = attendanceOutcome({
      ...facts,
      checkOutAt: checkout(minutes),
      overtimeRequest: {
        ...request,
        checkOutAt: checkout(minutes),
        requestedMinutes: minutes,
      },
    });
    assert.equal(
      result.approvedOvertimeMinutes,
      minutes > MINIMUM_ELIGIBLE_OVERTIME_MINUTES ? minutes : 0,
    );
  });
}

test("60m59s is ineligible; 61 completed extra minutes qualifies", () => {
  const almost = new Date(checkout(61).getTime() - 1);
  assert.equal(
    calculateEligibleOvertime(checkInAt, almost, scheduledEndAt, policy),
    60,
  );
  assert.equal(
    attendanceOutcome({
      ...facts,
      checkOutAt: almost,
      overtimeRequest: { ...request, checkOutAt: almost, requestedMinutes: 60 },
    }).approvedOvertimeMinutes,
    0,
  );
  assert.equal(
    calculateEligibleOvertime(checkInAt, checkout(61), scheduledEndAt, policy),
    61,
  );
});

for (const status of ["PENDING", "APPROVED", "REJECTED"] as const) {
  test(`${status} retains requested minutes and credits only an approved request`, () => {
    const result = attendanceOutcome({
      ...facts,
      overtimeRequest: { ...request, status },
    });
    assert.equal(result.requestedOvertimeMinutes, 75);
    assert.equal(result.overtimeRequestStatus, status);
    assert.equal(
      result.approvedOvertimeMinutes,
      status === "APPROVED" ? 75 : 0,
    );
  });
}

test("the two regular-work examples subtract their captured unpaid breaks", () => {
  const end = new Date("2026-11-12T17:30:00Z");
  for (const [arrival, regular, unpaidBreak] of [
    ["08:30", 510, 30],
    ["09:00", 450, 60],
  ] as const) {
    const starts = new Date(`2026-11-12T${arrival}:00Z`);
    const captured = {
      requiredWorkMinutes: regular,
      unpaidBreakMinutes: unpaidBreak,
    };
    const result = calculateCheckOut(starts, end, 240, 0, end, captured);
    assert.equal(result.workedMinutes, regular);
    assert.equal(calculateEligibleOvertime(starts, end, end, captured), 0);
    assert.equal(
      calculateEligibleOvertime(
        starts,
        new Date(end.getTime() + 75 * 60_000),
        end,
        captured,
      ),
      75,
    );
  }
});

test("late arrival must finish the required regular work before overtime begins", () => {
  const lateArrival = new Date("2026-11-12T09:30:00Z");
  assert.equal(
    calculateEligibleOvertime(
      lateArrival,
      checkout(30),
      scheduledEndAt,
      policy,
    ),
    0,
  );
  assert.equal(
    calculateEligibleOvertime(
      lateArrival,
      checkout(90),
      scheduledEndAt,
      policy,
    ),
    30,
  );
  assert.equal(
    calculateEligibleOvertime(
      lateArrival,
      checkout(121),
      scheduledEndAt,
      policy,
    ),
    61,
  );
});

test("early arrival cannot earn overtime before scheduled duty end", () => {
  const earlyArrival = new Date("2026-11-12T07:00:00Z");
  assert.equal(
    calculateEligibleOvertime(
      earlyArrival,
      scheduledEndAt,
      scheduledEndAt,
      policy,
    ),
    0,
  );
  assert.equal(
    calculateEligibleOvertime(
      earlyArrival,
      checkout(61),
      scheduledEndAt,
      policy,
    ),
    61,
  );
});

test("historical positive and unknown balances never earn automatic credit", () => {
  for (const overtimeMinutes of [null, 30, 75, 120]) {
    const result = attendanceOutcome({
      ...facts,
      ruleVersion: 1,
      requiredWorkMinutes: null,
      unpaidBreakMinutes: null,
      overtimeMinutes,
      scheduledEndAt: null,
    });
    assert.equal(result.overtimeMinutes, overtimeMinutes);
    assert.equal(result.approvedOvertimeMinutes, 0);
    assert.equal(result.requestedOvertimeMinutes, null);
  }
});

test("existing legacy approvals retain their original 60-minute eligibility", () => {
  const atSixty = checkout(60);
  const legacy = {
    ...facts,
    ruleVersion: 1,
    requiredWorkMinutes: null,
    unpaidBreakMinutes: null,
    checkOutAt: atSixty,
  };
  const approval = {
    ...request,
    ruleVersion: 1,
    requiredWorkMinutes: null,
    unpaidBreakMinutes: null,
    checkOutAt: atSixty,
    requestedMinutes: 60,
  };
  assert.equal(overtimeRequestMatchesAttendance(legacy, approval), true);
  assert.equal(
    attendanceOutcome({ ...legacy, overtimeRequest: approval })
      .approvedOvertimeMinutes,
    60,
  );
});

test("approved extra credit is not reduced by the former actual-lateness offset", () => {
  const result = attendanceOutcome({
    ...facts,
    lateMinutes: 30,
    overtimeRequest: request,
  });
  assert.equal(result.approvedOvertimeMinutes, 75);
});

test("lateness keeps its fixed 30-minute deduction and shortage uses the captured regular target", () => {
  assert.equal(
    countedOvertimeMinutes({
      approvedOvertimeMinutes: 75,
      lateMinutes: 6,
      completedWorkedMinutes: 480,
      requiredWorkMinutes: 510,
    }),
    15,
  );
  assert.equal(
    countedOvertimeMinutes({
      approvedOvertimeMinutes: 75,
      lateMinutes: 5,
      completedWorkedMinutes: 450,
      requiredWorkMinutes: 450,
    }),
    75,
  );
  assert.equal(
    countedOvertimeMinutes({
      approvedOvertimeMinutes: 0,
      lateMinutes: 6,
      completedWorkedMinutes: 420,
      requiredWorkMinutes: 450,
    }),
    -60,
  );
  assert.equal(
    countedOvertimeMinutes({
      approvedOvertimeMinutes: 0,
      completedWorkedMinutes: 450,
      requiredWorkMinutes: 450,
    }),
    0,
  );
  assert.equal(
    countedOvertimeMinutes({ approvedOvertimeMinutes: 0, lateMinutes: 6 }),
    -30,
  );
});

test("legacy shortage retains 510 minutes and open days have no shortage deduction", () => {
  for (const requiredWorkMinutes of [undefined, null])
    assert.equal(
      countedOvertimeMinutes({
        approvedOvertimeMinutes: 0,
        completedWorkedMinutes: 480,
        requiredWorkMinutes,
      }),
      -30,
    );
  assert.equal(
    countedOvertimeMinutes({
      approvedOvertimeMinutes: 0,
      completedWorkedMinutes: null,
      requiredWorkMinutes: 450,
    }),
    0,
  );
});

test("excused lateness changes display status while retaining its payroll deduction", () => {
  const result = attendanceOutcome({
    ...facts,
    status: "LATE",
    lateMinutes: 6,
    lateApproval: { status: "APPROVED", checkInAt, lateMinutes: 6 },
  });
  assert.equal(result.status, "PRESENT");
  assert.equal(result.effectiveLateMinutes, 0);
  assert.equal(result.payableOvertimeMinutes, -30);
});

test("net-work half-day classification respects the captured threshold", () => {
  const end = new Date(checkInAt.getTime() + 270 * 60_000);
  const before = new Date(end.getTime() - 60_000);
  assert.equal(
    calculateCheckOut(checkInAt, before, 240, 0, scheduledEndAt, policy).status,
    "HALF_DAY",
  );
  assert.equal(
    calculateCheckOut(checkInAt, end, 240, 0, scheduledEndAt, policy).status,
    "PRESENT",
  );
});

test("open attendance distinguishes progress from missing checkout without shortage deduction", () => {
  const open = { ...facts, checkOutAt: null, workedMinutes: 0 };
  const inProgress = attendanceOutcome(open, new Date("2026-11-12T18:00:00Z"));
  const missing = attendanceOutcome(open, new Date("2026-11-13T06:00:00Z"));
  assert.equal(inProgress.attendanceState, "IN_PROGRESS");
  assert.equal(missing.attendanceState, "MISSING_CHECKOUT");
  assert.equal(missing.payableOvertimeMinutes, 0);
  assert.equal(missing.workShortageMinutes, null);
  assert.equal(attendanceOutcome(facts).attendanceState, "COMPLETE");
  assert.equal(
    attendanceOutcome({ ...open, checkInAt: null, status: "ABSENT" })
      .attendanceState,
    "NOT_CHECKED_IN",
  );
  assert.equal(
    attendanceOutcome({ ...open, checkInAt: null, status: "WEEKEND" })
      .attendanceState,
    "NON_WORKING",
  );
});

test("corrected punches, schedule boundaries, or work-policy snapshots invalidate approval", () => {
  for (const changed of [
    { checkInAt: new Date(checkInAt.getTime() + 1) },
    { checkOutAt: checkout(76) },
    { scheduledEndAt: new Date(scheduledEndAt.getTime() + 1) },
    { requiredWorkMinutes: 509 },
    { unpaidBreakMinutes: 31 },
    { ruleVersion: 1 },
    { checkOutAt: null },
  ]) {
    const corrected = { ...facts, ...changed };
    assert.equal(overtimeRequestMatchesAttendance(corrected, request), false);
    const result = attendanceOutcome({
      ...corrected,
      overtimeRequest: request,
    });
    assert.equal(result.overtimeRequestStatus, "APPROVED");
    assert.equal(result.approvedOvertimeMinutes, 0);
  }
  assert.equal(
    attendanceOutcome({ ...facts, overtimeRequest: request })
      .approvedOvertimeMinutes,
    75,
  );
});

test("a new-rule record with an unknown work policy cannot claim approval credit", () => {
  for (const missing of [
    { requiredWorkMinutes: null },
    { unpaidBreakMinutes: null },
  ]) {
    assert.equal(
      attendanceOutcome({ ...facts, ...missing, overtimeRequest: request })
        .approvedOvertimeMinutes,
      0,
    );
  }
});

test("overnight work uses the saved duty end and requires completion of regular work", () => {
  const window = getShiftWindow(
    new Date("2026-11-12T22:00:00Z"),
    {
      startTime: "22:00",
      endTime: "06:00",
      timezone: "Asia/Dhaka",
      graceMinutes: 15,
      halfDayThreshold: 240,
    },
    "2026-11-12",
  );
  assert.equal(window.endsAt.toISOString(), "2026-11-13T00:00:00.000Z");
  assert.equal(
    calculateEligibleOvertime(
      new Date("2026-11-12T16:00:00Z"),
      new Date("2026-11-13T01:15:00Z"),
      window.endsAt,
      { requiredWorkMinutes: 450, unpaidBreakMinutes: 30 },
    ),
    75,
  );
  assert.equal(
    calculateEligibleOvertime(
      checkout(90),
      checkout(120),
      scheduledEndAt,
      policy,
    ),
    0,
  );
  assert.equal(
    calculateEligibleOvertime(checkInAt, checkout(-5), scheduledEndAt, policy),
    0,
  );
  assert.equal(
    calculateEligibleOvertime(checkInAt, checkout(75), null, policy),
    null,
  );
  assert.equal(
    calculateEligibleOvertime(
      checkInAt,
      new Date("invalid"),
      scheduledEndAt,
      policy,
    ),
    null,
  );
});

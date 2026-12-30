import assert from "node:assert/strict";
import { test } from "node:test";
import { DomainError } from "../src/lib/errors";
import {
  calculateCorrection,
  correctedOvertimeFacts,
} from "../src/modules/management/corrections";

const originalStart = new Date("2026-11-12T08:30:00Z");
const originalEnd = new Date("2026-11-12T17:30:00Z");
const now = new Date("2026-11-13T12:00:00Z");
const previous = {
  attendanceDate: new Date("2026-11-12T00:00:00Z"),
  checkInAt: originalStart,
  checkOutAt: new Date("2026-11-12T18:45:00Z"),
  lateMinutes: 0,
  scheduledStartAt: originalStart,
  scheduledEndAt: originalEnd,
  ruleVersion: 2,
  requiredWorkMinutes: 510,
  unpaidBreakMinutes: 30,
  halfDayThresholdMinutes: 240,
  shiftTimezone: "UTC",
  // The live shift has since changed. Corrections must use the captured policy.
  shift: {
    startTime: "22:00",
    endTime: "06:00",
    timezone: "Asia/Dhaka",
    graceMinutes: 15,
    halfDayThreshold: 450,
    unpaidBreakMinutes: 60,
  },
};

test("corrections use the captured overtime threshold and credit rules", () => {
  const checkInAt = new Date("2026-11-12T08:45:00Z");
  const record = {
    ...previous,
    checkInAt,
    checkOutAt: new Date("2026-11-12T18:30:00Z"),
    status: "LATE",
    lateMinutes: 15,
    overtimeMinutes: 45,
    lateApproval: {
      status: "APPROVED" as const,
      checkInAt,
      scheduledStartAt: originalStart,
      lateMinutes: 15,
    },
  };
  assert.equal(correctedOvertimeFacts(record), null);
  const legacy = {
    ...record,
    ruleVersion: 1,
    requiredWorkMinutes: null,
    unpaidBreakMinutes: null,
  };
  const facts = correctedOvertimeFacts(legacy);
  assert.equal(facts?.requestedMinutes, 60);
  assert.equal(facts?.creditedStartAt, null);
  assert.equal(
    correctedOvertimeFacts({
      ...legacy,
      checkOutAt: new Date("2026-11-12T18:29:00Z"),
    }),
    null,
  );
  assert.throws(() => correctedOvertimeFacts({ ...record, checkOutAt: null }), {
    code: "OVERTIME_REQUEST_SYNC_REQUIRED",
  });
});

test("correction keeps saved schedule, unpaid break, threshold, and timezone after shift edits", () => {
  const result = calculateCorrection(
    previous,
    {
      checkOutAt: "2026-11-12T13:00:00Z",
      reason: "Corrected an inaccurate checkout time.",
    },
    now,
  );
  assert.equal(result.status, "PRESENT");
  assert.equal(result.workedMinutes, 240);
  assert.equal(result.requiredWorkMinutes, 510);
  assert.equal(result.unpaidBreakMinutes, 30);
  assert.equal(result.halfDayThresholdMinutes, 240);
  assert.equal(result.shiftTimezone, "UTC");
  assert.equal(result.scheduledStartAt?.getTime(), originalStart.getTime());
  assert.equal(result.scheduledEndAt?.getTime(), originalEnd.getTime());
});

test("completed legacy corrections preserve unknown schedule and policy snapshots", () => {
  const result = calculateCorrection(
    {
      ...previous,
      ruleVersion: 1,
      scheduledStartAt: null,
      scheduledEndAt: null,
      requiredWorkMinutes: null,
      unpaidBreakMinutes: null,
      halfDayThresholdMinutes: null,
      shiftTimezone: null,
    },
    {
      checkOutAt: "2026-11-12T13:00:00Z",
      reason: "Corrected a historical checkout without inventing a schedule.",
    },
    now,
  );
  assert.equal(result.ruleVersion, 1);
  assert.equal(result.scheduledStartAt, null);
  assert.equal(result.scheduledEndAt, null);
  assert.equal(result.requiredWorkMinutes, null);
  assert.equal(result.unpaidBreakMinutes, null);
  assert.equal(result.halfDayThresholdMinutes, null);
  assert.equal(result.shiftTimezone, null);
  assert.equal(result.workedMinutes, 270);
  assert.equal(result.overtimeMinutes, null);
});

test("checking out a legacy open row captures the current schedule and arrival facts", () => {
  const result = calculateCorrection(
    {
      attendanceDate: new Date("2026-11-12T00:00:00Z"),
      checkInAt: new Date("2026-11-12T09:10:00Z"),
      checkOutAt: null,
      lateMinutes: 0,
      // These legacy values are deliberately stale; the live shift is the
      // authoritative policy for an open row being completed now.
      scheduledStartAt: new Date("2026-11-12T08:00:00Z"),
      scheduledEndAt: new Date("2026-11-12T17:00:00Z"),
      ruleVersion: 1,
      requiredWorkMinutes: null,
      unpaidBreakMinutes: null,
      halfDayThresholdMinutes: null,
      shiftTimezone: null,
      shift: {
        startTime: "09:00",
        endTime: "18:00",
        timezone: "UTC",
        graceMinutes: 5,
        halfDayThreshold: 300,
        unpaidBreakMinutes: 30,
      },
    },
    {
      checkOutAt: "2026-11-12T19:01:00Z",
      reason: "Complete an open legacy attendance with current policy.",
    },
    new Date("2026-11-12T20:00:00Z"),
  );
  assert.equal(result.ruleVersion, 2);
  assert.equal(result.lateMinutes, 10);
  assert.equal(result.requiredWorkMinutes, 510);
  assert.equal(result.unpaidBreakMinutes, 30);
  assert.equal(result.halfDayThresholdMinutes, 300);
  assert.equal(result.overtimeMinutes, 51);
  assert.equal(
    result.scheduledStartAt?.toISOString(),
    "2026-11-12T09:00:00.000Z",
  );
  assert.equal(
    result.scheduledEndAt?.toISOString(),
    "2026-11-12T18:00:00.000Z",
  );
  assert.equal(result.shiftTimezone, "UTC");
});

test("a correction rejects missing or contradictory new work-policy snapshots", () => {
  for (const invalid of [
    { requiredWorkMinutes: null },
    { unpaidBreakMinutes: null },
    { halfDayThresholdMinutes: null },
    { shiftTimezone: null },
    { scheduledStartAt: null },
    { requiredWorkMinutes: 509 },
  ]) {
    assert.throws(
      () =>
        calculateCorrection(
          { ...previous, ...invalid },
          {
            checkOutAt: "2026-11-12T13:00:00Z",
            reason: "Corrected a checkout time.",
          },
          now,
        ),
      (error: unknown) =>
        error instanceof DomainError && error.code === "NO_ACTIVE_SHIFT",
    );
  }
});

test("manual correction rejects more than 48 hours of work", () => {
  assert.throws(
    () =>
      calculateCorrection(
        previous,
        {
          checkOutAt: "2026-11-14T08:31:00Z",
          reason: "Test excessive duration.",
        },
        new Date("2026-11-15T00:00:00Z"),
      ),
    (error: unknown) =>
      error instanceof DomainError && error.code === "INVALID_ATTENDANCE_TIME",
  );
});

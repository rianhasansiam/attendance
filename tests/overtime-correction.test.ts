import assert from "node:assert/strict";
import { test } from "node:test";
import { DomainError } from "../src/lib/errors";
import { calculateCorrection } from "../src/modules/management/corrections";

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

import type { AttendanceStatus } from "@prisma/client";
import type { z } from "zod";
import { DomainError } from "@/lib/errors";
import {
  attendanceOutcome,
  overtimeRequestMatchesAttendance,
  type AttendanceOutcomeInput,
} from "@/modules/attendance/outcome";
import {
  resolveWorkingTimePolicy,
  type WorkingTimePolicy,
} from "@/modules/attendance/overtime-policy";
import {
  calculateCheckIn,
  calculateCheckOut,
  getShiftWindow,
  type ShiftDefinition,
} from "@/modules/shifts/calculations";
import type { correctionSchema } from "./validation";

/** Only synchronize an existing request if the corrected shift still qualifies. */
export function correctedOvertimeFacts(record: AttendanceOutcomeInput) {
  const { checkInAt, checkOutAt, scheduledEndAt } = record;
  const outcome = attendanceOutcome({ ...record, overtimeRequest: null });
  const requestedMinutes = outcome.extraWorkedMinutes;
  if (!checkInAt || !checkOutAt || !scheduledEndAt || requestedMinutes == null)
    throw new DomainError(
      "OVERTIME_REQUEST_SYNC_REQUIRED",
      "Attendance with an overtime request must retain complete overtime facts.",
      409,
    );

  const facts = {
    checkInAt,
    checkOutAt,
    scheduledEndAt,
    requestedMinutes,
    ruleVersion: outcome.ruleVersion,
    requiredWorkMinutes: outcome.requiredWorkMinutes,
    unpaidBreakMinutes: outcome.unpaidBreakMinutes,
    creditedStartAt:
      outcome.ruleVersion === 2 && outcome.isExcusedLate
        ? outcome.creditedStartAt
        : null,
  };
  // Keep an ineligible request as history. The same check prevents approval
  // and payroll credit when its original punches no longer match.
  return overtimeRequestMatchesAttendance(record, facts) ? facts : null;
}

export function calculateCorrection(
  previous: {
    checkInAt: Date | null;
    checkOutAt: Date | null;
    lateMinutes?: number;
    attendanceDate: Date;
    scheduledStartAt?: Date | null;
    scheduledEndAt?: Date | null;
    ruleVersion?: number;
    requiredWorkMinutes?: number | null;
    unpaidBreakMinutes?: number | null;
    halfDayThresholdMinutes?: number | null;
    shiftTimezone?: string | null;
    shift: ShiftDefinition;
  },
  input: z.infer<typeof correctionSchema>,
  now = new Date(),
) {
  const checkInAt =
    input.checkInAt === undefined
      ? previous.checkInAt
      : input.checkInAt === null
        ? null
        : new Date(input.checkInAt);
  const checkOutAt =
    input.checkOutAt === undefined
      ? previous.checkOutAt
      : input.checkOutAt === null
        ? null
        : new Date(input.checkOutAt);
  if (checkOutAt && (!checkInAt || checkOutAt < checkInAt))
    throw new DomainError(
      "INVALID_ATTENDANCE_TIME",
      "Check-out must be after check-in.",
    );
  if (
    checkInAt &&
    checkOutAt &&
    checkOutAt.valueOf() - checkInAt.valueOf() > 48 * 3600000
  )
    throw new DomainError(
      "INVALID_ATTENDANCE_TIME",
      "Working duration cannot exceed 48 hours.",
    );
  if ((checkInAt && checkInAt > now) || (checkOutAt && checkOutAt > now))
    throw new DomainError(
      "FUTURE_ATTENDANCE",
      "Attendance times cannot be in the future.",
    );
  const unchangedArrival =
    checkInAt && previous.checkInAt?.getTime() === checkInAt.getTime();
  const legacyOpen = !previous.checkOutAt && (previous.ruleVersion ?? 1) === 1;
  const fallbackWindow =
    legacyOpen || !previous.scheduledStartAt || !previous.scheduledEndAt
      ? getShiftWindow(
          checkInAt ?? now,
          {
            ...previous.shift,
            timezone: previous.shift.timezone,
          },
          previous.attendanceDate.toISOString().slice(0, 10),
        )
      : null;
  const window = {
    startsAt: legacyOpen
      ? fallbackWindow!.startsAt
      : (previous.scheduledStartAt ?? fallbackWindow!.startsAt),
    endsAt: legacyOpen
      ? fallbackWindow!.endsAt
      : (previous.scheduledEndAt ?? fallbackWindow!.endsAt),
  };
  if (
    checkInAt &&
    !unchangedArrival &&
    (checkInAt.valueOf() < window.startsAt.valueOf() - 12 * 3600000 ||
      checkInAt.valueOf() > window.endsAt.valueOf())
  )
    throw new DomainError(
      "ATTENDANCE_DATE_MISMATCH",
      "The check-in time must belong to this attendance date's shift.",
    );
  // A checkout/status correction must not reinterpret an unchanged arrival
  // using grace or shift settings that were edited after attendance was recorded.
  const arrival = checkInAt
    ? unchangedArrival && previous.lateMinutes !== undefined && !legacyOpen
      ? {
          lateMinutes: previous.lateMinutes,
          status:
            previous.lateMinutes > 0 ? ("LATE" as const) : ("PRESENT" as const),
        }
      : calculateCheckIn(
          checkInAt,
          legacyOpen
            ? window.startsAt
            : (previous.scheduledStartAt ?? window.startsAt),
          previous.shift.graceMinutes,
        )
    : { lateMinutes: 0, status: "ABSENT" as const };
  // A completed legacy row has no historical schedule evidence. Editing its
  // punches/status must not silently turn today's Shift into a known snapshot.
  const legacyCompleted = previous.checkInAt && previous.checkOutAt;
  const scheduledEndAt = legacyOpen
    ? window.endsAt
    : (previous.scheduledEndAt ?? (legacyCompleted ? null : window.endsAt));
  const scheduledStartAt = legacyOpen
    ? window.startsAt
    : (previous.scheduledStartAt ?? (legacyCompleted ? null : window.startsAt));
  let workingTime: WorkingTimePolicy | undefined;
  if (previous.ruleVersion === 2 || (legacyOpen && checkInAt)) {
    try {
      const legacyPolicy = legacyOpen && Boolean(checkInAt);
      if (
        !legacyPolicy &&
        (!previous.scheduledStartAt ||
          !previous.scheduledEndAt ||
          previous.requiredWorkMinutes == null ||
          previous.unpaidBreakMinutes == null ||
          previous.halfDayThresholdMinutes == null ||
          !previous.shiftTimezone)
      )
        throw new Error("Captured working-time policy is missing.");
      workingTime = resolveWorkingTimePolicy(
        scheduledStartAt!,
        scheduledEndAt!,
        legacyPolicy
          ? (previous.shift.unpaidBreakMinutes ?? 0)
          : previous.unpaidBreakMinutes!,
      );
      if (
        !legacyPolicy &&
        workingTime.requiredWorkMinutes !== previous.requiredWorkMinutes
      )
        throw new Error(
          "Captured working-time policy does not match the schedule.",
        );
    } catch {
      throw new DomainError(
        "NO_ACTIVE_SHIFT",
        "A valid duty schedule is required before correcting attendance.",
        409,
      );
    }
  }
  const halfDayThresholdMinutes = workingTime
    ? Math.min(
        previous.halfDayThresholdMinutes ?? previous.shift.halfDayThreshold,
        workingTime.requiredWorkMinutes,
      )
    : (previous.halfDayThresholdMinutes ?? previous.shift.halfDayThreshold);
  const departure =
    checkInAt && checkOutAt
      ? calculateCheckOut(
          checkInAt,
          checkOutAt,
          halfDayThresholdMinutes,
          arrival.lateMinutes,
          scheduledEndAt,
          workingTime,
        )
      : null;
  const status: AttendanceStatus =
    input.status ?? departure?.status ?? arrival.status;
  if (
    ["ABSENT", "LEAVE", "HOLIDAY", "WEEKEND"].includes(status) &&
    (checkInAt || checkOutAt)
  )
    throw new DomainError(
      "STATUS_TIME_CONFLICT",
      "A non-working status requires empty attendance times.",
    );
  if (["PRESENT", "LATE", "HALF_DAY"].includes(status) && !checkInAt)
    throw new DomainError(
      "STATUS_TIME_CONFLICT",
      "This status requires a check-in time.",
    );
  return {
    checkInAt,
    checkOutAt,
    status,
    lateMinutes: arrival.lateMinutes,
    workedMinutes: departure?.workedMinutes ?? 0,
    scheduledStartAt,
    scheduledEndAt,
    ruleVersion: legacyOpen && checkInAt ? 2 : (previous.ruleVersion ?? 1),
    requiredWorkMinutes: workingTime?.requiredWorkMinutes ?? null,
    unpaidBreakMinutes: workingTime?.unpaidBreakMinutes ?? null,
    halfDayThresholdMinutes: workingTime
      ? halfDayThresholdMinutes
      : (previous.halfDayThresholdMinutes ?? null),
    shiftTimezone: workingTime
      ? legacyOpen
        ? previous.shift.timezone
        : (previous.shiftTimezone ?? previous.shift.timezone)
      : (previous.shiftTimezone ?? null),
    overtimeMinutes: departure ? departure.overtimeMinutes : 0,
  };
}

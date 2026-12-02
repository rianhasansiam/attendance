import { formatInTimeZone, fromZonedTime } from "date-fns-tz";
import {
  calculateEligibleOvertime,
  calculateWorkedMinutes,
  calculateRecordedLateMinutes,
  type WorkingTimePolicy,
} from "@/modules/attendance/overtime-policy";

export interface ShiftDefinition {
  startTime: string;
  endTime: string;
  timezone: string;
  graceMinutes: number;
  halfDayThreshold: number;
  unpaidBreakMinutes?: number;
  officeId?: string | null;
}

export function shiftDate(date: Date, timezone: string): string {
  return formatInTimeZone(date, timezone, "yyyy-MM-dd");
}

export function addCalendarDays(date: string, days: number): string {
  const value = new Date(`${date}T12:00:00.000Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

export function getShiftWindow(
  now: Date,
  shift: ShiftDefinition,
  attendanceDate?: string,
) {
  let day = attendanceDate ?? shiftDate(now, shift.timezone);
  const overnight = shift.endTime <= shift.startTime;
  // The after-midnight portion belongs to the previous shift's calendar date.
  if (
    !attendanceDate &&
    overnight &&
    formatInTimeZone(now, shift.timezone, "HH:mm") < shift.endTime
  ) {
    day = addCalendarDays(day, -1);
  }
  const endDay = overnight ? addCalendarDays(day, 1) : day;
  return {
    attendanceDate: new Date(`${day}T00:00:00.000Z`),
    startsAt: fromZonedTime(`${day}T${shift.startTime}:00`, shift.timezone),
    endsAt: fromZonedTime(`${endDay}T${shift.endTime}:00`, shift.timezone),
  };
}

export function calculateCheckIn(
  now: Date,
  startsAt: Date,
  graceMinutes: number,
) {
  // The stored shift field is retained for compatibility; the policy is now five
  // minutes for every office, including shifts saved under the previous rules.
  void graceMinutes;
  const lateMinutes = calculateRecordedLateMinutes(now, startsAt);
  return {
    status: lateMinutes > 0 ? ("LATE" as const) : ("PRESENT" as const),
    lateMinutes,
  };
}

export function calculateCheckOut(
  checkInAt: Date,
  checkOutAt: Date,
  halfDayThreshold: number,
  lateMinutes: number,
  scheduledEndAt: Date | null,
  policy?: WorkingTimePolicy,
) {
  const workedMinutes = calculateWorkedMinutes(checkInAt, checkOutAt, policy);
  return {
    workedMinutes,
    overtimeMinutes: calculateOvertime(
      checkInAt,
      checkOutAt,
      lateMinutes,
      scheduledEndAt,
      policy,
    ).overtimeMinutes,
    status:
      workedMinutes < halfDayThreshold
        ? ("HALF_DAY" as const)
        : lateMinutes > 0
          ? ("LATE" as const)
          : ("PRESENT" as const),
  };
}

/** Approval never changes the actual lateness used to offset overtime. */
export function calculateOvertime(
  checkInAt: Date,
  checkOutAt: Date,
  actualLateMinutes: number,
  scheduledEndAt: Date | null,
  policy?: WorkingTimePolicy,
) {
  // Preserve unknown overtime when no historical schedule was captured.
  if (!scheduledEndAt)
    return { rawOvertimeMinutes: null, overtimeMinutes: null };
  if (policy) {
    const extra = calculateEligibleOvertime(
      checkInAt,
      checkOutAt,
      scheduledEndAt,
      policy,
    );
    return { rawOvertimeMinutes: extra, overtimeMinutes: extra };
  }
  // Keep the signed difference so early departure is a shortfall. Flooring
  // retains the existing completed-minute rule on either side of shift end.
  const endBalanceMinutes = Math.floor(
    (checkOutAt.getTime() - scheduledEndAt.getTime()) / 60_000,
  );
  const workedMinutes = Math.max(
    0,
    Math.floor((checkOutAt.getTime() - checkInAt.getTime()) / 60_000),
  );
  return {
    rawOvertimeMinutes: calculateEligibleOvertime(
      checkInAt,
      checkOutAt,
      scheduledEndAt,
      policy,
    ),
    // Lateness already includes any arrival delay after shift end. Subtract it
    // from the end balance once, while never crediting more time than worked.
    overtimeMinutes: Math.min(
      workedMinutes,
      endBalanceMinutes - actualLateMinutes,
    ),
  };
}

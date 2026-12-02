export const MINIMUM_ELIGIBLE_OVERTIME_MINUTES = 60;
export const ARRIVAL_GRACE_MINUTES = 5;
const LATE_OVERTIME_DEDUCTION_THRESHOLD_MINUTES = 5;
const LATE_OVERTIME_DEDUCTION_MINUTES = 30;
const REQUIRED_WORKDAY_MINUTES = 510;

/** Use captured clocks when available; retain known minutes for legacy rows. */
export function calculateRecordedLateMinutes(
  checkInAt: Date | null,
  scheduledStartAt: Date | null | undefined,
  fallback = 0,
) {
  if (checkInAt && scheduledStartAt) {
    const delay = (checkInAt.getTime() - scheduledStartAt.getTime()) / 60_000;
    return delay > ARRIVAL_GRACE_MINUTES ? Math.ceil(delay) : 0;
  }
  return fallback > ARRIVAL_GRACE_MINUTES ? fallback : 0;
}

export type WorkingTimePolicy = {
  requiredWorkMinutes: number;
  unpaidBreakMinutes: number;
};

export function resolveWorkingTimePolicy(
  startsAt: Date,
  endsAt: Date,
  unpaidBreakMinutes: number,
): WorkingTimePolicy {
  const scheduledMinutes = Math.floor(
    (endsAt.getTime() - startsAt.getTime()) / 60_000,
  );
  if (
    !Number.isSafeInteger(scheduledMinutes) ||
    scheduledMinutes <= 0 ||
    !Number.isSafeInteger(unpaidBreakMinutes) ||
    unpaidBreakMinutes < 0 ||
    unpaidBreakMinutes >= scheduledMinutes
  )
    throw new Error(
      "The unpaid break must be shorter than the scheduled shift.",
    );
  return {
    requiredWorkMinutes: scheduledMinutes - unpaidBreakMinutes,
    unpaidBreakMinutes,
  };
}

export function calculateWorkedMinutes(
  checkInAt: Date,
  checkOutAt: Date,
  policy?: WorkingTimePolicy,
) {
  const elapsed = Math.floor(
    (checkOutAt.getTime() - checkInAt.getTime()) / 60_000,
  );
  return Math.max(0, elapsed - (policy?.unpaidBreakMinutes ?? 0));
}

/** Completed work after the captured shift end, before the eligibility minimum. */
export function calculateEligibleOvertime(
  checkInAt: Date,
  checkOutAt: Date,
  scheduledEndAt: Date | null | undefined,
  policy?: WorkingTimePolicy,
  creditedStartAt?: Date | null,
): number | null {
  if (!scheduledEndAt) return null;
  const startsAt = checkInAt.getTime();
  const endsAt = checkOutAt.getTime();
  const dutyEndAt = scheduledEndAt.getTime();
  if (
    ![startsAt, endsAt, dutyEndAt].every(Number.isFinite) ||
    endsAt < startsAt
  )
    return null;
  const afterEnd = Math.max(
    0,
    Math.floor((endsAt - Math.max(startsAt, dutyEndAt)) / 60_000),
  );
  if (!policy) return afterEnd;
  if (
    !Number.isSafeInteger(policy.requiredWorkMinutes) ||
    policy.requiredWorkMinutes <= 0 ||
    !Number.isSafeInteger(policy.unpaidBreakMinutes) ||
    policy.unpaidBreakMinutes < 0
  )
    return null;
  // Extra work is counted only after duty end and after regular net work.
  return Math.min(
    afterEnd,
    Math.max(
      0,
      calculateWorkedMinutes(creditedStartAt ?? checkInAt, checkOutAt, policy) -
        policy.requiredWorkMinutes,
    ),
  );
}

/** Pass effective lateness and credited work from the shared attendance outcome. */
export function countedOvertimeMinutes({
  approvedOvertimeMinutes,
  lateMinutes = 0,
  completedWorkedMinutes,
  requiredWorkMinutes,
}: {
  approvedOvertimeMinutes: number;
  lateMinutes?: number;
  completedWorkedMinutes?: number | null;
  requiredWorkMinutes?: number | null;
}): number {
  const deduction =
    lateMinutes > LATE_OVERTIME_DEDUCTION_THRESHOLD_MINUTES
      ? Math.max(LATE_OVERTIME_DEDUCTION_MINUTES, lateMinutes)
      : 0;
  const workdayShortage =
    completedWorkedMinutes == null
      ? 0
      : Math.max(
          0,
          (requiredWorkMinutes ?? REQUIRED_WORKDAY_MINUTES) -
            completedWorkedMinutes,
        );
  return approvedOvertimeMinutes - deduction - workdayShortage;
}

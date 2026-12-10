import {
  calculateOvertime,
  getShiftWindow,
} from "@/modules/shifts/calculations";
import {
  calculateEligibleOvertime,
  calculateWorkedMinutes,
  calculateRecordedLateMinutes,
  countedOvertimeMinutes,
  MINIMUM_ELIGIBLE_OVERTIME_MINUTES,
  resolveWorkingTimePolicy,
} from "./overtime-policy";

type ApprovalStatus = "PENDING" | "APPROVED" | "REJECTED";
type AttendanceFacts = {
  checkInAt: Date | null;
  lateMinutes: number;
  scheduledStartAt?: Date | null;
};
type ApprovalFacts = {
  status: ApprovalStatus;
  checkInAt: Date;
  lateMinutes: number;
  scheduledStartAt?: Date | null;
};
type OvertimeAttendanceFacts = {
  checkInAt: Date | null;
  checkOutAt: Date | null;
  scheduledEndAt?: Date | null;
  ruleVersion?: number;
  requiredWorkMinutes?: number | null;
  unpaidBreakMinutes?: number | null;
  lateMinutes?: number;
  scheduledStartAt?: Date | null;
  lateApproval?: ApprovalFacts | null;
};
type OvertimeRequestFacts = {
  id?: string;
  status: ApprovalStatus;
  checkInAt: Date;
  checkOutAt: Date;
  scheduledEndAt: Date;
  requestedMinutes: number;
  updatedAt?: Date;
  ruleVersion?: number;
  requiredWorkMinutes?: number | null;
  unpaidBreakMinutes?: number | null;
  creditedStartAt?: Date | null;
};

/** A request only matches when its captured facts equal the current attendance. */
export function overtimeRequestMatchesAttendance(
  attendance: OvertimeAttendanceFacts,
  request: Pick<
    OvertimeRequestFacts,
    | "checkInAt"
    | "checkOutAt"
    | "scheduledEndAt"
    | "requestedMinutes"
    | "ruleVersion"
    | "requiredWorkMinutes"
    | "unpaidBreakMinutes"
    | "creditedStartAt"
  >,
): boolean {
  const version = request.ruleVersion ?? 1;
  const policy =
    version === 2 &&
    request.requiredWorkMinutes != null &&
    request.unpaidBreakMinutes != null
      ? {
          requiredWorkMinutes: request.requiredWorkMinutes,
          unpaidBreakMinutes: request.unpaidBreakMinutes,
        }
      : undefined;
  const creditedStartAt = request.creditedStartAt ?? attendance.checkInAt;
  if (
    !attendance.checkInAt ||
    !creditedStartAt ||
    creditedStartAt > attendance.checkInAt
  )
    return false;
  if (creditedStartAt < attendance.checkInAt) {
    const arrival = attendanceArrival({
      ...attendance,
      lateMinutes: attendance.lateMinutes ?? 0,
    });
    if (
      !arrival.isExcusedLate ||
      arrival.creditedStartAt?.getTime() !== creditedStartAt.getTime()
    )
      return false;
  }
  return Boolean(
    version === (attendance.ruleVersion ?? 1) &&
    (version === 1 ||
      (version === 2 &&
        policy &&
        attendance.requiredWorkMinutes === policy.requiredWorkMinutes &&
        attendance.unpaidBreakMinutes === policy.unpaidBreakMinutes)) &&
    attendance.checkInAt &&
    attendance.checkOutAt &&
    attendance.scheduledEndAt &&
    attendance.checkInAt.getTime() === request.checkInAt.getTime() &&
    attendance.checkOutAt.getTime() === request.checkOutAt.getTime() &&
    attendance.scheduledEndAt.getTime() === request.scheduledEndAt.getTime() &&
    (version === 1
      ? request.requestedMinutes >= MINIMUM_ELIGIBLE_OVERTIME_MINUTES
      : request.requestedMinutes > MINIMUM_ELIGIBLE_OVERTIME_MINUTES) &&
    request.requestedMinutes ===
      calculateEligibleOvertime(
        attendance.checkInAt,
        attendance.checkOutAt,
        attendance.scheduledEndAt,
        policy,
        creditedStartAt,
      ),
  );
}

/** An approval applies only to the attendance facts the reviewer approved. */
export function approvalMatchesAttendance(
  attendance: AttendanceFacts,
  approval: Pick<
    ApprovalFacts,
    "checkInAt" | "lateMinutes" | "scheduledStartAt"
  >,
) {
  return (
    attendance.checkInAt !== null &&
    attendance.checkInAt.getTime() === approval.checkInAt.getTime() &&
    calculateRecordedLateMinutes(
      attendance.checkInAt,
      attendance.scheduledStartAt,
      attendance.lateMinutes,
    ) === approval.lateMinutes &&
    (approval.scheduledStartAt === undefined ||
      attendance.scheduledStartAt === undefined ||
      (attendance.scheduledStartAt?.getTime() ?? null) ===
        (approval.scheduledStartAt?.getTime() ?? null))
  );
}

/** A late approval credits the scheduled arrival without rewriting its punch. */
export function attendanceArrival(
  record: AttendanceFacts & { lateApproval?: ApprovalFacts | null },
) {
  const actualLateMinutes = calculateRecordedLateMinutes(
    record.checkInAt,
    record.scheduledStartAt,
    record.lateMinutes,
  );
  const isExcusedLate = Boolean(
    actualLateMinutes > 0 &&
    record.lateApproval?.status === "APPROVED" &&
    approvalMatchesAttendance(record, record.lateApproval),
  );
  const creditedStartAt =
    isExcusedLate && record.checkInAt
      ? (record.scheduledStartAt ??
        record.lateApproval?.scheduledStartAt ??
        new Date(record.checkInAt.getTime() - actualLateMinutes * 60_000))
      : record.checkInAt;
  return {
    actualLateMinutes,
    effectiveLateMinutes: isExcusedLate ? 0 : actualLateMinutes,
    isExcusedLate,
    creditedStartAt,
  };
}

export type AttendanceOutcomeInput<Status extends string = string> = {
  attendanceDate?: Date;
  status: Status;
  lateMinutes: number;
  checkInAt: Date | null;
  checkOutAt: Date | null;
  overtimeMinutes: number | null;
  scheduledEndAt?: Date | null;
  scheduledStartAt?: Date | null;
  ruleVersion?: number;
  requiredWorkMinutes?: number | null;
  unpaidBreakMinutes?: number | null;
  halfDayThresholdMinutes?: number | null;
  shiftTimezone?: string | null;
  workedMinutes?: number;
  shift?: {
    timezone: string;
    startTime?: string;
    endTime?: string;
    graceMinutes?: number;
    halfDayThreshold?: number;
    unpaidBreakMinutes?: number;
  };
  lateApproval?: ApprovalFacts | null;
  overtimeRequest?: OvertimeRequestFacts | null;
};

/** Shared server projection for attendance history, dashboards and exports. */
export function attendanceOutcome<Status extends string>(
  record: AttendanceOutcomeInput<Status>,
  now = new Date(),
) {
  const capturedPolicy =
    record.ruleVersion === 2 &&
    record.requiredWorkMinutes != null &&
    record.unpaidBreakMinutes != null
      ? {
          requiredWorkMinutes: record.requiredWorkMinutes,
          unpaidBreakMinutes: record.unpaidBreakMinutes,
        }
      : undefined;
  const legacyOpen =
    (record.ruleVersion ?? 1) === 1 &&
    Boolean(record.checkInAt && !record.checkOutAt) &&
    Boolean(
      record.attendanceDate &&
      record.shift?.startTime &&
      record.shift.endTime &&
      record.shift.unpaidBreakMinutes != null &&
      record.shift.halfDayThreshold != null,
    );
  const liveLegacyPolicy = legacyOpen
    ? (() => {
        try {
          const window = getShiftWindow(
            now,
            {
              startTime: record.shift!.startTime!,
              endTime: record.shift!.endTime!,
              timezone: record.shift!.timezone,
              graceMinutes: record.shift!.graceMinutes ?? 5,
              halfDayThreshold: record.shift!.halfDayThreshold!,
              unpaidBreakMinutes: record.shift!.unpaidBreakMinutes!,
            },
            record.attendanceDate!.toISOString().slice(0, 10),
          );
          const policy = resolveWorkingTimePolicy(
            window.startsAt,
            window.endsAt,
            record.shift!.unpaidBreakMinutes!,
          );
          return {
            scheduledStartAt: window.startsAt,
            scheduledEndAt: window.endsAt,
            policy,
            halfDayThresholdMinutes: Math.min(
              record.shift!.halfDayThreshold!,
              policy.requiredWorkMinutes,
            ),
          };
        } catch {
          return null;
        }
      })()
    : null;
  const policy = capturedPolicy ?? liveLegacyPolicy?.policy;
  const scheduledStartAt =
    liveLegacyPolicy?.scheduledStartAt ?? record.scheduledStartAt ?? null;
  const scheduledEndAt =
    liveLegacyPolicy?.scheduledEndAt ?? record.scheduledEndAt ?? null;
  const approval = record.lateApproval;
  const arrival = attendanceArrival({
    ...record,
    scheduledStartAt,
  });
  const { isExcusedLate } = arrival;
  const overtime =
    record.checkInAt && record.checkOutAt && scheduledEndAt
      ? calculateOvertime(
          record.checkInAt,
          record.checkOutAt,
          arrival.actualLateMinutes,
          scheduledEndAt,
          policy,
        )
      : {
          overtimeMinutes: record.overtimeMinutes,
          rawOvertimeMinutes: record.checkOutAt ? null : 0,
        };
  const request = record.overtimeRequest;
  const overtimeApprovalMatchesAttendance = Boolean(
    request && overtimeRequestMatchesAttendance(record, request),
  );
  const approvedOvertimeMinutes =
    request?.status === "APPROVED" && overtimeApprovalMatchesAttendance
      ? request.requestedMinutes
      : 0;
  const worked =
    record.workedMinutes ??
    (record.checkInAt && record.checkOutAt
      ? calculateWorkedMinutes(record.checkInAt, record.checkOutAt, policy)
      : 0);
  const complete = Boolean(record.checkInAt && record.checkOutAt);
  const creditedWorkMinutes =
    complete && isExcusedLate && arrival.creditedStartAt
      ? calculateWorkedMinutes(
          arrival.creditedStartAt,
          record.checkOutAt!,
          policy,
        )
      : worked;
  const creditedArrivalMinutes = isExcusedLate
    ? complete
      ? Math.max(0, creditedWorkMinutes - worked)
      : arrival.actualLateMinutes
    : 0;
  const extraWorkedMinutes = complete
    ? calculateEligibleOvertime(
        record.checkInAt!,
        record.checkOutAt!,
        scheduledEndAt,
        policy,
        arrival.creditedStartAt,
      )
    : overtime.rawOvertimeMinutes;
  const halfDayThresholdMinutes =
    liveLegacyPolicy?.halfDayThresholdMinutes ?? record.halfDayThresholdMinutes;
  const effectiveStatus = isExcusedLate
    ? complete && halfDayThresholdMinutes != null
      ? creditedWorkMinutes < halfDayThresholdMinutes
        ? ("HALF_DAY" as const)
        : ("PRESENT" as const)
      : record.status === "LATE"
        ? ("PRESENT" as const)
        : record.status
    : ["PRESENT", "LATE"].includes(record.status)
      ? arrival.actualLateMinutes > 0
        ? ("LATE" as const)
        : ("PRESENT" as const)
      : record.status;
  const staleAfter = scheduledEndAt
    ? scheduledEndAt.getTime() + 12 * 60 * 60_000
    : (record.checkInAt?.getTime() ?? now.getTime()) + 24 * 60 * 60_000;
  return {
    scheduledStartAt,
    scheduledEndAt,
    ruleVersion: record.ruleVersion ?? 1,
    requiredWorkMinutes: policy?.requiredWorkMinutes ?? null,
    unpaidBreakMinutes: policy?.unpaidBreakMinutes ?? null,
    halfDayThresholdMinutes: halfDayThresholdMinutes ?? null,
    timezone:
      (legacyOpen ? record.shift?.timezone : record.shiftTimezone) ??
      record.shift?.timezone ??
      null,
    creditedStartAt: arrival.creditedStartAt,
    creditedWorkMinutes,
    creditedArrivalMinutes,
    regularWorkedMinutes: policy
      ? Math.min(creditedWorkMinutes, policy.requiredWorkMinutes)
      : null,
    extraWorkedMinutes,
    workShortageMinutes:
      complete && policy
        ? Math.max(0, policy.requiredWorkMinutes - creditedWorkMinutes)
        : null,
    attendanceState: complete
      ? ("COMPLETE" as const)
      : record.checkInAt
        ? now.getTime() > staleAfter
          ? ("MISSING_CHECKOUT" as const)
          : ("IN_PROGRESS" as const)
        : ["LEAVE", "HOLIDAY", "WEEKEND"].includes(record.status)
          ? ("NON_WORKING" as const)
          : ("NOT_CHECKED_IN" as const),
    payableOvertimeMinutes: countedOvertimeMinutes({
      approvedOvertimeMinutes,
      lateMinutes: arrival.effectiveLateMinutes,
      completedWorkedMinutes: complete ? creditedWorkMinutes : null,
      requiredWorkMinutes: policy?.requiredWorkMinutes,
    }),
    status: effectiveStatus,
    actualStatus: record.status,
    lateMinutes: arrival.actualLateMinutes,
    actualLateMinutes: arrival.actualLateMinutes,
    effectiveLateMinutes: arrival.effectiveLateMinutes,
    isExcusedLate,
    lateApprovalStatus: approval?.status ?? null,
    requestedOvertimeMinutes: request?.requestedMinutes ?? null,
    approvedOvertimeMinutes,
    overtimeRequestStatus: request?.status ?? null,
    overtimeApprovalMatchesAttendance,
    overtimeRequestId: request?.id ?? null,
    overtimeRequestUpdatedAt: request?.updatedAt ?? null,
    ...overtime,
  };
}

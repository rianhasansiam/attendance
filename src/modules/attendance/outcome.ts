import { calculateOvertime } from "@/modules/shifts/calculations";
import {
  calculateEligibleOvertime,
  calculateWorkedMinutes,
  countedOvertimeMinutes,
  MINIMUM_ELIGIBLE_OVERTIME_MINUTES,
} from "./overtime-policy";

type ApprovalStatus = "PENDING" | "APPROVED" | "REJECTED";
type AttendanceFacts = {
  checkInAt: Date | null;
  lateMinutes: number;
};
type ApprovalFacts = {
  status: ApprovalStatus;
  checkInAt: Date;
  lateMinutes: number;
};
type OvertimeAttendanceFacts = {
  checkInAt: Date | null;
  checkOutAt: Date | null;
  scheduledEndAt?: Date | null;
  ruleVersion?: number;
  requiredWorkMinutes?: number | null;
  unpaidBreakMinutes?: number | null;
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
};

/** Corrected attendance cannot use an approval for different captured facts. */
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
      ),
  );
}

/** An approval applies only to the attendance facts the reviewer approved. */
export function approvalMatchesAttendance(
  attendance: AttendanceFacts,
  approval: Pick<ApprovalFacts, "checkInAt" | "lateMinutes">,
) {
  return (
    attendance.checkInAt !== null &&
    attendance.checkInAt.getTime() === approval.checkInAt.getTime() &&
    attendance.lateMinutes === approval.lateMinutes
  );
}

export type AttendanceOutcomeInput<Status extends string = string> = {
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
  shift?: { timezone: string };
  lateApproval?: ApprovalFacts | null;
  overtimeRequest?: OvertimeRequestFacts | null;
};

/** Shared server projection for attendance history, dashboards and exports. */
export function attendanceOutcome<Status extends string>(
  record: AttendanceOutcomeInput<Status>,
  now = new Date(),
) {
  const policy =
    record.ruleVersion === 2 &&
    record.requiredWorkMinutes != null &&
    record.unpaidBreakMinutes != null
      ? {
          requiredWorkMinutes: record.requiredWorkMinutes,
          unpaidBreakMinutes: record.unpaidBreakMinutes,
        }
      : undefined;
  const approval = record.lateApproval;
  const isExcusedLate = Boolean(
    record.lateMinutes > 0 &&
    approval?.status === "APPROVED" &&
    approvalMatchesAttendance(record, approval),
  );
  const overtime =
    record.checkInAt && record.checkOutAt && record.scheduledEndAt
      ? calculateOvertime(
          record.checkInAt,
          record.checkOutAt,
          record.lateMinutes,
          record.scheduledEndAt,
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
  const staleAfter = record.scheduledEndAt
    ? record.scheduledEndAt.getTime() + 12 * 60 * 60_000
    : (record.checkInAt?.getTime() ?? now.getTime()) + 24 * 60 * 60_000;
  return {
    scheduledStartAt: record.scheduledStartAt ?? null,
    scheduledEndAt: record.scheduledEndAt ?? null,
    ruleVersion: record.ruleVersion ?? 1,
    requiredWorkMinutes: policy?.requiredWorkMinutes ?? null,
    unpaidBreakMinutes: policy?.unpaidBreakMinutes ?? null,
    timezone: record.shiftTimezone ?? record.shift?.timezone ?? null,
    regularWorkedMinutes: policy
      ? Math.min(worked, policy.requiredWorkMinutes)
      : null,
    extraWorkedMinutes: overtime.rawOvertimeMinutes,
    workShortageMinutes:
      complete && policy
        ? Math.max(0, policy.requiredWorkMinutes - worked)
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
      lateMinutes: record.lateMinutes,
      completedWorkedMinutes: complete ? worked : null,
      requiredWorkMinutes: policy?.requiredWorkMinutes,
    }),
    status:
      isExcusedLate && record.status === "LATE"
        ? ("PRESENT" as const)
        : record.status,
    actualStatus: record.status,
    actualLateMinutes: record.lateMinutes,
    effectiveLateMinutes: isExcusedLate ? 0 : record.lateMinutes,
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

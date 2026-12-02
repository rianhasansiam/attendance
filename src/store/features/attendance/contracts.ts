// JSON display contracts only. Never add verification evidence or credentials.
export type AttendanceRecord = {
  id?: string;
  attendanceDate: string;
  checkInAt: string | null;
  checkOutAt: string | null;
  scheduledStartAt?: string | null;
  scheduledEndAt?: string | null;
  timezone?: string | null;
  requiredWorkMinutes?: number | null;
  unpaidBreakMinutes?: number | null;
  regularWorkedMinutes?: number | null;
  extraWorkedMinutes?: number | null;
  workShortageMinutes?: number | null;
  creditedWorkMinutes?: number;
  creditedArrivalMinutes?: number;
  creditedStartAt?: string | null;
  ruleVersion?: number;
  payableOvertimeMinutes?: number;
  attendanceState?:
    | "NOT_CHECKED_IN"
    | "IN_PROGRESS"
    | "MISSING_CHECKOUT"
    | "COMPLETE"
    | "NON_WORKING";
  status: string;
  actualStatus?: string;
  actualLateMinutes?: number;
  effectiveLateMinutes?: number;
  isExcusedLate?: boolean;
  lateApprovalStatus?: "PENDING" | "APPROVED" | "REJECTED" | null;
  rawOvertimeMinutes?: number | null;
  approvedOvertimeMinutes: number;
  requestedOvertimeMinutes: number | null;
  overtimeRequestStatus: OvertimeRequestStatus | null;
  overtimeApprovalMatchesAttendance: boolean;
  overtimeRequestId?: string | null;
  overtimeRequestUpdatedAt?: string | null;
  lateMinutes: number;
  lateReason: string | null;
  workedMinutes: number;
  overtimeMinutes: number | null;
};

export type DeviceMetadata = {
  id: string;
  name: string;
  approved: boolean;
  revokedAt: string | null;
  deviceType: string;
  backedUp: boolean;
  createdAt: string;
};

export type CheckoutPreview = {
  attendanceId: string;
  employeeName: string;
  scheduledStartAt?: string;
  scheduledEndAt: string;
  serverTime: string;
  extraMinutes: number;
  eligible: boolean;
  timezone: string;
  requiredWorkMinutes?: number;
  unpaidBreakMinutes?: number;
  workedMinutes?: number;
  regularWorkedMinutes?: number;
  workShortageMinutes?: number;
  creditedWorkMinutes?: number;
  creditedArrivalMinutes?: number;
  creditedStartAt?: string | null;
};

export type OvertimeRequestStatus = "PENDING" | "APPROVED" | "REJECTED";
export type OvertimeRequest = {
  id: string;
  attendanceId: string;
  requestedMinutes: number;
  reason: string;
  ruleVersion?: number;
  requiredWorkMinutes?: number | null;
  unpaidBreakMinutes?: number | null;
  creditedStartAt?: string | null;
  checkInAt: string;
  scheduledEndAt: string;
  checkOutAt: string;
  status: OvertimeRequestStatus;
  createdAt: string;
  updatedAt: string;
  reviewedAt: string | null;
  rejectionReason: string | null;
  reviewedBy: { id: string; name: string | null; email: string } | null;
  matchesAttendance: boolean;
  attendance: {
    id: string;
    attendanceDate: string;
    checkInAt: string | null;
    checkOutAt: string | null;
    scheduledEndAt: string | null;
    scheduledStartAt?: string | null;
    workedMinutes?: number;
    requiredWorkMinutes?: number | null;
    unpaidBreakMinutes?: number | null;
    employee: {
      id: string;
      employeeCode: string;
      user: { name: string | null; email: string };
      department: { id: string; name: string } | null;
    } | null;
    shift: { timezone: string };
  };
};
export type OvertimeRequestQuery = {
  page: number;
  pageSize: number;
  status?: OvertimeRequestStatus;
  search?: string;
  from?: string;
  to?: string;
  departmentId?: string;
};
export type OvertimeRequestPage = {
  items: OvertimeRequest[];
  total: number;
  page: number;
  pageSize: number;
};

export type EmployeeDay = {
  shiftPolicyConfigured?: boolean;
  employee: {
    id: string;
    employeeCode: string;
    user: { name: string | null; email: string; image: string | null };
    department: { id: string; name: string } | null;
    office: {
      id: string;
      name: string;
      address: string;
      timezone: string;
      policy: { requireGeofence: boolean; requireOfficeNetwork: boolean };
    };
  };
  shift: {
    id: string;
    name: string;
    startTime: string;
    endTime: string;
    timezone: string;
    unpaidBreakMinutes?: number;
    officeId?: string | null;
  } | null;
  today: AttendanceRecord | null;
  recent: AttendanceRecord[];
  devices: DeviceMetadata[];
  network: { verified: boolean | null };
  serverTime: string;
};

export type AttendanceHistoryArgs = {
  page: number;
  from?: string;
  to?: string;
};
export type AttendanceHistory = {
  records: AttendanceRecord[];
  total: number;
  page: number;
  pageSize: number;
};
export type DeviceList = {
  items: DeviceMetadata[];
  total: number;
  page: number;
  pageSize: number;
};

export type LateApprovalStatus = "PENDING" | "APPROVED" | "REJECTED";
export type LateApprovalRequest = {
  id: string;
  attendanceId: string;
  status: LateApprovalStatus;
  matchesAttendance?: boolean;
  reason: string;
  lateMinutes: number;
  checkInAt: string;
  scheduledStartAt: string | null;
  requestedAt: string;
  reviewedAt: string | null;
  reviewNote: string | null;
  reviewedBy: { id: string; name: string | null; email: string } | null;
  attendance: {
    id: string;
    attendanceDate: string;
    checkInAt: string | null;
    scheduledStartAt?: string | null;
    lateMinutes: number;
    employee: {
      id: string;
      employeeCode: string;
      user: { name: string | null; email: string };
    } | null;
    shift: { timezone: string };
  };
};
export type LateApprovalQuery = {
  status?: LateApprovalStatus;
  page: number;
  pageSize: number;
};
export type LateApprovalPage = {
  items: LateApprovalRequest[];
  total: number;
  page: number;
  pageSize: number;
};

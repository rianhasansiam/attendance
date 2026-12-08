import "server-only";
import { Prisma, type AttendanceStatus } from "@prisma/client";
import { z } from "zod";
import { db } from "@/lib/db";
import { authorizeRole } from "@/modules/auth/authorization";
import { attendanceOutcome } from "@/modules/attendance/outcome";
import { ARRIVAL_GRACE_MINUTES } from "@/modules/attendance/overtime-policy";
import type { Actor } from "@/modules/management/permissions";
import { DomainError } from "@/lib/errors";
import { DELETED_INFO } from "@/lib/deleted-info";
import { reportFilterSchema, utcDate } from "@/modules/management/validation";
import {
  officeAt,
  officePolicyAt,
  type OfficePolicyVersionShape,
} from "@/modules/office-history";
import {
  addCalendarDays,
  getShiftWindow,
  shiftDate,
} from "@/modules/shifts/calculations";
import { reportDateRange } from "./range";

type Filters = z.infer<typeof reportFilterSchema>;
const lateApprovalSelect = {
  status: true,
  checkInAt: true,
  lateMinutes: true,
  scheduledStartAt: true,
} satisfies Prisma.LateApprovalRequestSelect;
const overtimeRequestSelect = {
  id: true,
  status: true,
  checkInAt: true,
  scheduledEndAt: true,
  checkOutAt: true,
  requestedMinutes: true,
  updatedAt: true,
  ruleVersion: true,
  requiredWorkMinutes: true,
  unpaidBreakMinutes: true,
  creditedStartAt: true,
} satisfies Prisma.OvertimeRequestSelect;
const officeSelect = {
  id: true,
  name: true,
  timezone: true,
  weekendDays: true,
} satisfies Prisma.OfficeSelect;
const shiftSelect = {
  id: true,
  name: true,
  startTime: true,
  endTime: true,
  graceMinutes: true,
  halfDayThreshold: true,
  timezone: true,
  active: true,
  officeId: true,
  unpaidBreakMinutes: true,
} satisfies Prisma.ShiftSelect;
const employeeSelect = {
  id: true,
  employeeCode: true,
  userId: true,
  departmentId: true,
  officeId: true,
  joinedAt: true,
  user: { select: { id: true, name: true, email: true, status: true } },
  office: { select: officeSelect },
  department: { select: { id: true, name: true } },
} satisfies Prisma.EmployeeSelect;
const attendanceSelect = {
  id: true,
  attendanceDate: true,
  status: true,
  checkInAt: true,
  checkOutAt: true,
  scheduledStartAt: true,
  scheduledEndAt: true,
  ruleVersion: true,
  requiredWorkMinutes: true,
  unpaidBreakMinutes: true,
  halfDayThresholdMinutes: true,
  shiftTimezone: true,
  lateMinutes: true,
  lateReason: true,
  workedMinutes: true,
  overtimeMinutes: true,
  lateApproval: { select: lateApprovalSelect },
  overtimeRequest: { select: overtimeRequestSelect },
  employee: { select: employeeSelect },
  office: { select: officeSelect },
  shift: { select: shiftSelect },
} satisfies Prisma.AttendanceSelect;
// Sorting, derivation and live counts do not require detailed employee/office data.
const candidateSelect = {
  id: true,
  employeeId: true,
  officeId: true,
  attendanceDate: true,
  status: true,
  checkInAt: true,
  checkOutAt: true,
  scheduledStartAt: true,
  scheduledEndAt: true,
  ruleVersion: true,
  requiredWorkMinutes: true,
  unpaidBreakMinutes: true,
  halfDayThresholdMinutes: true,
  shiftTimezone: true,
  lateMinutes: true,
  workedMinutes: true,
  overtimeMinutes: true,
  lateApproval: { select: lateApprovalSelect },
  overtimeRequest: { select: overtimeRequestSelect },
  employee: { select: { employeeCode: true } },
  shift: { select: shiftSelect },
} satisfies Prisma.AttendanceSelect;
type Candidate = Prisma.AttendanceGetPayload<{
  select: typeof candidateSelect;
}>;
type DetailedAttendance = Prisma.AttendanceGetPayload<{
  select: typeof attendanceSelect;
}>;
export type ReportRecord = Omit<
  DetailedAttendance,
  "lateApproval" | "overtimeRequest"
> &
  ReturnType<typeof attendanceOutcome<AttendanceStatus>> & { derived: boolean };
type Entry =
  | {
      derived: false;
      record: Candidate;
      officePolicyVersions: OfficePolicyVersionShape[];
    }
  | {
      derived: true;
      record: ReportRecord;
      officePolicyVersions: OfficePolicyVersionShape[];
    };
type OfficeScope = { id: string; from: string; to: string };

function sanitizedEmployee(
  employee: ReportRecord["employee"],
): ReportRecord["employee"] {
  if (!employee) return null;
  return {
    id: employee.id,
    employeeCode: employee.employeeCode,
    userId: employee.userId,
    departmentId: employee.departmentId,
    officeId: employee.officeId,
    joinedAt: employee.joinedAt,
    user: employee.user,
    office: employee.office,
    department: employee.department,
  };
}
function sanitizedRecord(
  record: DetailedAttendance,
  derived: boolean,
  now = new Date(),
): ReportRecord {
  return {
    id: record.id,
    employee: sanitizedEmployee(record.employee),
    office: record.office,
    shift: record.shift,
    attendanceDate: record.attendanceDate,
    checkInAt: record.checkInAt,
    checkOutAt: record.checkOutAt,
    shiftTimezone: record.shiftTimezone,
    lateReason: record.lateReason,
    workedMinutes: record.workedMinutes,
    ...attendanceOutcome(record, now),
    derived,
  };
}
function tooLarge(): never {
  throw new DomainError(
    "REPORT_TOO_LARGE",
    "Narrow the report using an employee, department, office, or date filter.",
  );
}

/** All inputs and derived state are local to this invocation, never cached. */
async function reportEntries(
  filters: Filters,
  now = new Date(),
  scopes?: OfficeScope[],
  employeeIds?: string[],
): Promise<Entry[]> {
  const { from, to } = reportDateRange(filters, now);
  if (
    to < from ||
    (utcDate(to).valueOf() - utcDate(from).valueOf()) / 86400000 > 92
  )
    throw new DomainError(
      "REPORT_RANGE_TOO_LARGE",
      "Choose a date range of 93 days or fewer.",
    );
  const dateRange = { gte: utcDate(from), lte: utcDate(to) };
  const attendanceWhere: Prisma.AttendanceWhereInput = {
    attendanceDate: dateRange,
    ...(filters.employeeId ? { employeeId: filters.employeeId } : {}),
    ...(employeeIds ? { AND: [{ employeeId: { in: employeeIds } }] } : {}),
    ...(filters.departmentId
      ? { employee: { departmentId: filters.departmentId } }
      : {}),
    ...(filters.officeId ? { officeId: filters.officeId } : {}),
    ...(scopes
      ? {
          OR: scopes.map((scope) => ({
            officeId: scope.id,
            attendanceDate: {
              gte: utcDate(scope.from),
              lte: utcDate(scope.to),
            },
          })),
        }
      : {}),
  };
  const filteredAttendanceWhere: Prisma.AttendanceWhereInput = {
    ...attendanceWhere,
    ...(filters.shiftId ? { shiftId: filters.shiftId } : {}),
  };
  const employeeAnd: Prisma.EmployeeWhereInput[] = [];
  if (employeeIds) employeeAnd.push({ id: { in: employeeIds } });
  if (scopes) {
    const scopeOfficeIds = scopes.map((scope) => scope.id);
    employeeAnd.push({
      OR: [
        { officeId: { in: scopeOfficeIds } },
        {
          officeAssignments: {
            some: {
              officeId: { in: scopeOfficeIds },
              startDate: { lte: dateRange.lte },
              OR: [{ endDate: null }, { endDate: { gte: dateRange.gte } }],
            },
          },
        },
      ],
    });
  }
  const employeeWhere: Prisma.EmployeeWhereInput = {
    ...(filters.employeeId ? { id: filters.employeeId } : {}),
    ...(filters.departmentId ? { departmentId: filters.departmentId } : {}),
    ...(filters.officeId
      ? {
          OR: [
            { officeId: filters.officeId },
            {
              officeAssignments: {
                some: {
                  officeId: filters.officeId,
                  startDate: { lte: dateRange.lte },
                  OR: [{ endDate: null }, { endDate: { gte: dateRange.gte } }],
                },
              },
            },
          ],
        }
      : {}),
    ...(employeeAnd.length ? { AND: employeeAnd } : {}),
  };
  const scheduleSelect = {
    ...employeeSelect,
    shifts: {
      where: {
        startDate: { lte: dateRange.lte },
        OR: [{ endDate: null }, { endDate: { gte: dateRange.gte } }],
      },
      select: {
        shiftId: true,
        startDate: true,
        endDate: true,
        shift: { select: shiftSelect },
      },
      orderBy: [{ startDate: "desc" }, { id: "asc" }],
    },
    officeAssignments: {
      where: {
        startDate: { lte: dateRange.lte },
        OR: [{ endDate: null }, { endDate: { gte: dateRange.gte } }],
      },
      select: {
        officeId: true,
        startDate: true,
        endDate: true,
        office: { select: officeSelect },
      },
      orderBy: [{ startDate: "desc" }, { id: "asc" }],
    },
    leaves: {
      where: {
        status: "APPROVED",
        startDate: { lte: dateRange.lte },
        endDate: { gte: dateRange.gte },
      },
      select: { startDate: true, endDate: true },
    },
  } satisfies Prisma.EmployeeSelect;
  const rowCounts = new Map<string, number>();
  function countRow(officeId: string) {
    const count = (rowCounts.get(officeId) ?? 0) + 1;
    rowCounts.set(officeId, count);
    if (scopes && count > 50000) tooLarge();
  }
  // Bounded cursor batches preserve the old per-office limits without adding a
  // new organization-wide 1,000 employee limit to the dashboard.
  async function candidates() {
    if (!scopes)
      return db.attendance.findMany({
        where: filteredAttendanceWhere,
        select: candidateSelect,
        take: 50001,
      });
    const result: Candidate[] = [];
    let cursor: string | undefined;
    while (true) {
      const batch: Candidate[] = await db.attendance.findMany({
        where: filteredAttendanceWhere,
        select: candidateSelect,
        orderBy: { id: "asc" },
        take: 500,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      });
      for (const record of batch) countRow(record.officeId);
      result.push(...batch);
      if (batch.length < 500) return result;
      cursor = batch[batch.length - 1].id;
    }
  }
  async function scheduledEmployees() {
    if (!scopes)
      return db.employee.findMany({
        where: employeeWhere,
        select: scheduleSelect,
        take: 1001,
      });
    type Scheduled = Prisma.EmployeeGetPayload<{
      select: typeof scheduleSelect;
    }>;
    const result: Scheduled[] = [];
    const employeeCounts = new Map<string, number>();
    let cursor: string | undefined;
    while (true) {
      const batch: Scheduled[] = await db.employee.findMany({
        where: employeeWhere,
        select: scheduleSelect,
        orderBy: { id: "asc" },
        take: 250,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      });
      for (const employee of batch) {
        const count = (employeeCounts.get(employee.officeId) ?? 0) + 1;
        employeeCounts.set(employee.officeId, count);
        if (count > 1000) tooLarge();
      }
      result.push(...batch);
      if (batch.length < 250) return result;
      cursor = batch[batch.length - 1].id;
    }
  }
  const [records, employees, holidays] = await Promise.all([
    candidates(),
    scheduledEmployees(),
    db.holiday.findMany({
      where: {
        date: dateRange,
        ...(scopes
          ? {
              OR: [
                { officeId: null },
                { officeId: { in: scopes.map((scope) => scope.id) } },
              ],
            }
          : {}),
      },
      select: { date: true, officeId: true },
    }),
  ]);
  if (!scopes && (employees.length > 1000 || records.length > 50000))
    tooLarge();
  const officeIds = [
    ...new Set([
      ...records.map((record) => record.officeId),
      ...employees.flatMap((employee) => [
        employee.officeId,
        ...(employee.officeAssignments ?? []).map(
          (assignment) => assignment.officeId,
        ),
      ]),
    ]),
  ];
  const policyStore = (
    db as unknown as {
      officePolicyVersion?: {
        findMany: (args: unknown) => Promise<OfficePolicyVersionShape[]>;
      };
    }
  ).officePolicyVersion;
  const policyVersions =
    officeIds.length && policyStore
      ? await policyStore.findMany({
          where: {
            officeId: { in: officeIds },
            effectiveDate: { lte: dateRange.lte },
          },
          select: {
            officeId: true,
            effectiveDate: true,
            timezone: true,
            weekendDays: true,
          },
          orderBy: [{ effectiveDate: "asc" }, { id: "asc" }],
        })
      : [];
  const policyByOffice = new Map<string, OfficePolicyVersionShape[]>();
  for (const version of policyVersions) {
    const versions = policyByOffice.get(version.officeId) ?? [];
    versions.push(version);
    policyByOffice.set(version.officeId, versions);
  }
  // Office and shift filters narrow output, not whether an employee already
  // attended that day. Query only the bounded employees eligible for derived
  // rows, across their captured offices/shifts, to preserve transfer history.
  const attendancePresence =
    (filters.shiftId || filters.officeId) && employees.length
      ? await db.attendance.findMany({
          where: {
            attendanceDate: dateRange,
            employeeId: { in: employees.map((employee) => employee.id) },
          },
          select: { employeeId: true, attendanceDate: true, officeId: true },
          take: 50001,
        })
      : null;
  if (attendancePresence && attendancePresence.length > 50000) tooLarge();
  const scoped = new Map(scopes?.map((scope) => [scope.id, scope]));
  const key = (employeeId: string, day: string, officeId: string) =>
    `${scopes ? officeId + ":" : ""}${employeeId}:${day}`;
  const recorded = new Set(
    (attendancePresence ?? records).flatMap((record) =>
      record.employeeId === null
        ? []
        : [
            key(
              record.employeeId,
              record.attendanceDate.toISOString().slice(0, 10),
              record.officeId,
            ),
          ],
    ),
  );
  const rows: Entry[] = records.map((record) => ({
    derived: false,
    record,
    officePolicyVersions: policyByOffice.get(record.officeId) ?? [],
  }));
  const holidayDays = new Set(
    holidays.map(
      (holiday) => `${holiday.date.valueOf()}:${holiday.officeId ?? "*"}`,
    ),
  );
  // Reuse pure date calculations inside this request, never validation evidence.
  const windows = new Map<string, ReturnType<typeof getShiftWindow>>();
  const currentDates = new Map<string, string>();
  for (const employee of employees) {
    const firstDay = from;
    const lastDay = to;
    for (let day = firstDay; day <= lastDay; day = addCalendarDays(day, 1)) {
      const attendanceDate = utcDate(day);
      const office = officeAt(
        employee.office,
        employee.officeAssignments,
        policyVersions,
        attendanceDate,
      );
      const scope = scoped.get(office.id);
      if (
        (scopes && (!scope || day < scope.from || day > scope.to)) ||
        (filters.officeId && office.id !== filters.officeId) ||
        day < shiftDate(employee.joinedAt, office.timezone) ||
        recorded.has(key(employee.id, day, office.id))
      )
        continue;
      const assignment = employee.shifts.find(
        (item) =>
          item.startDate <= attendanceDate &&
          (!item.endDate || item.endDate >= attendanceDate) &&
          (!item.shift.officeId || item.shift.officeId === office.id),
      );
      if (
        !assignment ||
        (filters.shiftId && assignment.shiftId !== filters.shiftId)
      )
        continue;
      const effectiveShift = {
        ...assignment.shift,
        timezone: office.timezone,
      };
      const windowKey = `${assignment.shiftId}:${office.id}:${day}`;
      let window = windows.get(windowKey);
      if (!window) {
        window = getShiftWindow(now, effectiveShift, day);
        windows.set(windowKey, window);
      }
      if (window.startsAt > now) continue;
      let status: AttendanceStatus = "ABSENT";
      if (
        employee.leaves.some(
          (leave) =>
            leave.startDate <= attendanceDate &&
            leave.endDate >= attendanceDate,
        )
      )
        status = "LEAVE";
      else if (
        holidayDays.has(`${attendanceDate.valueOf()}:*`) ||
        holidayDays.has(`${attendanceDate.valueOf()}:${office.id}`)
      )
        status = "HOLIDAY";
      else if (office.weekendDays.includes(attendanceDate.getUTCDay()))
        status = "WEEKEND";
      if (
        status === "ABSENT" &&
        window.startsAt.valueOf() + ARRIVAL_GRACE_MINUTES * 60000 >=
          now.valueOf()
      )
        continue;
      if (employee.user.status !== "ACTIVE") {
        let current = currentDates.get(effectiveShift.timezone);
        if (!current) {
          current = shiftDate(now, effectiveShift.timezone);
          currentDates.set(effectiveShift.timezone, current);
        }
        if (day >= current) continue;
      }
      rows.push({
        derived: true,
        officePolicyVersions: policyByOffice.get(office.id) ?? [],
        record: sanitizedRecord(
          {
            id: `scheduled:${employee.id}:${day}`,
            employee,
            office,
            shift: effectiveShift,
            attendanceDate,
            status,
            checkInAt: null,
            checkOutAt: null,
            scheduledStartAt: null,
            scheduledEndAt: null,
            ruleVersion: 1,
            requiredWorkMinutes: null,
            unpaidBreakMinutes: null,
            halfDayThresholdMinutes: null,
            shiftTimezone: null,
            lateMinutes: 0,
            lateReason: null,
            workedMinutes: 0,
            overtimeMinutes: 0,
            lateApproval: null,
            overtimeRequest: null,
          },
          true,
          now,
        ),
      });
      countRow(office.id);
      if (!scopes && rows.length > 50000) tooLarge();
    }
  }
  return rows
    .filter(
      (entry) =>
        !filters.status ||
        (entry.derived
          ? entry.record.status
          : attendanceOutcome(entry.record, now).status) === filters.status,
    )
    .sort(
      (a, b) =>
        b.record.attendanceDate.valueOf() - a.record.attendanceDate.valueOf() ||
        (a.record.employee?.employeeCode ?? DELETED_INFO).localeCompare(
          b.record.employee?.employeeCode ?? DELETED_INFO,
        ) ||
        a.record.id.localeCompare(b.record.id),
    );
}

async function hydrateEntries(
  entries: Entry[],
  now = new Date(),
): Promise<ReportRecord[]> {
  const ids = entries
    .filter((entry) => !entry.derived)
    .map((entry) => entry.record.id);
  const records = ids.length
    ? await db.attendance.findMany({
        where: { id: { in: ids } },
        select: attendanceSelect,
      })
    : [];
  const byId = new Map(records.map((record) => [record.id, record]));
  return entries.map((entry) => {
    if (entry.derived) return entry.record;
    const detail = byId.get(entry.record.id);
    if (!detail)
      throw new DomainError(
        "REPORT_CHANGED",
        "Attendance changed while loading. Refresh the report.",
        409,
      );
    // Retain the scanned attendance values so a concurrent correction between
    // scanning and page hydration cannot disagree with the page's totals/order.
    const {
      id,
      attendanceDate,
      status,
      checkInAt,
      checkOutAt,
      scheduledStartAt,
      scheduledEndAt,
      ruleVersion,
      requiredWorkMinutes,
      unpaidBreakMinutes,
      halfDayThresholdMinutes,
      shiftTimezone,
      lateMinutes,
      workedMinutes,
      overtimeMinutes,
      lateApproval,
      overtimeRequest,
      shift,
    } = entry.record;
    return sanitizedRecord(
      {
        ...detail,
        office: officePolicyAt(
          detail.office,
          entry.officePolicyVersions,
          detail.attendanceDate,
        ),
        id,
        attendanceDate,
        status,
        checkInAt,
        checkOutAt,
        scheduledStartAt,
        scheduledEndAt,
        ruleVersion,
        requiredWorkMinutes,
        unpaidBreakMinutes,
        halfDayThresholdMinutes,
        shiftTimezone,
        lateMinutes,
        workedMinutes,
        overtimeMinutes,
        lateApproval,
        overtimeRequest,
        shift,
      },
      false,
      now,
    );
  });
}
export async function reportRecords(
  actor: Actor,
  filters: Filters,
  now = new Date(),
  employeeIds?: string[],
): Promise<ReportRecord[]> {
  authorizeRole(actor.role, "ADMIN");
  return hydrateEntries(
    await reportEntries(filters, now, undefined, employeeIds),
    now,
  );
}

export async function getAdminDashboard(actor: Actor, now = new Date()) {
  authorizeRole(actor.role, "ADMIN");
  const summary = Promise.all([
    db.employee.count({ where: { user: { status: "ACTIVE" } } }),
    db.attendance.count({
      where: { checkInAt: { not: null }, checkOutAt: null },
    }),
    db.attendance.findMany({
      select: attendanceSelect,
      orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
      take: 8,
    }),
  ]);
  const todayPromise = (async () => {
    const offices = await db.office.findMany({
      where: { active: true },
      select: { id: true, timezone: true },
    });
    if (!offices.length) return [];
    const scopes = offices.map((office) => {
      const day = shiftDate(now, office.timezone);
      return {
        id: office.id,
        from: addCalendarDays(day, -1),
        to: addCalendarDays(day, 1),
      };
    });
    const from = scopes.reduce(
      (value, scope) => (scope.from < value ? scope.from : value),
      scopes[0].from,
    );
    const to = scopes.reduce(
      (value, scope) => (scope.to > value ? scope.to : value),
      scopes[0].to,
    );
    const rows = await reportEntries(
      { from, to, format: "json", page: 1, pageSize: 100 },
      now,
      scopes,
    );
    const shiftDays = new Map<string, number>();
    return rows.filter(({ record }) => {
      let day = shiftDays.get(record.shift.id);
      if (day === undefined) {
        day = getShiftWindow(now, record.shift).attendanceDate.valueOf();
        shiftDays.set(record.shift.id, day);
      }
      return record.attendanceDate.valueOf() === day;
    });
  })();
  const [[totalEmployees, currentlyCheckedIn, recentAttendance], today] =
    await Promise.all([summary, todayPromise]);
  const totals = {
    presentToday: 0,
    lateToday: 0,
    absentToday: 0,
    checkedOut: 0,
  };
  for (const { record } of today) {
    if (record.checkInAt !== null) totals.presentToday++;
    if (attendanceOutcome(record, now).effectiveLateMinutes > 0)
      totals.lateToday++;
    if (record.status === "ABSENT") totals.absentToday++;
    if (record.checkOutAt !== null) totals.checkedOut++;
  }
  return {
    totalEmployees,
    ...totals,
    currentlyCheckedIn,
    recentAttendance: recentAttendance.map((record) =>
      sanitizedRecord(record, false, now),
    ),
  };
}

export async function getReport(actor: Actor, filters: Filters, locale = "en") {
  authorizeRole(actor.role, "ADMIN");
  const now = new Date();
  const entries = await reportEntries(filters, now);
  if (filters.format === "json") {
    const summary = { overtimeMinutes: 0, unknownOvertimeRecords: 0 };
    for (const entry of entries) {
      const outcome = entry.derived
        ? entry.record
        : attendanceOutcome(entry.record, now);
      if (outcome.overtimeMinutes === null) summary.unknownOvertimeRecords++;
      summary.overtimeMinutes += outcome.payableOvertimeMinutes;
    }
    return {
      items: await hydrateEntries(
        entries.slice(
          (filters.page - 1) * filters.pageSize,
          filters.page * filters.pageSize,
        ),
        now,
      ),
      total: entries.length,
      summary,
      page: filters.page,
      pageSize: filters.pageSize,
    };
  }
  if (entries.length > 10000)
    throw new DomainError(
      "REPORT_TOO_LARGE",
      "PDF reports support up to 10,000 records. Narrow the date range or filters.",
    );
  const records = await hydrateEntries(entries, now);
  const { attendanceReportPdf } = await import("./attendance-pdf");
  return attendanceReportPdf(records, filters, now, locale);
}

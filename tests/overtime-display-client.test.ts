import assert from "node:assert/strict";
import { after, before, mock, test } from "node:test";
import { createApi } from "@reduxjs/toolkit/query";
import type {
  AttendanceRecord,
  EmployeeDay,
} from "../src/store/features/attendance/contracts";

let api: typeof import("../src/store/features/attendance/api").attendanceApi;
let applyConfirmedAttendance: typeof import("../src/store/features/attendance/api").applyConfirmedAttendance;
let makeStore: typeof import("../src/store/make-store").makeStore;

before(async () => {
  mock.module("@reduxjs/toolkit/query/react", { namedExports: { createApi } });
  ({ attendanceApi: api, applyConfirmedAttendance } =
    await import("../src/store/features/attendance/api"));
  ({ makeStore } = await import("../src/store/make-store"));
});
after(() => mock.restoreAll());

function fixture(): AttendanceRecord {
  return {
    id: "attendance-1",
    attendanceDate: "2026-12-01T00:00:00.000Z",
    checkInAt: "2026-12-01T02:30:00.000Z",
    checkOutAt: "2026-12-01T12:31:00.000Z",
    scheduledStartAt: "2026-12-01T02:30:00.000Z",
    scheduledEndAt: "2026-12-01T11:30:00.000Z",
    timezone: "Asia/Dhaka",
    requiredWorkMinutes: 510,
    unpaidBreakMinutes: 30,
    workedMinutes: 571,
    regularWorkedMinutes: 510,
    extraWorkedMinutes: 61,
    workShortageMinutes: 0,
    payableOvertimeMinutes: 0,
    attendanceState: "COMPLETE",
    status: "PRESENT",
    lateMinutes: 0,
    lateReason: null,
    overtimeMinutes: 61,
    approvedOvertimeMinutes: 0,
    requestedOvertimeMinutes: 61,
    overtimeRequestStatus: "PENDING",
    overtimeApprovalMatchesAttendance: true,
    overtimeRequestId: "request-1",
    overtimeRequestUpdatedAt: "2026-12-01T12:31:00.000Z",
  };
}

function seed(store: ReturnType<typeof makeStore>) {
  const completed = fixture();
  const open = {
    ...completed,
    checkOutAt: null,
    attendanceState: "IN_PROGRESS" as const,
    workedMinutes: 0,
    regularWorkedMinutes: 0,
    extraWorkedMinutes: 0,
    requestedOvertimeMinutes: null,
    overtimeRequestStatus: null,
    overtimeRequestId: null,
  };
  const day: EmployeeDay = {
    employee: {
      id: "employee-1",
      employeeCode: "EMP-1",
      user: { name: "Test employee", email: "test@example.test", image: null },
      department: null,
      office: {
        id: "office-1",
        name: "Dhaka",
        address: "Test office",
        timezone: "Asia/Dhaka",
        policy: { requireGeofence: true, requireOfficeNetwork: true },
      },
    },
    shift: {
      id: "shift-1",
      name: "Day shift",
      officeId: "office-1",
      startTime: "08:30",
      endTime: "17:30",
      timezone: "Asia/Dhaka",
      unpaidBreakMinutes: 30,
    },
    shiftPolicyConfigured: true,
    today: open,
    recent: [open],
    devices: [],
    network: { verified: true },
    serverTime: "2026-12-01T12:30:00.000Z",
  };
  store.dispatch(
    api.util.upsertQueryEntries([
      { endpointName: "employeeDay", arg: undefined, value: day },
    ]),
  );
  return day;
}

test("confirmed checkout retains work policy and pending decision while excluding verification evidence", async () => {
  const store = makeStore();
  const original = seed(store);
  const committed = fixture();
  try {
    assert.equal(
      await store.dispatch(
        applyConfirmedAttendance(
          {
            ...committed,
            checkInLatitude: 23.8,
            checkOutIp: "192.0.2.1",
            response: { secret: "verification evidence" },
          } as AttendanceRecord,
          original.employee.id,
        ),
      ),
      true,
    );
    const result = api.endpoints.employeeDay.select(undefined)(
      store.getState(),
    );
    assert.deepEqual(result.data?.today, committed);
    assert.deepEqual(result.data?.recent, [committed]);
    assert.deepEqual(result.data?.employee, original.employee);
    assert.equal(result.data?.shiftPolicyConfigured, true);
    assert.equal(result.data?.today?.overtimeRequestStatus, "PENDING");
    assert.equal(result.data?.today?.approvedOvertimeMinutes, 0);
    assert.equal(result.data?.today?.payableOvertimeMinutes, 0);
    assert.doesNotMatch(
      JSON.stringify(result.data),
      /verification evidence|192\.0\.2\.1|checkInLatitude/,
    );
  } finally {
    store.dispatch(api.util.resetApiState());
  }
});

test("negative net deductions survive confirmation, but aborted or different-employee results cannot replace the day", async () => {
  const store = makeStore();
  const original = seed(store);
  try {
    const committed = { ...fixture(), payableOvertimeMinutes: -30 };
    const controller = new AbortController();
    controller.abort();
    assert.equal(
      await store.dispatch(
        applyConfirmedAttendance(
          committed,
          original.employee.id,
          controller.signal,
        ),
      ),
      false,
    );
    assert.equal(
      await store.dispatch(
        applyConfirmedAttendance(committed, "another-employee"),
      ),
      false,
    );
    assert.equal(
      api.endpoints.employeeDay.select(undefined)(store.getState()).data?.today
        ?.checkOutAt,
      null,
    );
    assert.equal(
      await store.dispatch(
        applyConfirmedAttendance(committed, original.employee.id),
      ),
      true,
    );
    assert.equal(
      api.endpoints.employeeDay.select(undefined)(store.getState()).data?.today
        ?.payableOvertimeMinutes,
      -30,
    );
  } finally {
    store.dispatch(api.util.resetApiState());
  }
});

import assert from "node:assert/strict";
import { after, before, beforeEach, mock, test } from "node:test";
import { DomainError } from "../src/lib/errors";

const origin = "https://overtime-submission.invalid";
const actor = {
  id: "user-1",
  role: "EMPLOYEE",
  employee: { id: "employee-1" },
  sessionId: "session-1",
};
const state = {
  authenticated: true,
  hasEmployee: true,
  rateCount: 1,
  domainError: null as DomainError | null,
};
const requireEmployee = mock.fn(async () => {
  if (!state.authenticated)
    throw new DomainError("UNAUTHENTICATED", "Please sign in.", 401);
  if (!state.hasEmployee)
    throw new DomainError(
      "NO_EMPLOYEE",
      "An employee profile is required.",
      403,
    );
  return actor;
});
const rateLimitUpsert = mock.fn(async () => ({ count: state.rateCount }));
const submitOvertimeRequest = mock.fn(async (...args: unknown[]) => {
  if (state.domainError) throw state.domainError;
  return {
    id: args[1],
    overtimeRequestStatus: "PENDING",
    requestedOvertimeMinutes: 115,
    approvedOvertimeMinutes: 0,
    payableOvertimeMinutes: 0,
  };
});
let route: typeof import("../src/app/api/attendance/[id]/overtime-request/route");
before(async () => {
  mock.module("next/navigation", { namedExports: { unstable_rethrow() {} } });
  mock.module("../src/lib/env.ts", {
    namedExports: { getEnv: () => ({ AUTH_URL: origin }) },
  });
  mock.module("../src/lib/auth.ts", { namedExports: { requireEmployee } });
  mock.module("../src/lib/db.ts", {
    namedExports: { db: { rateLimit: { upsert: rateLimitUpsert } } },
  });
  const { overtimeSubmissionSchema } =
    await import("../src/modules/attendance/overtime-submission");
  mock.module("../src/modules/attendance/overtime-submission.ts", {
    namedExports: { overtimeSubmissionSchema, submitOvertimeRequest },
  });
  route = await import("../src/app/api/attendance/[id]/overtime-request/route");
});
beforeEach(() => {
  Object.assign(state, {
    authenticated: true,
    hasEmployee: true,
    rateCount: 1,
    domainError: null,
  });
  for (const fn of [requireEmployee, rateLimitUpsert, submitOvertimeRequest])
    fn.mock.resetCalls();
});
after(() => mock.restoreAll());

function submit(body: unknown, headers: Record<string, string> = {}) {
  return route.POST(
    new Request(`${origin}/api/attendance/attendance-1/overtime-request`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: origin,
        ...headers,
      },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: "attendance-1" }) },
  );
}
async function expectError(response: Response, status: number, code: string) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const body = await response.json();
  assert.equal(body.success, false);
  assert.equal(body.error.code, code);
}

const untrustedHeaders: Record<string, string>[] = [
  { Origin: "https://attacker.invalid" },
  { Origin: "" },
  { "sec-fetch-site": "cross-site" },
];
for (const headers of untrustedHeaders) {
  test(`post-checkout overtime rejects an untrusted origin before authentication: ${JSON.stringify(headers)}`, async () => {
    await expectError(
      await submit({ reason: "Completed the requested work." }, headers),
      403,
      "INVALID_ORIGIN",
    );
    assert.equal(requireEmployee.mock.callCount(), 0);
    assert.equal(rateLimitUpsert.mock.callCount(), 0);
    assert.equal(submitOvertimeRequest.mock.callCount(), 0);
  });
}

test("post-checkout overtime requires an authenticated employee profile", async () => {
  state.authenticated = false;
  await expectError(
    await submit({ reason: "Completed the requested work." }),
    401,
    "UNAUTHENTICATED",
  );
  state.authenticated = true;
  state.hasEmployee = false;
  await expectError(
    await submit({ reason: "Completed the requested work." }),
    403,
    "NO_EMPLOYEE",
  );
  assert.equal(submitOvertimeRequest.mock.callCount(), 0);
});

for (const body of [
  {},
  { reason: "short" },
  { reason: "😀".repeat(9) },
  { reason: "a".repeat(1001) },
  { reason: "Completed the requested work.", requestedMinutes: 115 },
  { reason: "Completed the requested work.", status: "APPROVED" },
  {
    reason: "Completed the requested work.",
    creditedStartAt: "2026-11-12T08:30:00Z",
  },
]) {
  test(`post-checkout overtime rejects invalid reasons or client-owned facts: ${JSON.stringify(body).slice(0, 100)}`, async () => {
    await expectError(await submit(body), 400, "VALIDATION_ERROR");
    assert.equal(submitOvertimeRequest.mock.callCount(), 0);
  });
}

test("post-checkout overtime trims the reason and leaves approval pending", async () => {
  const reason = "Completed the requested inventory reconciliation.";
  const response = await submit({ reason: `  ${reason}  ` });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(submitOvertimeRequest.mock.calls[0].arguments, [
    actor,
    "attendance-1",
    { reason },
  ]);
  const body = await response.json();
  assert.equal(body.data.overtimeRequestStatus, "PENDING");
  assert.equal(body.data.approvedOvertimeMinutes, 0);
});

test("reason length is measured in Unicode characters", async () => {
  const response = await submit({ reason: "😀".repeat(10) });
  assert.equal(response.status, 200);
  assert.equal(submitOvertimeRequest.mock.callCount(), 1);
});

test("post-checkout requests are rate limited before the domain write", async () => {
  state.rateCount = 16;
  await expectError(
    await submit({ reason: "Completed the requested work." }),
    429,
    "RATE_LIMITED",
  );
  assert.equal(submitOvertimeRequest.mock.callCount(), 0);
});

for (const [status, code] of [
  [404, "ATTENDANCE_NOT_FOUND"],
  [409, "ATTENDANCE_INCOMPLETE"],
  [409, "OVERTIME_NOT_ELIGIBLE"],
  [409, "OVERTIME_ALREADY_REQUESTED"],
] as const) {
  test(`post-checkout overtime preserves ${code} as an uncached domain error`, async () => {
    state.domainError = new DomainError(
      code,
      "Attendance is not eligible for this action.",
      status,
    );
    await expectError(
      await submit({ reason: "Completed the requested work." }),
      status,
      code,
    );
    assert.equal(submitOvertimeRequest.mock.callCount(), 1);
  });
}

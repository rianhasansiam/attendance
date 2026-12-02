import assert from "node:assert/strict";
import { after, before, beforeEach, mock, test } from "node:test";
import { DomainError } from "../src/lib/errors";

const origin = "https://attendance.invalid";
const actor = { id: "user-1", role: "SUPER_ADMIN" as const };
let authenticated = true;
const requireEmployee = mock.fn(async () => {
  if (!authenticated)
    throw new DomainError("UNAUTHENTICATED", "Please sign in.", 401);
  return { ...actor, employee: { id: "employee-1" } };
});
const readOrWrite = mock.fn(async () => {
  throw new Error("Retired leave endpoints must not access stored records.");
});
let collection: typeof import("../src/app/api/employee/leaves/route");
let detail: typeof import("../src/app/api/employee/leaves/[id]/route");
let management: typeof import("../src/modules/management/service");

before(async () => {
  mock.module("next/navigation", { namedExports: { unstable_rethrow() {} } });
  mock.module("../src/lib/auth.ts", { namedExports: { requireEmployee } });
  mock.module("../src/lib/env.ts", {
    namedExports: { getEnv: () => ({ AUTH_URL: origin }) },
  });
  mock.module("../src/lib/db.ts", {
    namedExports: {
      db: {
        leave: {
          findMany: readOrWrite,
          count: readOrWrite,
          findUnique: readOrWrite,
          create: readOrWrite,
          updateMany: readOrWrite,
        },
        $transaction: readOrWrite,
      },
    },
  });
  collection = await import("../src/app/api/employee/leaves/route");
  detail = await import("../src/app/api/employee/leaves/[id]/route");
  management = await import("../src/modules/management/service");
});

beforeEach(() => {
  authenticated = true;
  requireEmployee.mock.resetCalls();
  readOrWrite.mock.resetCalls();
});
after(() => mock.restoreAll());

function request(method: string, requestOrigin = origin) {
  return new Request(`${origin}/api/employee/leaves`, {
    method,
    headers: { Origin: requestOrigin },
  });
}

test("retired employee leave endpoints return an actionable 410 without accessing data", async () => {
  for (const response of [
    await collection.GET(),
    await collection.POST(request("POST")),
    await detail.DELETE(request("DELETE")),
  ]) {
    assert.equal(response.status, 410);
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    const body = await response.json();
    assert.equal(body.error.code, "LEAVE_REQUESTS_DISABLED");
    assert.match(body.error.message, /contact your administrator/i);
  }
  assert.equal(readOrWrite.mock.callCount(), 0);
});

test("retired leave endpoints still require authentication", async () => {
  authenticated = false;
  for (const response of [
    await collection.GET(),
    await collection.POST(request("POST")),
    await detail.DELETE(request("DELETE")),
  ])
    assert.equal(response.status, 401);
  assert.equal(readOrWrite.mock.callCount(), 0);
});

test("retired leave writes retain same-origin protection", async () => {
  assert.equal(
    (await collection.POST(request("POST", "https://attacker.invalid"))).status,
    403,
  );
  assert.equal(
    (await detail.DELETE(request("DELETE", "https://attacker.invalid"))).status,
    403,
  );
  assert.equal(requireEmployee.mock.callCount(), 0);
  assert.equal(readOrWrite.mock.callCount(), 0);
});

test("all legacy administrator leave operations are disabled without reading or mutating history", async () => {
  for (const operation of [
    () => management.listRecords(actor, "leaves", { page: 1, pageSize: 25 }),
    () => management.getRecord(actor, "leaves", "leave-1"),
    () => management.createRecord(actor, "leaves", {}),
    () => management.updateRecord(actor, "leaves", "leave-1", {}),
    () => management.removeRecord(actor, "leaves", "leave-1"),
  ])
    await assert.rejects(operation, {
      code: "LEAVE_REQUESTS_DISABLED",
      status: 410,
    });
  assert.equal(readOrWrite.mock.callCount(), 0);
});

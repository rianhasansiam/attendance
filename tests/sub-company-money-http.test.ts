import assert from "node:assert/strict";
import { after, before, beforeEach, mock, test } from "node:test";
import type { Role, UserStatus } from "@prisma/client";
import { DomainError } from "../src/lib/errors";

const origin = "https://sub-money.invalid";
const requestId = "f3347cdf-c8f4-4bc9-93ce-4d559282409d";
const state: {
  authenticated: boolean;
  role: Role;
  email: string;
  status: UserStatus;
  rateCount: number;
  error: DomainError | null;
} = {
  authenticated: true,
  role: "EMPLOYEE",
  email: "sayed@gmail.com",
  status: "ACTIVE",
  rateCount: 1,
  error: null,
};
const actor = () => ({
  id: "current-user",
  role: state.role,
  email: state.email,
  status: state.status,
});
const requireUser = mock.fn(async () => {
  if (!state.authenticated)
    throw new DomainError("UNAUTHENTICATED", "Please sign in.", 401);
  if (state.status !== "ACTIVE")
    throw new DomainError("USER_INACTIVE", "Your account is not active.", 403);
  return actor();
});
const rateLimitUpsert = mock.fn(async () => ({ count: state.rateCount }));
const overview = mock.fn(async (...args: unknown[]) => {
  if (state.error) throw state.error;
  const query = args[1] as { page: number; pageSize: number };
  return {
    items: [],
    total: 0,
    page: query.page,
    pageSize: query.pageSize,
    summary: {
      balance: "0.00",
      totalReceived: "0.00",
      totalTransferred: "0.00",
      pendingCount: 0,
    },
  };
});
const create = mock.fn(async (...args: unknown[]) => {
  if (state.error) throw state.error;
  return {
    id: "sub-record",
    version: 1,
    status: "PENDING",
    ...(args[1] as object),
  };
});
const update = mock.fn(async (...args: unknown[]) => {
  if (state.error) throw state.error;
  return { id: args[1], version: 2, status: "PENDING" };
});
const remove = mock.fn(async (...args: unknown[]) => {
  if (state.error) throw state.error;
  return { id: args[1] };
});
const approve = mock.fn(async (...args: unknown[]) => {
  if (state.error) throw state.error;
  return {
    id: args[1],
    version: 2,
    status: "APPROVED",
    companyMoneyTransactionId: "main-record",
  };
});
let collection: typeof import("../src/app/api/sub-company-money/route");
let record: typeof import("../src/app/api/sub-company-money/[id]/route");
let approval: typeof import("../src/app/api/sub-company-money/[id]/approve/route");
before(async () => {
  mock.module("next/navigation", { namedExports: { unstable_rethrow() {} } });
  mock.module("../src/lib/auth.ts", { namedExports: { requireUser } });
  mock.module("../src/lib/env.ts", {
    namedExports: { getEnv: () => ({ AUTH_URL: origin }) },
  });
  mock.module("../src/lib/db.ts", {
    namedExports: { db: { rateLimit: { upsert: rateLimitUpsert } } },
  });
  // Keep the real access helper, origin guard, rate limit, and input schemas.
  mock.module("../src/modules/sub-company-money/service.ts", {
    namedExports: {
      getSubCompanyMoneyOverview: overview,
      recordSubCompanyMoneyTransaction: create,
      updateSubCompanyMoneyTransaction: update,
      deleteSubCompanyMoneyTransaction: remove,
      approveSubCompanyMoneyTransaction: approve,
    },
  });
  collection = await import("../src/app/api/sub-company-money/route");
  record = await import("../src/app/api/sub-company-money/[id]/route");
  approval =
    await import("../src/app/api/sub-company-money/[id]/approve/route");
});
beforeEach(() => {
  Object.assign(state, {
    authenticated: true,
    role: "EMPLOYEE",
    email: "sayed@gmail.com",
    status: "ACTIVE",
    rateCount: 1,
    error: null,
  });
  for (const fn of [
    requireUser,
    rateLimitUpsert,
    overview,
    create,
    update,
    remove,
    approve,
  ])
    fn.mock.resetCalls();
});
after(() => mock.restoreAll());

const input = {
  requestId,
  amount: "100.50",
  date: "2026-12-02",
  note: "  Company cash received.  ",
};
type Operation = "create" | "edit" | "delete" | "approve";
function mutation(
  operation: Operation,
  body: unknown,
  headers: Record<string, string> = {},
) {
  const url = `${origin}/api/sub-company-money${operation === "create" ? "" : `/sub-record${operation === "approve" ? "/approve" : ""}`}`;
  const request = new Request(url, {
    method:
      operation === "edit"
        ? "PATCH"
        : operation === "delete"
          ? "DELETE"
          : "POST",
    headers: { "Content-Type": "application/json", Origin: origin, ...headers },
    body: JSON.stringify(body),
  });
  const context = { params: Promise.resolve({ id: "sub-record" }) };
  if (operation === "create") return collection.POST(request);
  if (operation === "edit") return record.PATCH(request, context);
  if (operation === "delete") return record.DELETE(request, context);
  return approval.POST(request, context);
}
function read(query = "") {
  return collection.GET(
    new Request(`${origin}/api/sub-company-money${query ? `?${query}` : ""}`),
  );
}
async function expectError(response: Response, status: number, code: string) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const body = await response.json();
  assert.equal(body.success, false);
  assert.equal(body.error.code, code);
}

for (const operation of ["create", "edit", "delete", "approve"] as const) {
  test(`${operation} validates same-origin before authentication or any ledger call`, async () => {
    await expectError(
      await mutation(operation, {}, { Origin: "https://attacker.invalid" }),
      403,
      "INVALID_ORIGIN",
    );
    assert.equal(requireUser.mock.callCount(), 0);
    assert.equal(rateLimitUpsert.mock.callCount(), 0);
    assert.equal(
      create.mock.callCount() +
        update.mock.callCount() +
        remove.mock.callCount() +
        approve.mock.callCount(),
      0,
    );
  });
}

test("cross-site headers cannot bypass a matching Origin", async () => {
  await expectError(
    await mutation("create", input, { "sec-fetch-site": "cross-site" }),
    403,
    "INVALID_ORIGIN",
  );
  assert.equal(requireUser.mock.callCount(), 0);
});

test("anonymous requests cannot read or write sub-company funds", async () => {
  state.authenticated = false;
  await expectError(await read(), 401, "UNAUTHENTICATED");
  await expectError(await mutation("create", input), 401, "UNAUTHENTICATED");
  assert.equal(overview.mock.callCount(), 0);
  assert.equal(create.mock.callCount(), 0);
  assert.equal(rateLimitUpsert.mock.callCount(), 0);
});

for (const role of ["ADMIN", "EMPLOYEE", "MANAGE_DRIVER"] as const) {
  test(`an ordinary ${role} cannot gain access through direct API calls`, async () => {
    Object.assign(state, { role, email: "ordinary@example.test" });
    await expectError(await read(), 403, "FORBIDDEN");
    await expectError(await mutation("create", input), 403, "FORBIDDEN");
    assert.equal(overview.mock.callCount(), 0);
    assert.equal(create.mock.callCount(), 0);
  });
  test(`the designated ${role} may manage pending funds but cannot approve a transfer`, async () => {
    state.role = role;
    assert.equal((await read()).status, 200);
    assert.equal((await mutation("create", input)).status, 200);
    assert.equal(
      (await mutation("edit", { ...input, expectedVersion: 1 })).status,
      200,
    );
    assert.equal(
      (await mutation("delete", { requestId, expectedVersion: 1 })).status,
      200,
    );
    await expectError(
      await mutation("approve", { requestId, expectedVersion: 1 }),
      403,
      "FORBIDDEN",
    );
    assert.equal(approve.mock.callCount(), 0);
  });
}

for (const status of ["INACTIVE", "SUSPENDED"] as const) {
  test(`${status} blocks even the designated account and super administrators`, async () => {
    state.status = status;
    await expectError(await read(), 403, "USER_INACTIVE");
    state.role = "SUPER_ADMIN";
    await expectError(
      await mutation("approve", { requestId, expectedVersion: 1 }),
      403,
      "USER_INACTIVE",
    );
    assert.equal(approve.mock.callCount(), 0);
  });
}

test("super administrators approve only the confirmed identity and version", async () => {
  Object.assign(state, { role: "SUPER_ADMIN", email: "admin@example.test" });
  const response = await mutation("approve", { requestId, expectedVersion: 3 });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(approve.mock.calls[0].arguments, [
    actor(),
    "sub-record",
    { requestId, expectedVersion: 3 },
  ]);
  assert.equal((await response.json()).data.status, "APPROVED");
});

test("history filters and decimal text are validated without numeric coercion", async () => {
  const response = await read(
    "page=2&pageSize=10&search=%20cash%20&status=PENDING&from=2026-12-01&to=2026-12-02",
  );
  assert.equal(response.status, 200);
  assert.deepEqual(overview.mock.calls[0].arguments, [
    actor(),
    {
      page: 2,
      pageSize: 10,
      search: "cash",
      status: "PENDING",
      from: "2026-12-01",
      to: "2026-12-02",
    },
  ]);
  assert.equal((await mutation("create", input)).status, 200);
  assert.deepEqual(create.mock.calls[0].arguments, [
    actor(),
    { ...input, note: "Company cash received." },
  ]);
});

for (const query of [
  "actorId=another-user",
  "status=REJECTED",
  "pageSize=101",
  "from=2026-12-02&to=2026-12-01",
]) {
  test(`history rejects unsupported or invalid scope: ${query}`, async () => {
    await expectError(await read(query), 400, "VALIDATION_ERROR");
    assert.equal(overview.mock.callCount(), 0);
  });
}

for (const [operation, body] of [
  ["create", { ...input, status: "APPROVED" }],
  ["create", { ...input, amount: "-100.50" }],
  ["edit", { ...input, expectedVersion: 0 }],
  ["delete", { requestId }],
  ["approve", { requestId, expectedVersion: 1, amount: "0.01" }],
  [
    "approve",
    {
      requestId,
      expectedVersion: 1,
      companyMoneyTransactionId: "forged-main-record",
    },
  ],
] as const) {
  test(`${operation} rejects forged financial or invalid version fields`, async () => {
    state.role = "SUPER_ADMIN";
    await expectError(await mutation(operation, body), 400, "VALIDATION_ERROR");
    assert.equal(
      create.mock.callCount() +
        update.mock.callCount() +
        remove.mock.callCount() +
        approve.mock.callCount(),
      0,
    );
  });
}

test("write rate limiting stops a transfer before domain execution", async () => {
  Object.assign(state, { role: "SUPER_ADMIN", rateCount: 121 });
  await expectError(
    await mutation("approve", { requestId, expectedVersion: 1 }),
    429,
    "RATE_LIMITED",
  );
  assert.equal(approve.mock.callCount(), 0);
});

test("ledger conflicts remain structured uncached responses", async () => {
  state.error = new DomainError(
    "TRANSACTION_CONFLICT",
    "Refresh the record.",
    409,
  );
  await expectError(
    await mutation("edit", { ...input, expectedVersion: 1 }),
    409,
    "TRANSACTION_CONFLICT",
  );
});

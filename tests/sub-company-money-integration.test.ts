import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { Prisma, type Role } from "@prisma/client";
import { db } from "../src/lib/db";
import { DomainError } from "../src/lib/errors";
import {
  approveSubCompanyMoneyTransaction as approve,
  deleteSubCompanyMoneyTransaction as remove,
  getSubCompanyMoneyOverview as overview,
  recordSubCompanyMoneyTransaction as create,
  updateSubCompanyMoneyTransaction as update,
} from "../src/modules/sub-company-money/service";
import {
  deleteCompanyMoneyTransaction,
  getCompanyMoneyOverview,
  updateCompanyMoneyTransaction,
} from "../src/modules/company-money/service";
import { deleteIdentity } from "../src/modules/management/delete-identity";

const database = process.env.TEST_DATABASE_URL;
if (database) {
  const url = new URL(database);
  assert.ok(
    ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) &&
      url.pathname.includes("test"),
    "Use an explicitly disposable local test database.",
  );
  process.env.DATABASE_URL = database;
}
Object.assign(process.env, {
  AUTH_SECRET: "sub-money-test-secret-never-for-production",
  AUTH_URL: "https://sub-money.invalid",
  GOOGLE_CLIENT_ID: "sub-money-test",
  GOOGLE_CLIENT_SECRET: "sub-money-test",
  WEBAUTHN_RP_ID: "sub-money.invalid",
  WEBAUTHN_ORIGIN: "https://sub-money.invalid",
  TRUSTED_PROXY_MODE: "none",
});
const integration = database ? test : test.skip;
after(async () => {
  if (database) await db.$disconnect();
});

async function user(role: Role = "SUPER_ADMIN") {
  return db.user.create({
    data: {
      name: "Disposable financial test identity",
      email: `${randomUUID()}@sub-money.example.test`,
      role,
      status: "ACTIVE",
    },
  });
}
async function designated(role: Role = "EMPLOYEE") {
  return db.user.upsert({
    where: { email: "sayed@gmail.com" },
    update: { role, status: "ACTIVE" },
    create: { email: "sayed@gmail.com", name: "Designated cashier", role },
  });
}
function input(amount = "10.25", note = `Sub cash ${randomUUID()}`) {
  return { requestId: randomUUID(), amount, date: "2026-12-02", note };
}
async function expectDomain(
  promise: Promise<unknown>,
  code: string,
  status = 409,
) {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof DomainError);
    assert.equal(error.code, code);
    assert.equal(error.status, status);
    return true;
  });
}
function delta(afterValue: string, beforeValue: string) {
  return new Prisma.Decimal(afterValue).minus(beforeValue).toFixed(2);
}
async function mainBalance(actor: Awaited<ReturnType<typeof user>>) {
  return (await getCompanyMoneyOverview(actor)).balance;
}
async function editorTransaction<T>(
  actorId: string,
  operation: (tx: Prisma.TransactionClient) => Promise<T>,
) {
  return db.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(187463, 1)`;
      await tx.$queryRaw`
        SELECT set_config('app.sub_company_money_editor_id', ${actorId}, true),
          set_config('app.company_money_editor_id', ${actorId}, true)
      `;
      return operation(tx);
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
  );
}

integration(
  "service authorization rechecks persisted identity instead of caller role, email, or status",
  async () => {
    const ordinary = await user("ADMIN");
    const forged = {
      ...ordinary,
      role: "SUPER_ADMIN",
      email: "sayed@gmail.com",
    };
    await expectDomain(overview(forged), "FORBIDDEN", 403);
    await expectDomain(create(forged, input()), "FORBIDDEN", 403);

    const allowed = await user();
    await db.user.update({
      where: { id: allowed.id },
      data: { role: "EMPLOYEE" },
    });
    await expectDomain(create(allowed, input()), "FORBIDDEN", 403);
    await db.user.update({
      where: { id: allowed.id },
      data: { role: "SUPER_ADMIN", status: "SUSPENDED" },
    });
    await expectDomain(overview(allowed), "USER_INACTIVE", 403);
    await expectDomain(create(allowed, input()), "USER_INACTIVE", 403);
    await expectDomain(
      create({ ...allowed, id: "missing-test-user" }, input()),
      "FORBIDDEN",
      403,
    );
  },
);

integration(
  "designated employees manage pending cash but cannot forge approval authority",
  async () => {
    const cashier = await designated();
    const record = await create(cashier, input());
    const changed = await update(cashier, record.id, {
      ...input("12.10"),
      expectedVersion: record.version,
    });
    assert.equal(changed.amount, "12.10");
    await expectDomain(
      approve({ ...cashier, role: "SUPER_ADMIN" }, record.id, {
        requestId: randomUUID(),
        expectedVersion: changed.version,
      }),
      "FORBIDDEN",
      403,
    );
    await db.user.update({
      where: { id: cashier.id },
      data: { email: `${randomUUID()}@revoked.example.test` },
    });
    await expectDomain(overview(cashier), "FORBIDDEN", 403);
    await expectDomain(
      remove(cashier, record.id, {
        requestId: randomUUID(),
        expectedVersion: changed.version,
      }),
      "FORBIDDEN",
      403,
    );
  },
);

integration(
  "pending decimal cash stays outside Company Money and filtered summaries remain global",
  async () => {
    const actor = await user();
    const before = (await overview(actor)).summary;
    const beforeMain = await mainBalance(actor);
    const note = `Literal filter 100%_ ${randomUUID()}`;
    await create(actor, input("0.10", note));
    await create(actor, input("0.20", `${note} second`));
    const all = await overview(actor);
    assert.equal(delta(all.summary.balance, before.balance), "0.30");
    assert.equal(
      delta(all.summary.totalReceived, before.totalReceived),
      "0.30",
    );
    assert.equal(
      delta(all.summary.totalTransferred, before.totalTransferred),
      "0.00",
    );
    assert.equal(all.summary.pendingCount - before.pendingCount, 2);
    assert.equal(await mainBalance(actor), beforeMain);
    const filtered = await overview(actor, {
      search: note,
      status: "PENDING",
      from: "2026-12-02",
      to: "2026-12-02",
      pageSize: 1,
    });
    assert.equal(filtered.total, 2);
    assert.equal(filtered.items.length, 1);
    assert.deepEqual(filtered.summary, all.summary);
    assert.deepEqual(
      (await overview(actor, { search: randomUUID(), status: "APPROVED" }))
        .summary,
      all.summary,
    );
  },
);

integration(
  "creation retries are exact, actor-bound, and cannot resurrect a deleted submission",
  async () => {
    const actor = await user();
    const other = await user();
    const body = input("4.30");
    const first = await create(actor, body);
    assert.deepEqual(await create(actor, body), first);
    assert.equal(
      await db.subCompanyMoneyTransaction.count({
        where: { requestId: body.requestId },
      }),
      1,
    );
    assert.equal(
      await db.auditLog.count({
        where: { resourceId: first.id, action: "SUB_COMPANY_MONEY_ADDED" },
      }),
      1,
    );
    await expectDomain(
      create(actor, { ...body, amount: "4.31" }),
      "IDEMPOTENCY_CONFLICT",
    );
    await expectDomain(create(other, body), "IDEMPOTENCY_CONFLICT");
    await remove(actor, first.id, {
      requestId: randomUUID(),
      expectedVersion: first.version,
    });
    await expectDomain(create(actor, body), "TRANSACTION_DELETED");
    assert.equal(
      await db.subCompanyMoneyTransaction.count({
        where: { requestId: body.requestId },
      }),
      0,
    );
    assert.equal(
      await db.subCompanyMoneyMutationReceipt.count({
        where: { requestId: body.requestId },
      }),
      1,
    );
  },
);

integration(
  "pending edit and delete use exact retries and optimistic versions",
  async () => {
    const actor = await user();
    const original = await create(actor, input());
    const body = { ...input("19.99"), expectedVersion: original.version };
    const changed = await update(actor, original.id, body);
    assert.equal(changed.version, original.version + 1);
    assert.equal(changed.amount, "19.99");
    assert.deepEqual(await update(actor, original.id, body), changed);
    await expectDomain(
      update(actor, original.id, {
        ...input("2.00"),
        expectedVersion: original.version,
      }),
      "TRANSACTION_CONFLICT",
    );
    await expectDomain(
      remove(actor, original.id, {
        requestId: randomUUID(),
        expectedVersion: original.version,
      }),
      "TRANSACTION_CONFLICT",
    );
    const deletion = {
      requestId: randomUUID(),
      expectedVersion: changed.version,
    };
    assert.deepEqual(await remove(actor, changed.id, deletion), {
      id: changed.id,
    });
    assert.deepEqual(await remove(actor, changed.id, deletion), {
      id: changed.id,
    });
    assert.equal(
      await db.auditLog.count({
        where: { resourceId: changed.id, action: "SUB_COMPANY_MONEY_DELETED" },
      }),
      1,
    );
    assert.equal(
      await db.subCompanyMoneyMutationReceipt.count({
        where: { transactionId: changed.id },
      }),
      3,
    );
  },
);

integration(
  "approval transfers the exact unchanged amount once and retains source provenance",
  async () => {
    const actor = await user();
    const cashier = await designated();
    const original = await create(cashier, input("123.45"));
    const before = (await overview(actor)).summary;
    const beforeMain = await mainBalance(actor);
    const body = { requestId: randomUUID(), expectedVersion: original.version };
    const result = await approve(actor, original.id, body);
    assert.equal(result.status, "APPROVED");
    assert.equal(result.version, original.version + 1);
    assert.equal(result.amount, original.amount);
    assert.ok(result.approvedAt && result.companyMoneyTransactionId);
    assert.equal(result.approvedBy?.email, actor.email);
    assert.equal(result.createdBy?.email, cashier.email);
    assert.deepEqual(await approve(actor, original.id, body), result);
    await expectDomain(
      approve(actor, original.id, { ...body, requestId: randomUUID() }),
      "SUB_COMPANY_TRANSACTION_LOCKED",
    );
    const after = (await overview(actor)).summary;
    assert.equal(delta(after.balance, before.balance), "-123.45");
    assert.equal(delta(after.totalReceived, before.totalReceived), "0.00");
    assert.equal(
      delta(after.totalTransferred, before.totalTransferred),
      "123.45",
    );
    assert.equal(after.pendingCount, before.pendingCount - 1);
    assert.equal(delta(await mainBalance(actor), beforeMain), "123.45");
    const destination = await db.companyMoneyTransaction.findUniqueOrThrow({
      where: { id: result.companyMoneyTransactionId },
    });
    assert.equal(destination.type, "ADD");
    assert.equal(destination.amount.toFixed(2), original.amount);
    assert.equal(destination.date.toISOString().slice(0, 10), original.date);
    assert.equal(destination.note, original.note);
    assert.equal(destination.subCompanyTransactionId, original.id);
    assert.equal(
      await db.companyMoneyTransaction.count({
        where: { subCompanyTransactionId: original.id },
      }),
      1,
    );
    assert.equal(
      await db.subCompanyMoneyMutationReceipt.count({
        where: { transactionId: original.id, operation: "APPROVE" },
      }),
      1,
    );
    assert.equal(
      await db.auditLog.count({
        where: {
          resourceId: original.id,
          action: "SUB_COMPANY_MONEY_APPROVED",
        },
      }),
      1,
    );
    assert.equal(
      await db.auditLog.count({
        where: { resourceId: destination.id, action: "COMPANY_MONEY_ADDED" },
      }),
      1,
    );
  },
);

integration(
  "approved source and destination reject application edits and deletion",
  async () => {
    const actor = await user();
    const pending = await create(actor, input());
    const approved = await approve(actor, pending.id, {
      requestId: randomUUID(),
      expectedVersion: pending.version,
    });
    await expectDomain(
      update(actor, approved.id, {
        ...input("9.00"),
        expectedVersion: approved.version,
      }),
      "SUB_COMPANY_TRANSACTION_LOCKED",
    );
    await expectDomain(
      remove(actor, approved.id, {
        requestId: randomUUID(),
        expectedVersion: approved.version,
      }),
      "SUB_COMPANY_TRANSACTION_LOCKED",
    );
    const destination = await db.companyMoneyTransaction.findUniqueOrThrow({
      where: { id: approved.companyMoneyTransactionId! },
    });
    await expectDomain(
      updateCompanyMoneyTransaction(actor, destination.id, {
        ...input("9.00"),
        type: "ADD",
        expectedVersion: destination.version,
      }),
      "SUB_COMPANY_TRANSFER_LOCKED",
    );
    await expectDomain(
      deleteCompanyMoneyTransaction(actor, destination.id, {
        requestId: randomUUID(),
        expectedVersion: destination.version,
      }),
      "SUB_COMPANY_TRANSFER_LOCKED",
    );
  },
);

integration(
  "database guards reject approved edits, unlinking, deletion, and receipt rewriting even for an authorized editor",
  async () => {
    const actor = await user();
    const pending = await create(actor, input());
    const approved = await approve(actor, pending.id, {
      requestId: randomUUID(),
      expectedVersion: pending.version,
    });
    const destinationId = approved.companyMoneyTransactionId!;
    const sourceBefore = await db.subCompanyMoneyTransaction.findUniqueOrThrow({
      where: { id: approved.id },
    });
    const destinationBefore =
      await db.companyMoneyTransaction.findUniqueOrThrow({
        where: { id: destinationId },
      });
    const writes: ((tx: Prisma.TransactionClient) => Promise<unknown>)[] = [
      (tx) =>
        tx.$executeRaw`UPDATE "SubCompanyMoneyTransaction" SET amount=amount+1, version=version+1 WHERE id=${approved.id}`,
      (tx) =>
        tx.$executeRaw`DELETE FROM "SubCompanyMoneyTransaction" WHERE id=${approved.id}`,
      (tx) =>
        tx.$executeRaw`UPDATE "CompanyMoneyTransaction" SET amount=amount+1, version=version+1 WHERE id=${destinationId}`,
      (tx) =>
        tx.$executeRaw`UPDATE "CompanyMoneyTransaction" SET "subCompanyTransactionId"=NULL, version=version+1 WHERE id=${destinationId}`,
      (tx) =>
        tx.$executeRaw`DELETE FROM "CompanyMoneyTransaction" WHERE id=${destinationId}`,
      (tx) =>
        tx.$executeRaw`UPDATE "SubCompanyMoneyMutationReceipt" SET payload='{}'::jsonb WHERE "transactionId"=${approved.id}`,
      (tx) =>
        tx.$executeRaw`DELETE FROM "SubCompanyMoneyMutationReceipt" WHERE "transactionId"=${approved.id}`,
    ];
    for (const operation of writes)
      await assert.rejects(editorTransaction(actor.id, operation));
    assert.deepEqual(
      await db.subCompanyMoneyTransaction.findUniqueOrThrow({
        where: { id: approved.id },
      }),
      sourceBefore,
    );
    assert.deepEqual(
      await db.companyMoneyTransaction.findUniqueOrThrow({
        where: { id: destinationId },
      }),
      destinationBefore,
    );
  },
);

integration(
  "database refuses approval without a matching destination credit at commit",
  async () => {
    const actor = await user();
    const pending = await create(actor, input());
    await assert.rejects(
      editorTransaction(actor.id, (tx) =>
        tx.subCompanyMoneyTransaction.update({
          where: { id: pending.id },
          data: {
            status: "APPROVED",
            approvedById: actor.id,
            approvedAt: new Date(),
            version: { increment: 1 },
          },
        }),
      ),
    );
    const unchanged = await db.subCompanyMoneyTransaction.findUniqueOrThrow({
      where: { id: pending.id },
    });
    assert.equal(unchanged.status, "PENDING");
    assert.equal(unchanged.version, pending.version);
    assert.equal(
      await db.companyMoneyTransaction.count({
        where: { subCompanyTransactionId: pending.id },
      }),
      0,
    );
  },
);

integration(
  "concurrent retries create one source and one creation receipt",
  async () => {
    const actor = await user();
    const body = input();
    const results = await Promise.all([
      create(actor, body),
      create(actor, body),
    ]);
    assert.equal(results[0].id, results[1].id);
    assert.equal(
      await db.subCompanyMoneyTransaction.count({
        where: { requestId: body.requestId },
      }),
      1,
    );
    assert.equal(
      await db.subCompanyMoneyMutationReceipt.count({
        where: { requestId: body.requestId },
      }),
      1,
    );
  },
);

integration(
  "concurrent super administrator approvals post only one destination credit",
  async () => {
    const [first, second] = await Promise.all([user(), user()]);
    const pending = await create(first, input("8.75"));
    const results = await Promise.allSettled(
      [first, second].map((actor) =>
        approve(actor, pending.id, {
          requestId: randomUUID(),
          expectedVersion: pending.version,
        }),
      ),
    );
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    const rejected = results.find(
      (r) => r.status === "rejected",
    ) as PromiseRejectedResult;
    assert.ok(rejected.reason instanceof DomainError);
    assert.equal(rejected.reason.status, 409);
    assert.equal(
      await db.companyMoneyTransaction.count({
        where: { subCompanyTransactionId: pending.id },
      }),
      1,
    );
    assert.equal(
      await db.subCompanyMoneyMutationReceipt.count({
        where: { transactionId: pending.id, operation: "APPROVE" },
      }),
      1,
    );
  },
);

integration(
  "editing versus approval resolves one expected version without mismatching the two ledgers",
  async () => {
    const actor = await user();
    const pending = await create(actor, input("11.11"));
    const results = await Promise.allSettled([
      update(actor, pending.id, {
        ...input("22.22"),
        expectedVersion: pending.version,
      }),
      approve(actor, pending.id, {
        requestId: randomUUID(),
        expectedVersion: pending.version,
      }),
    ]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    const source = await db.subCompanyMoneyTransaction.findUniqueOrThrow({
      where: { id: pending.id },
    });
    const main = await db.companyMoneyTransaction.findUnique({
      where: { subCompanyTransactionId: pending.id },
    });
    assert.equal(source.version, 2);
    if (source.status === "PENDING") {
      assert.equal(source.amount.toFixed(2), "22.22");
      assert.equal(main, null);
    } else {
      assert.equal(source.amount.toFixed(2), "11.11");
      assert.equal(main?.amount.toFixed(2), "11.11");
    }
  },
);

integration(
  "deleting versus approval leaves either deleted pending cash or one complete transfer",
  async () => {
    const actor = await user();
    const pending = await create(actor, input());
    const results = await Promise.allSettled([
      remove(actor, pending.id, {
        requestId: randomUUID(),
        expectedVersion: pending.version,
      }),
      approve(actor, pending.id, {
        requestId: randomUUID(),
        expectedVersion: pending.version,
      }),
    ]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    const source = await db.subCompanyMoneyTransaction.findUnique({
      where: { id: pending.id },
    });
    const main = await db.companyMoneyTransaction.findUnique({
      where: { subCompanyTransactionId: pending.id },
    });
    if (source) {
      assert.equal(source.status, "APPROVED");
      assert.equal(main?.amount.toFixed(2), pending.amount);
    } else assert.equal(main, null);
  },
);

for (const failureTarget of ["CompanyMoneyTransaction", "AuditLog"] as const) {
  integration(
    `${failureTarget} failure rolls back both ledgers, approval receipt, and audit before a safe retry`,
    async () => {
      const actor = await user();
      const pending = await create(actor, input("15.67"));
      const before = (await overview(actor)).summary;
      const beforeMain = await mainBalance(actor);
      const body = {
        requestId: randomUUID(),
        expectedVersion: pending.version,
      };
      const suffix = randomUUID().replaceAll("-", "");
      const fn = `test_sub_failure_${suffix}`;
      const trigger = `test_sub_failure_${suffix}`;
      const condition =
        failureTarget === "AuditLog"
          ? `NEW."resourceId" = '${pending.id}' AND NEW."action" = 'SUB_COMPANY_MONEY_APPROVED'`
          : `NEW."subCompanyTransactionId" = '${pending.id}'`;
      await db.$executeRawUnsafe(
        `CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF ${condition} THEN RAISE EXCEPTION 'Injected test failure'; END IF; RETURN NEW; END; $$`,
      );
      try {
        await db.$executeRawUnsafe(
          `CREATE TRIGGER ${trigger} BEFORE INSERT ON "${failureTarget}" FOR EACH ROW EXECUTE FUNCTION ${fn}()`,
        );
        await assert.rejects(approve(actor, pending.id, body));
        const unchanged = await db.subCompanyMoneyTransaction.findUniqueOrThrow(
          { where: { id: pending.id } },
        );
        assert.equal(unchanged.status, "PENDING");
        assert.equal(unchanged.version, pending.version);
        assert.equal(unchanged.approvedAt, null);
        assert.equal(unchanged.approvedById, null);
        assert.equal(
          await db.companyMoneyTransaction.count({
            where: { subCompanyTransactionId: pending.id },
          }),
          0,
        );
        assert.equal(
          await db.subCompanyMoneyMutationReceipt.count({
            where: { requestId: body.requestId },
          }),
          0,
        );
        assert.equal(
          await db.auditLog.count({
            where: {
              resourceId: pending.id,
              action: "SUB_COMPANY_MONEY_APPROVED",
            },
          }),
          0,
        );
        assert.deepEqual((await overview(actor)).summary, before);
        assert.equal(await mainBalance(actor), beforeMain);
      } finally {
        await db.$executeRawUnsafe(
          `DROP TRIGGER IF EXISTS ${trigger} ON "${failureTarget}"`,
        );
        await db.$executeRawUnsafe(`DROP FUNCTION ${fn}()`);
      }
      assert.equal((await approve(actor, pending.id, body)).status, "APPROVED");
      assert.equal(
        await db.companyMoneyTransaction.count({
          where: { subCompanyTransactionId: pending.id },
        }),
        1,
      );
    },
  );
}

integration(
  "deleting a creator and approver detaches identity FKs while both locked financial histories remain intact",
  async () => {
    const owner = await user();
    const administrator = await user();
    const pending = await create(owner, input("71.23"));
    const approved = await approve(owner, pending.id, {
      requestId: randomUUID(),
      expectedVersion: pending.version,
    });
    const sourceBefore = await db.subCompanyMoneyTransaction.findUniqueOrThrow({
      where: { id: approved.id },
    });
    const mainBefore = await db.companyMoneyTransaction.findUniqueOrThrow({
      where: { id: approved.companyMoneyTransactionId! },
    });
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "User" WHERE id=${administrator.id} FOR SHARE`;
      await tx.$queryRaw`SELECT id FROM "User" WHERE id=${owner.id} FOR UPDATE`;
      await deleteIdentity(tx, administrator, owner.id, undefined, {
        userId: owner.id,
      });
    });
    assert.equal(await db.user.findUnique({ where: { id: owner.id } }), null);
    const sourceAfter = await db.subCompanyMoneyTransaction.findUniqueOrThrow({
      where: { id: approved.id },
    });
    const mainAfter = await db.companyMoneyTransaction.findUniqueOrThrow({
      where: { id: mainBefore.id },
    });
    assert.deepEqual(sourceAfter, {
      ...sourceBefore,
      createdById: null,
      approvedById: null,
    });
    assert.deepEqual(mainAfter, { ...mainBefore, createdById: null });
    const subReceipts = await db.subCompanyMoneyMutationReceipt.findMany({
      where: { transactionId: approved.id },
    });
    assert.equal(subReceipts.length, 2);
    assert.ok(subReceipts.every((receipt) => receipt.actorId === null));
    const mainReceipts = await db.companyMoneyMutationReceipt.findMany({
      where: { transactionId: mainBefore.id },
    });
    assert.equal(mainReceipts.length, 1);
    assert.ok(mainReceipts.every((receipt) => receipt.actorId === null));
    await expectDomain(
      remove(administrator, approved.id, {
        requestId: randomUUID(),
        expectedVersion: approved.version,
      }),
      "SUB_COMPANY_TRANSACTION_LOCKED",
    );
    await expectDomain(
      deleteCompanyMoneyTransaction(administrator, mainAfter.id, {
        requestId: randomUUID(),
        expectedVersion: mainAfter.version,
      }),
      "SUB_COMPANY_TRANSFER_LOCKED",
    );
  },
);

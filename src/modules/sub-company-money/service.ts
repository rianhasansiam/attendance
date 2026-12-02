import "server-only";

import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  Prisma,
  type Role,
  type UserStatus,
  type SubCompanyMoneyMutationOperation,
  type SubCompanyMoneyMutationReceipt,
} from "@prisma/client";
import { db } from "@/lib/db";
import { DomainError } from "@/lib/errors";
import { writeAudit } from "@/modules/audit/service";
import { assertSuperAdmin } from "@/modules/management/permissions";
import { idSchema } from "@/modules/management/validation";
import {
  subCompanyMoneyInputSchema,
  subCompanyMoneyListSchema,
  subCompanyMoneyUpdateSchema,
  subCompanyMoneyDeleteSchema,
  subCompanyMoneyApproveSchema,
  type SubCompanyMoneyInput,
  type SubCompanyMoneyOverview,
  type SubCompanyMoneyTransactionRecord,
} from "./contracts";
import { authorizeSubCompanyMoney } from "./permissions";

type AccessActor = {
  id: string;
  role?: string;
  email?: string | null;
  status?: string;
};
const transactionInclude = {
  createdBy: { select: { name: true, email: true } },
  approvedBy: { select: { name: true, email: true } },
  companyMoneyTransaction: { select: { id: true } },
} satisfies Prisma.SubCompanyMoneyTransactionInclude;
type TransactionWithActors = Prisma.SubCompanyMoneyTransactionGetPayload<{
  include: typeof transactionInclude;
}>;

function transactionDTO(
  record: TransactionWithActors,
): SubCompanyMoneyTransactionRecord {
  return {
    id: record.id,
    version: record.version,
    amount: record.amount.toFixed(2),
    date: record.date.toISOString().slice(0, 10),
    note: record.note,
    status: record.status,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
    createdBy: record.createdBy,
    approvedAt: record.approvedAt?.toISOString() ?? null,
    approvedBy: record.approvedBy,
    companyMoneyTransactionId: record.companyMoneyTransaction?.id ?? null,
  };
}

async function assertCurrentAccess(
  actor: AccessActor,
  tx: Prisma.TransactionClient,
  approval = false,
) {
  const [current] = await tx.$queryRaw<
    { id: string; role: Role; email: string; status: UserStatus }[]
  >`SELECT "id", "role", "email", "status" FROM "User" WHERE "id" = ${actor.id} FOR SHARE`;
  if (!current)
    throw new DomainError(
      "FORBIDDEN",
      "You do not have access to Sub company Money.",
      403,
    );
  if (current.status !== "ACTIVE")
    throw new DomainError("USER_INACTIVE", "Your account is not active.", 403);
  // Never trust a role, email or active status supplied by a caller's DTO.
  authorizeSubCompanyMoney(current);
  if (approval) assertSuperAdmin(current);
}

function historyWhere(
  input: ReturnType<typeof subCompanyMoneyListSchema.parse>,
): Prisma.SubCompanyMoneyTransactionWhereInput {
  const query = input.search?.trim();
  const literal = query?.replace(/[\\%_]/g, "\\$&");
  const where: Prisma.SubCompanyMoneyTransactionWhereInput = {
    ...(input.status ? { status: input.status } : {}),
    ...(input.from || input.to
      ? {
          date: {
            ...(input.from
              ? { gte: new Date(`${input.from}T00:00:00.000Z`) }
              : {}),
            ...(input.to ? { lte: new Date(`${input.to}T00:00:00.000Z`) } : {}),
          },
        }
      : {}),
  };
  if (query) {
    const fields: Prisma.SubCompanyMoneyTransactionWhereInput[] = [
      { note: { contains: literal, mode: "insensitive" } },
      { createdBy: { name: { contains: literal, mode: "insensitive" } } },
      { createdBy: { email: { contains: literal, mode: "insensitive" } } },
      { approvedBy: { name: { contains: literal, mode: "insensitive" } } },
      { approvedBy: { email: { contains: literal, mode: "insensitive" } } },
    ];
    if (/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/.test(query)) {
      const amount = subCompanyMoneyInputSchema.shape.amount.safeParse(
        query.replaceAll(",", ""),
      );
      if (amount.success) fields.push({ amount: amount.data });
    }
    where.OR = fields;
  }
  return where;
}

async function totals(tx: Prisma.TransactionClient) {
  const [summary] = await tx.$queryRaw<SubCompanyMoneyOverview["summary"][]>`
    SELECT
      ROUND(COALESCE(SUM("amount") FILTER (WHERE "status" = 'PENDING'), 0), 2)::text AS "balance",
      ROUND(COALESCE(SUM("amount"), 0), 2)::text AS "totalReceived",
      ROUND(COALESCE(SUM("amount") FILTER (WHERE "status" = 'APPROVED'), 0), 2)::text AS "totalTransferred",
      (COUNT(*) FILTER (WHERE "status" = 'PENDING'))::integer AS "pendingCount"
    FROM "SubCompanyMoneyTransaction"
  `;
  return summary;
}

export async function getSubCompanyMoneyOverview(
  actor: AccessActor,
  raw: unknown = {},
): Promise<SubCompanyMoneyOverview> {
  const input = subCompanyMoneyListSchema.parse(raw);
  return db.$transaction(
    async (tx) => {
      await assertCurrentAccess(actor, tx);
      const where = historyWhere(input);
      const summary = await totals(tx);
      const total = await tx.subCompanyMoneyTransaction.count({ where });
      const records = await tx.subCompanyMoneyTransaction.findMany({
        where,
        include: transactionInclude,
        orderBy: [{ date: "desc" }, { createdAt: "desc" }, { id: "desc" }],
        skip: (input.page - 1) * input.pageSize,
        take: input.pageSize,
      });
      return {
        items: records.map(transactionDTO),
        total,
        page: input.page,
        pageSize: input.pageSize,
        summary,
      };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}

async function writeTransaction<T>(
  actor: AccessActor,
  operation: (tx: Prisma.TransactionClient) => Promise<T>,
  approval = false,
) {
  return db.$transaction(
    async (tx) => {
      // Use the same lock and isolation as Company Money so a transfer shares
      // one serialized balance history with additions, withdrawals and edits.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(187463, 1)`;
      await assertCurrentAccess(actor, tx, approval);
      await tx.$queryRaw`
        SELECT set_config('app.sub_company_money_editor_id', ${actor.id}, true),
          set_config('app.company_money_editor_id', ${actor.id}, true)
      `;
      return operation(tx);
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
  );
}

function normalizedFields(input: SubCompanyMoneyInput) {
  return {
    amount: new Prisma.Decimal(input.amount).toFixed(2),
    date: input.date,
    note: input.note || null,
  };
}
function conflict() {
  return new DomainError(
    "TRANSACTION_CONFLICT",
    "This record changed. Refresh and review it before trying again.",
    409,
  );
}
function locked() {
  return new DomainError(
    "SUB_COMPANY_TRANSACTION_LOCKED",
    "Approved Sub company Money transactions are locked and cannot be changed or deleted.",
    409,
  );
}

async function existingReceipt(
  tx: Prisma.TransactionClient,
  actor: AccessActor,
  requestId: string,
  operation: SubCompanyMoneyMutationOperation,
  payload: Prisma.InputJsonObject,
  transactionId?: string,
) {
  const receipt = await tx.subCompanyMoneyMutationReceipt.findUnique({
    where: { requestId },
  });
  if (
    receipt &&
    (receipt.actorId !== actor.id ||
      receipt.operation !== operation ||
      (transactionId !== undefined &&
        receipt.transactionId !== transactionId) ||
      !isDeepStrictEqual(receipt.payload, payload))
  )
    throw new DomainError(
      "IDEMPOTENCY_CONFLICT",
      "This request was already used for a different Sub company Money transaction.",
      409,
    );
  return receipt;
}

async function replayRecord(
  tx: Prisma.TransactionClient,
  receipt: SubCompanyMoneyMutationReceipt,
) {
  const record = await tx.subCompanyMoneyTransaction.findUnique({
    where: { id: receipt.transactionId },
    include: transactionInclude,
  });
  if (!record)
    throw new DomainError(
      "TRANSACTION_DELETED",
      "This record was deleted. Refresh the transaction history.",
      409,
    );
  if (record.version !== receipt.resultVersion) throw conflict();
  return transactionDTO(record);
}

async function currentRecord(
  tx: Prisma.TransactionClient,
  id: string,
  expectedVersion: number,
) {
  const initial = await tx.subCompanyMoneyTransaction.findUnique({
    where: { id },
    include: transactionInclude,
  });
  if (!initial)
    throw new DomainError(
      "NOT_FOUND",
      "The requested transaction was not found.",
      404,
    );
  // Hold identity references before touching the financial row or writing an
  // audit, matching the existing account-deletion redaction order.
  if (initial.createdById)
    await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${initial.createdById} FOR SHARE`;
  const record = await tx.subCompanyMoneyTransaction.findUnique({
    where: { id },
    include: transactionInclude,
  });
  if (!record)
    throw new DomainError(
      "NOT_FOUND",
      "The requested transaction was not found.",
      404,
    );
  if (record.status === "APPROVED") throw locked();
  if (record.version !== expectedVersion) throw conflict();
  return record;
}

function snapshot(record: TransactionWithActors) {
  return {
    requestId: record.requestId,
    version: record.version,
    status: record.status,
    amount: record.amount.toFixed(2),
    date: record.date.toISOString().slice(0, 10),
    note: record.note,
    createdById: record.createdById,
    approvedById: record.approvedById,
    approvedAt: record.approvedAt?.toISOString() ?? null,
    companyMoneyTransactionId: record.companyMoneyTransaction?.id ?? null,
    createdAt: record.createdAt.toISOString(),
  };
}

export async function recordSubCompanyMoneyTransaction(
  actor: AccessActor,
  raw: unknown,
): Promise<SubCompanyMoneyTransactionRecord> {
  const input = subCompanyMoneyInputSchema.parse(raw);
  const fields = normalizedFields(input);
  return writeTransaction(actor, async (tx) => {
    const receipt = await existingReceipt(
      tx,
      actor,
      input.requestId,
      "CREATE",
      fields,
    );
    if (receipt) return replayRecord(tx, receipt);
    const record = await tx.subCompanyMoneyTransaction.create({
      data: {
        ...fields,
        date: new Date(`${fields.date}T00:00:00.000Z`),
        requestId: input.requestId,
        createdById: actor.id,
      },
      include: transactionInclude,
    });
    // An INSERT trigger retains the CREATE receipt even after pending deletion.
    await writeAudit(
      actor.id,
      "SUB_COMPANY_MONEY_ADDED",
      "SubCompanyMoneyTransaction",
      record.id,
      undefined,
      snapshot(record),
      tx,
    );
    return transactionDTO(record);
  });
}

export async function updateSubCompanyMoneyTransaction(
  actor: AccessActor,
  id: string,
  raw: unknown,
): Promise<SubCompanyMoneyTransactionRecord> {
  idSchema.parse(id);
  const input = subCompanyMoneyUpdateSchema.parse(raw);
  const fields = normalizedFields(input);
  const payload = { ...fields, expectedVersion: input.expectedVersion };
  return writeTransaction(actor, async (tx) => {
    const receipt = await existingReceipt(
      tx,
      actor,
      input.requestId,
      "UPDATE",
      payload,
      id,
    );
    if (receipt) return replayRecord(tx, receipt);
    const previous = await currentRecord(tx, id, input.expectedVersion);
    const updated = await tx.subCompanyMoneyTransaction.update({
      where: { id, version: input.expectedVersion },
      data: {
        ...fields,
        date: new Date(`${fields.date}T00:00:00.000Z`),
        version: { increment: 1 },
      },
      include: transactionInclude,
    });
    await tx.subCompanyMoneyMutationReceipt.create({
      data: {
        requestId: input.requestId,
        operation: "UPDATE",
        transactionId: id,
        actorId: actor.id,
        payload,
        resultVersion: updated.version,
      },
    });
    await writeAudit(
      actor.id,
      "SUB_COMPANY_MONEY_UPDATED",
      "SubCompanyMoneyTransaction",
      id,
      snapshot(previous),
      snapshot(updated),
      tx,
    );
    return transactionDTO(updated);
  });
}

export async function deleteSubCompanyMoneyTransaction(
  actor: AccessActor,
  id: string,
  raw: unknown,
): Promise<{ id: string }> {
  idSchema.parse(id);
  const input = subCompanyMoneyDeleteSchema.parse(raw);
  const payload = { expectedVersion: input.expectedVersion };
  return writeTransaction(actor, async (tx) => {
    const receipt = await existingReceipt(
      tx,
      actor,
      input.requestId,
      "DELETE",
      payload,
      id,
    );
    if (receipt) return { id };
    const previous = await currentRecord(tx, id, input.expectedVersion);
    await tx.subCompanyMoneyTransaction.delete({
      where: { id, version: input.expectedVersion },
    });
    await tx.subCompanyMoneyMutationReceipt.create({
      data: {
        requestId: input.requestId,
        operation: "DELETE",
        transactionId: id,
        actorId: actor.id,
        payload,
        resultVersion: previous.version,
      },
    });
    await writeAudit(
      actor.id,
      "SUB_COMPANY_MONEY_DELETED",
      "SubCompanyMoneyTransaction",
      id,
      snapshot(previous),
      { id, deleted: true },
      tx,
    );
    return { id };
  });
}

export async function approveSubCompanyMoneyTransaction(
  actor: AccessActor,
  id: string,
  raw: unknown,
): Promise<SubCompanyMoneyTransactionRecord> {
  idSchema.parse(id);
  const input = subCompanyMoneyApproveSchema.parse(raw);
  const payload = { expectedVersion: input.expectedVersion };
  return writeTransaction(
    actor,
    async (tx) => {
      const receipt = await existingReceipt(
        tx,
        actor,
        input.requestId,
        "APPROVE",
        payload,
        id,
      );
      if (receipt) return replayRecord(tx, receipt);
      const previous = await currentRecord(tx, id, input.expectedVersion);
      const approvedAt = new Date();
      await tx.subCompanyMoneyTransaction.update({
        where: { id, version: input.expectedVersion },
        data: {
          status: "APPROVED",
          approvedById: actor.id,
          approvedAt,
          version: { increment: 1 },
        },
      });
      const destination = await tx.companyMoneyTransaction.create({
        data: {
          requestId: randomUUID(),
          type: "ADD",
          amount: previous.amount,
          date: previous.date,
          note: previous.note,
          createdById: actor.id,
          subCompanyTransactionId: id,
        },
      });
      const approved = await tx.subCompanyMoneyTransaction.findUniqueOrThrow({
        where: { id },
        include: transactionInclude,
      });
      await tx.subCompanyMoneyMutationReceipt.create({
        data: {
          requestId: input.requestId,
          operation: "APPROVE",
          transactionId: id,
          actorId: actor.id,
          payload,
          resultVersion: approved.version,
        },
      });
      await writeAudit(
        actor.id,
        "SUB_COMPANY_MONEY_APPROVED",
        "SubCompanyMoneyTransaction",
        id,
        snapshot(previous),
        snapshot(approved),
        tx,
      );
      await writeAudit(
        actor.id,
        "COMPANY_MONEY_ADDED",
        "CompanyMoneyTransaction",
        destination.id,
        undefined,
        {
          requestId: destination.requestId,
          version: destination.version,
          type: destination.type,
          amount: destination.amount.toFixed(2),
          date: destination.date.toISOString().slice(0, 10),
          note: destination.note,
          createdById: destination.createdById,
          createdAt: destination.createdAt.toISOString(),
          subCompanyTransactionId: id,
        },
        tx,
      );
      return transactionDTO(approved);
    },
    true,
  );
}

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  subCompanyMoneyApproveSchema,
  subCompanyMoneyDeleteSchema,
  subCompanyMoneyInputSchema,
  subCompanyMoneyListSchema,
  subCompanyMoneyUpdateSchema,
} from "../src/modules/sub-company-money/contracts";

const requestId = "f3347cdf-c8f4-4bc9-93ce-4d559282409d";
const input = {
  requestId,
  amount: "100.50",
  date: "2026-12-02",
  note: "  Cash received for the company.  ",
};

test("incoming cash uses exact positive decimal text within the destination ledger limits", () => {
  for (const amount of ["0.01", "1", "1.2", "9999999999.99"])
    assert.equal(
      subCompanyMoneyInputSchema.safeParse({ ...input, amount }).success,
      true,
    );
  for (const amount of [
    "0",
    "0.00",
    "-1",
    "1.001",
    "10000000000.00",
    "1e2",
    "NaN",
    100.5,
  ])
    assert.equal(
      subCompanyMoneyInputSchema.safeParse({ ...input, amount }).success,
      false,
    );
  assert.equal(
    subCompanyMoneyInputSchema.parse(input).note,
    "Cash received for the company.",
  );
});

test("creation cannot supply approval, ledger linkage, creator, or withdrawal facts", () => {
  for (const extra of [
    { status: "APPROVED" },
    { approvedById: "admin" },
    { approvedAt: "2026-12-02T00:00:00Z" },
    { companyMoneyTransactionId: "main-record" },
    { createdById: "other-user" },
    { type: "REMOVE" },
    { balance: "999999.00" },
  ])
    assert.equal(
      subCompanyMoneyInputSchema.safeParse({ ...input, ...extra }).success,
      false,
    );
});

test("every mutation requires a UUID request identity", () => {
  for (const schema of [
    subCompanyMoneyInputSchema,
    subCompanyMoneyUpdateSchema,
    subCompanyMoneyDeleteSchema,
    subCompanyMoneyApproveSchema,
  ]) {
    const fields =
      schema === subCompanyMoneyInputSchema ||
      schema === subCompanyMoneyUpdateSchema
        ? input
        : { requestId };
    const body = {
      ...fields,
      ...(schema === subCompanyMoneyInputSchema ? {} : { expectedVersion: 1 }),
    };
    assert.equal(schema.safeParse(body).success, true);
    assert.equal(schema.safeParse({ ...body, requestId: "" }).success, false);
    assert.equal(
      schema.safeParse({ ...body, requestId: "not-a-uuid" }).success,
      false,
    );
  }
});

test("edit, delete, and approval require a positive exact record version", () => {
  for (const expectedVersion of [undefined, 0, -1, 1.5, "1", 2147483648]) {
    assert.equal(
      subCompanyMoneyUpdateSchema.safeParse({ ...input, expectedVersion })
        .success,
      false,
    );
    assert.equal(
      subCompanyMoneyDeleteSchema.safeParse({ requestId, expectedVersion })
        .success,
      false,
    );
    assert.equal(
      subCompanyMoneyApproveSchema.safeParse({ requestId, expectedVersion })
        .success,
      false,
    );
  }
  assert.equal(
    subCompanyMoneyUpdateSchema.safeParse({ ...input, expectedVersion: 1 })
      .success,
    true,
  );
});

test("approval accepts only request identity and the confirmed version", () => {
  for (const extra of [
    { amount: "0.01" },
    { date: "2026-12-01" },
    { status: "APPROVED" },
    { approvedById: "other-user" },
    { companyMoneyTransactionId: "forged-main-record" },
  ])
    assert.equal(
      subCompanyMoneyApproveSchema.safeParse({
        requestId,
        expectedVersion: 1,
        ...extra,
      }).success,
      false,
    );
});

test("cash dates must be real calendar dates", () => {
  assert.equal(
    subCompanyMoneyInputSchema.safeParse({ ...input, date: "2024-02-29" })
      .success,
    true,
  );
  for (const date of [
    "2026-02-29",
    "2026-04-31",
    "0000-01-01",
    "2026-12-02T00:00:00Z",
  ])
    assert.equal(
      subCompanyMoneyInputSchema.safeParse({ ...input, date }).success,
      false,
    );
});

test("history filters are bounded and cannot supply an account or actor scope", () => {
  assert.deepEqual(
    subCompanyMoneyListSchema.parse({
      search: "  cash  ",
      page: "2",
      pageSize: "10",
      status: "PENDING",
      from: "2026-12-01",
      to: "2026-12-02",
    }),
    {
      search: "cash",
      page: 2,
      pageSize: 10,
      status: "PENDING",
      from: "2026-12-01",
      to: "2026-12-02",
    },
  );
  for (const fields of [
    { actorId: "another-user" },
    { status: "REJECTED" },
    { page: 0 },
    { pageSize: 101 },
    { search: "x".repeat(201) },
    { from: "2026-12-02", to: "2026-12-01" },
  ])
    assert.equal(subCompanyMoneyListSchema.safeParse(fields).success, false);
});

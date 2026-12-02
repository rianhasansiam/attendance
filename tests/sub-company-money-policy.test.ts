import assert from "node:assert/strict";
import { test } from "node:test";
import { DomainError } from "../src/lib/errors";
import {
  authorizeSubCompanyMoney,
  canAccessSubCompanyMoney,
} from "../src/modules/sub-company-money/permissions";

for (const role of [
  "SUPER_ADMIN",
  "ADMIN",
  "EMPLOYEE",
  "MANAGE_DRIVER",
] as const) {
  test(`the active designated account can access Sub company Money as ${role}`, () => {
    const actor = {
      id: "designated-user",
      role,
      email: "sayed@gmail.com",
      status: "ACTIVE",
    };
    assert.equal(canAccessSubCompanyMoney(actor), true);
    assert.doesNotThrow(() => authorizeSubCompanyMoney(actor));
  });
  test(`ordinary ${role} access follows the explicit super-administrator rule`, () => {
    const actor = {
      id: "ordinary-user",
      role,
      email: "ordinary@example.test",
      status: "ACTIVE",
    };
    assert.equal(canAccessSubCompanyMoney(actor), role === "SUPER_ADMIN");
    if (role !== "SUPER_ADMIN")
      assert.throws(
        () => authorizeSubCompanyMoney(actor),
        (error: unknown) =>
          error instanceof DomainError &&
          error.code === "FORBIDDEN" &&
          error.status === 403,
      );
  });
}

for (const status of ["INACTIVE", "SUSPENDED"]) {
  for (const actor of [
    { role: "SUPER_ADMIN", email: "admin@example.test" },
    { role: "EMPLOYEE", email: "sayed@gmail.com" },
  ]) {
    test(`${status} disables access for ${actor.email}`, () => {
      assert.equal(canAccessSubCompanyMoney({ ...actor, status }), false);
    });
  }
}

test("the designated email matches normalization without accepting aliases or suffixes", () => {
  assert.equal(
    canAccessSubCompanyMoney({
      role: "EMPLOYEE",
      email: "  Sayed@GMAIL.COM  ",
      status: "ACTIVE",
    }),
    true,
  );
  for (const email of [
    "sayed+payroll@gmail.com",
    "sayed@gmail.com.example.test",
    "other-sayed@gmail.com",
    "sayed@googlemail.com",
    null,
    undefined,
  ])
    assert.equal(
      canAccessSubCompanyMoney({ role: "ADMIN", email, status: "ACTIVE" }),
      false,
    );
});

test("authorization requires an authenticated actor identity", () => {
  assert.throws(
    () =>
      authorizeSubCompanyMoney({
        id: "",
        role: "SUPER_ADMIN",
        status: "ACTIVE",
      }),
    (error: unknown) =>
      error instanceof DomainError && error.code === "FORBIDDEN",
  );
});

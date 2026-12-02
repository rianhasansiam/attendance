import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { db } from "../src/lib/db";
import { DomainError } from "../src/lib/errors";
import {
  saveAssignment,
  saveOffice,
  saveShift,
} from "../src/modules/management/catalog";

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
const integration = database ? test : test.skip;
after(async () => {
  if (database) await db.$disconnect();
});

async function fixture() {
  const key = randomUUID();
  const actor = await db.user.create({
    data: {
      name: "Schedule administrator",
      email: `${key}-admin@example.test`,
      role: "SUPER_ADMIN",
    },
  });
  const office = await db.office.create({
    data: {
      name: `Schedule office ${key}`,
      address: "Disposable test fixture",
      latitude: 0,
      longitude: 0,
      timezone: "UTC",
    },
  });
  const otherOffice = await db.office.create({
    data: {
      name: `Other schedule office ${key}`,
      address: "Disposable test fixture",
      latitude: 0,
      longitude: 0,
      timezone: "UTC",
    },
  });
  const employee = await db.employee.create({
    data: {
      employeeCode: `SHIFT-${key}`,
      office: { connect: { id: office.id } },
      user: {
        create: {
          name: "Schedule employee",
          email: `${key}-employee@example.test`,
        },
      },
    },
  });
  const shift = await saveShift(actor, {
    name: `Office schedule ${key}`,
    startTime: "09:00",
    endTime: "17:30",
    officeId: office.id,
    unpaidBreakMinutes: 60,
    halfDayThreshold: 240,
    graceMinutes: 5,
    timezone: "Asia/Dhaka",
  });
  return { actor, office, otherOffice, employee, shift };
}

integration(
  "office-bound shifts use the office timezone and partial edits preserve their work policy",
  async () => {
    const f = await fixture();
    assert.equal(f.shift.timezone, "UTC");
    const renamed = await saveShift(
      f.actor,
      { name: "Renamed office schedule" },
      f.shift.id,
    );
    assert.equal(renamed.officeId, f.office.id);
    assert.equal(renamed.unpaidBreakMinutes, 60);
    assert.equal(renamed.startTime, "09:00");
    assert.equal(renamed.endTime, "17:30");
    assert.equal(renamed.halfDayThreshold, 240);
    assert.equal(renamed.timezone, "UTC");
  },
);

integration(
  "office timezone changes follow bound schedules while recorded attendance retains its timezone",
  async () => {
    const f = await fixture();
    const otherShift = await db.shift.create({
      data: {
        name: `Unrelated shift ${randomUUID()}`,
        startTime: "09:00",
        endTime: "17:30",
        unpaidBreakMinutes: 60,
        officeId: f.otherOffice.id,
        timezone: "UTC",
      },
    });
    const sharedShift = await db.shift.create({
      data: {
        name: `Shared shift ${randomUUID()}`,
        startTime: "09:00",
        endTime: "17:30",
        unpaidBreakMinutes: 60,
        timezone: "UTC",
      },
    });
    const attendance = await db.attendance.create({
      data: {
        employeeId: f.employee.id,
        officeId: f.office.id,
        shiftId: f.shift.id,
        attendanceDate: new Date("2026-11-12Z"),
        scheduledStartAt: new Date("2026-11-12T09:00Z"),
        scheduledEndAt: new Date("2026-11-12T17:30Z"),
        checkInAt: new Date("2026-11-12T09:00Z"),
        status: "PRESENT",
        ruleVersion: 2,
        requiredWorkMinutes: 450,
        unpaidBreakMinutes: 60,
        halfDayThresholdMinutes: 240,
        shiftTimezone: "UTC",
      },
    });
    await saveOffice(f.actor, { timezone: "Asia/Dhaka" }, f.office.id);
    const [bound, unrelated, shared, recorded] = await Promise.all([
      db.shift.findUniqueOrThrow({ where: { id: f.shift.id } }),
      db.shift.findUniqueOrThrow({ where: { id: otherShift.id } }),
      db.shift.findUniqueOrThrow({ where: { id: sharedShift.id } }),
      db.attendance.findUniqueOrThrow({ where: { id: attendance.id } }),
    ]);
    assert.equal(bound.timezone, "Asia/Dhaka");
    assert.equal(unrelated.timezone, "UTC");
    assert.equal(shared.timezone, "UTC");
    assert.equal(recorded.shiftTimezone, "UTC");
    assert.equal(
      recorded.scheduledStartAt!.toISOString(),
      "2026-11-12T09:00:00.000Z",
    );
    assert.equal(recorded.requiredWorkMinutes, 450);
    assert.equal(recorded.unpaidBreakMinutes, 60);
  },
);

integration(
  "assignment creation refuses an office-bound shift belonging to another office",
  async () => {
    const f = await fixture();
    const otherShift = await db.shift.create({
      data: {
        name: `Other office shift ${randomUUID()}`,
        startTime: "09:00",
        endTime: "17:30",
        unpaidBreakMinutes: 60,
        officeId: f.otherOffice.id,
      },
    });
    await assert.rejects(
      saveAssignment(f.actor, {
        employeeId: f.employee.id,
        shiftId: otherShift.id,
        startDate: "2026-11-01",
      }),
      (error: unknown) =>
        error instanceof DomainError && error.code === "SHIFT_OFFICE_MISMATCH",
    );
    assert.equal(
      await db.employeeShift.count({ where: { employeeId: f.employee.id } }),
      0,
    );
  },
);

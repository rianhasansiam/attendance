import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Client } from "pg";

const database = process.env.TEST_DATABASE_URL;

test(
  "working-hours migration preserves legacy approvals and constrains new policy snapshots",
  { skip: !database },
  async () => {
    const url = new URL(database!);
    assert.ok(
      ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) &&
        url.pathname.includes("test"),
      "Migration rehearsal requires disposable local PostgreSQL.",
    );
    const client = new Client({ connectionString: database });
    const schema = `working_hours_${randomUUID().replaceAll("-", "")}`;
    const directory = new URL("../prisma/migrations/", import.meta.url);
    const target = "20261202100000_office_working_hours";
    await client.connect();
    try {
      await client.query("BEGIN");
      await client.query(`CREATE SCHEMA "${schema}"`);
      await client.query(`SET LOCAL search_path TO "${schema}"`);
      for (const name of (await readdir(directory))
        .filter((name) => /^\d/.test(name) && name < target)
        .sort()) {
        const sql = await readFile(
          new URL(`${name}/migration.sql`, directory),
          "utf8",
        );
        await client.query(sql.replace(/^(?:BEGIN|COMMIT);[^\S\r\n]*$/gm, ""));
      }
      await client.query(`
      INSERT INTO "User" (id,name,email,"updatedAt") VALUES ('employee','Historical employee','legacy@example.test',NOW()),('reviewer','Reviewer','reviewer@example.test',NOW());
      INSERT INTO "Office" (id,name,address,latitude,longitude,"updatedAt") VALUES ('office','Historical office','Test fixture',0,0,NOW());
      INSERT INTO "Shift" (id,name,"startTime","endTime","updatedAt") VALUES ('shift','Historical day','08:30','17:00',NOW());
      INSERT INTO "Employee" (id,"userId","employeeCode","officeId","updatedAt") VALUES ('employee','employee','HIST-1','office',NOW());
      INSERT INTO "Attendance" (id,"employeeId","officeId","shiftId","attendanceDate",status,"checkInAt","checkOutAt","scheduledEndAt","overtimeMinutes","workedMinutes","updatedAt") VALUES
        ('known','employee','office','shift','2026-11-12','PRESENT','2026-11-12 08:30','2026-11-12 18:00','2026-11-12 17:00',60,570,NOW()),
        ('unknown','employee','office','shift','2026-11-13','PRESENT','2026-11-13 08:30','2026-11-13 18:15',NULL,NULL,585,NOW());
      INSERT INTO "OvertimeRequest" (id,"attendanceId","checkInAt","scheduledEndAt","checkOutAt","requestedMinutes",reason,status,"reviewedById","reviewedAt","updatedAt") VALUES
        ('legacy-request','known','2026-11-12 08:30','2026-11-12 17:00','2026-11-12 18:00',60,'Completed important legacy work','APPROVED','reviewer',NOW(),NOW());
    `);
      const before = (
        await client.query(
          'SELECT id,row_to_json(a) AS record FROM "Attendance" a ORDER BY id',
        )
      ).rows;
      const beforeApproval = (
        await client.query(
          "SELECT row_to_json(r) AS record FROM \"OvertimeRequest\" r WHERE id='legacy-request'",
        )
      ).rows[0].record;
      await client.query(
        await readFile(new URL(`${target}/migration.sql`, directory), "utf8"),
      );
      const after = (
        await client.query(
          'SELECT id,row_to_json(a) AS record FROM "Attendance" a ORDER BY id',
        )
      ).rows;
      for (let i = 0; i < before.length; i++) {
        for (const [key, value] of Object.entries(before[i].record))
          assert.deepEqual(after[i].record[key], value);
        assert.equal(after[i].record.ruleVersion, 1);
        assert.equal(after[i].record.requiredWorkMinutes, null);
        assert.equal(after[i].record.unpaidBreakMinutes, null);
        assert.equal(after[i].record.shiftTimezone, null);
      }
      const legacy = (
        await client.query(
          "SELECT row_to_json(r) AS record FROM \"OvertimeRequest\" r WHERE id='legacy-request'",
        )
      ).rows[0].record;
      for (const [key, value] of Object.entries(beforeApproval))
        assert.deepEqual(legacy[key], value);
      assert.equal(legacy.ruleVersion, 1);
      assert.equal(legacy.requestedMinutes, 60);
      assert.equal(legacy.requiredWorkMinutes, null);
      assert.equal(
        (
          await client.query(
            'SELECT "unpaidBreakMinutes" FROM "Shift" WHERE id=\'shift\'',
          )
        ).rows[0].unpaidBreakMinutes,
        0,
      );
      await client.query(
        `INSERT INTO "Shift" (id,name,"startTime","endTime","officeId","updatedAt") VALUES ('new-shift','New day','08:30','17:30','office',NOW())`,
      );
      assert.equal(
        (
          await client.query(
            'SELECT "unpaidBreakMinutes" FROM "Shift" WHERE id=\'new-shift\'',
          )
        ).rows[0].unpaidBreakMinutes,
        30,
      );
      for (const invalidBreak of [-1, 540, 541]) {
        await client.query("SAVEPOINT invalid_break");
        await assert.rejects(
          client.query(
            'UPDATE "Shift" SET "unpaidBreakMinutes"=$1 WHERE id=\'new-shift\'',
            [invalidBreak],
          ),
          { code: "23514" },
        );
        await client.query("ROLLBACK TO SAVEPOINT invalid_break");
      }
      const insertAttendance = `INSERT INTO "Attendance" (id,"employeeId","officeId","shiftId","attendanceDate",status,"checkInAt","checkOutAt","scheduledStartAt","scheduledEndAt","ruleVersion","requiredWorkMinutes","unpaidBreakMinutes","halfDayThresholdMinutes","shiftTimezone","workedMinutes","updatedAt") VALUES ($1,'employee','office','new-shift','2026-11-14','PRESENT','2026-11-14 08:30','2026-11-14 18:31','2026-11-14 08:30','2026-11-14 17:30',2,$2,$3,$4,$5,571,NOW())`;
      for (const snapshots of [
        [null, 30, 240, "UTC"],
        [510, null, 240, "UTC"],
        [510, 30, null, "UTC"],
        [510, 30, 240, null],
        [510, 30, 511, "UTC"],
        [509, 30, 240, "UTC"],
      ] as const) {
        await client.query("SAVEPOINT invalid_policy");
        await assert.rejects(
          client.query(insertAttendance, [randomUUID(), ...snapshots]),
          { code: "23514" },
        );
        await client.query("ROLLBACK TO SAVEPOINT invalid_policy");
      }
      await client.query(insertAttendance, [
        "new-attendance",
        510,
        30,
        240,
        "UTC",
      ]);
      const insertRequest = `INSERT INTO "OvertimeRequest" (id,"attendanceId","checkInAt","scheduledEndAt","checkOutAt","requestedMinutes",reason,"ruleVersion","requiredWorkMinutes","unpaidBreakMinutes","updatedAt") VALUES ($1,'new-attendance','2026-11-14 08:30','2026-11-14 17:30',$2,$3,'Completed important new work',2,$4,$5,NOW())`;
      for (const [end, minutes, regular, unpaidBreak] of [
        ["2026-11-14 18:30", 60, 510, 30],
        ["2026-11-14 18:31", 62, 510, 30],
        ["2026-11-14 18:31", 61, null, 30],
        ["2026-11-14 18:31", 61, 510, null],
        ["2026-11-14 18:31", 61, 600, 30],
      ] as const) {
        await client.query("SAVEPOINT invalid_request");
        await assert.rejects(
          client.query(insertRequest, [
            randomUUID(),
            end,
            minutes,
            regular,
            unpaidBreak,
          ]),
          { code: "23514" },
        );
        await client.query("ROLLBACK TO SAVEPOINT invalid_request");
      }
      await client.query(insertRequest, [
        "new-request",
        "2026-11-14 18:31",
        61,
        510,
        30,
      ]);
      const current = (
        await client.query(
          'SELECT "ruleVersion","requestedMinutes","requiredWorkMinutes","unpaidBreakMinutes" FROM "OvertimeRequest" WHERE id=\'new-request\'',
        )
      ).rows[0];
      assert.deepEqual(current, {
        ruleVersion: 2,
        requestedMinutes: 61,
        requiredWorkMinutes: 510,
        unpaidBreakMinutes: 30,
      });
    } finally {
      await client.query("ROLLBACK");
      await client.end();
    }
  },
);

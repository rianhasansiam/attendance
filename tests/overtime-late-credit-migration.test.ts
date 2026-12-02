import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { test } from "node:test";
import { Client } from "pg";

const database = process.env.TEST_DATABASE_URL;
test(
  "late-credit migration preserves completed facts and decisions while enforcing approved credit provenance",
  { skip: !database },
  async () => {
    const url = new URL(database!);
    assert.ok(
      ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) &&
        url.pathname.includes("test"),
      "Migration rehearsal requires disposable local PostgreSQL.",
    );
    const client = new Client({ connectionString: database });
    const schema = `late_credit_migration_${randomUUID().replaceAll("-", "")}`;
    const directory = new URL("../prisma/migrations/", import.meta.url);
    const target = "20261202120000_late_approval_credit";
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
        INSERT INTO "User" (id,name,email,role,"updatedAt") VALUES
          ('employee','Historical employee','employee@example.test','EMPLOYEE',NOW()),
          ('reviewer','Reviewer','reviewer@example.test','SUPER_ADMIN',NOW());
        INSERT INTO "Office" (id,name,address,latitude,longitude,"updatedAt")
          VALUES ('office','Historical office','Test fixture',0,0,NOW());
        INSERT INTO "Shift" (id,name,"startTime","endTime","graceMinutes","unpaidBreakMinutes","updatedAt")
          VALUES ('shift','Day','08:30','17:30',15,30,NOW());
        INSERT INTO "Employee" (id,"userId","employeeCode","officeId","updatedAt")
          VALUES ('employee','employee','HIST-1','office',NOW());
        INSERT INTO "Attendance" (id,"employeeId","officeId","shiftId","attendanceDate",status,"checkInAt","checkOutAt","scheduledStartAt","scheduledEndAt","ruleVersion","workedMinutes","overtimeMinutes","updatedAt")
          VALUES ('legacy','employee','office','shift','2026-11-12','PRESENT','2026-11-12 08:30','2026-11-12 18:45','2026-11-12 08:30','2026-11-12 17:30',1,615,75,NOW());
        INSERT INTO "OvertimeRequest" (id,"attendanceId","checkInAt","scheduledEndAt","checkOutAt","requestedMinutes","ruleVersion",reason,status,"reviewedById","reviewedAt","updatedAt")
          VALUES ('legacy-request','legacy','2026-11-12 08:30','2026-11-12 17:30','2026-11-12 18:45',75,1,'Completed historical work','APPROVED','reviewer',NOW(),NOW());
        INSERT INTO "Attendance" (id,"employeeId","officeId","shiftId","attendanceDate",status,"checkInAt","checkOutAt","scheduledStartAt","scheduledEndAt","ruleVersion","requiredWorkMinutes","unpaidBreakMinutes","halfDayThresholdMinutes","shiftTimezone","lateMinutes","workedMinutes","overtimeMinutes","updatedAt")
          VALUES ('new','employee','office','shift','2026-11-13','LATE','2026-11-13 09:10','2026-11-13 18:45','2026-11-13 08:30','2026-11-13 17:30',2,510,30,240,'UTC',40,545,35,NOW());
      `);
      const beforeAttendance = await client.query(
        'SELECT row_to_json(a) AS record FROM "Attendance" a ORDER BY id',
      );
      const beforeRequest = await client.query(
        'SELECT row_to_json(r) AS record FROM "OvertimeRequest" r ORDER BY id',
      );
      await client.query(
        await readFile(new URL(`${target}/migration.sql`, directory), "utf8"),
      );
      assert.deepEqual(
        (
          await client.query(
            'SELECT row_to_json(a) AS record FROM "Attendance" a ORDER BY id',
          )
        ).rows,
        beforeAttendance.rows,
      );
      const retained = (
        await client.query(
          "SELECT row_to_json(r) AS record FROM \"OvertimeRequest\" r WHERE id='legacy-request'",
        )
      ).rows[0].record;
      assert.equal(retained.creditedStartAt, null);
      delete retained.creditedStartAt;
      assert.deepEqual(retained, beforeRequest.rows[0].record);
      assert.equal(
        (
          await client.query(
            'SELECT "graceMinutes" FROM "Shift" WHERE id=\'shift\'',
          )
        ).rows[0].graceMinutes,
        5,
      );

      const insert = `INSERT INTO "OvertimeRequest" (id,"attendanceId","checkInAt","scheduledEndAt","checkOutAt","requestedMinutes","ruleVersion","requiredWorkMinutes","unpaidBreakMinutes","creditedStartAt",reason,"updatedAt") VALUES ($1,'new','2026-11-13 09:10','2026-11-13 17:30','2026-11-13 18:45',75,2,510,30,$2,'Completed important work',NOW())`;
      async function rejectedCredit(id: string, start = "2026-11-13 08:30") {
        await client.query("SAVEPOINT invalid_credit");
        await assert.rejects(client.query(insert, [id, start]), {
          code: "23514",
        });
        await client.query("ROLLBACK TO SAVEPOINT invalid_credit");
      }
      await rejectedCredit("no-late-approval");
      await client.query(`INSERT INTO "LateApprovalRequest" (id,"attendanceId","checkInAt","scheduledStartAt","lateMinutes",reason)
        VALUES ('late','new','2026-11-13 09:10','2026-11-13 08:30',40,'Transport disruption delayed arrival');`);
      await rejectedCredit("pending-late-approval");
      await client.query(
        `UPDATE "LateApprovalRequest" SET status='APPROVED',"reviewedById"='reviewer',"reviewedAt"=NOW() WHERE id='late'`,
      );
      await rejectedCredit("wrong-credit-start", "2026-11-13 08:29");
      await client.query(insert, ["credited-request", "2026-11-13 08:30"]);
      const credited = (
        await client.query(
          'SELECT status,"requestedMinutes","creditedStartAt" FROM "OvertimeRequest" WHERE id=\'credited-request\'',
        )
      ).rows[0];
      assert.equal(credited.status, "PENDING");
      assert.equal(credited.requestedMinutes, 75);
      assert.ok(credited.creditedStartAt);
      assert.equal(
        (
          await client.query(
            'SELECT count(*)::int AS count FROM "OvertimeRequest"',
          )
        ).rows[0].count,
        2,
      );
    } finally {
      await client.query("ROLLBACK");
      await client.end();
    }
  },
);

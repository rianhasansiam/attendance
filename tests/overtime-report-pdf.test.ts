import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { after, before, beforeEach, mock, test } from "node:test";
import { attendanceOutcome } from "../src/modules/attendance/outcome";
import type { ReportRecord } from "../src/modules/reports/service";
import type { PdfReport } from "../src/modules/reports/pdf";

const now = new Date("2026-11-13T00:00:00Z");
function fixture(): ReportRecord {
  const shift = {
    id: "shift",
    name: "Current shift",
    officeId: null,
    startTime: "09:00",
    endTime: "17:30",
    timezone: "UTC",
    graceMinutes: 5,
    halfDayThreshold: 240,
    unpaidBreakMinutes: 60,
    active: true,
  };
  const office = {
    id: "office",
    name: "Office",
    timezone: "UTC",
    weekendDays: [],
  };
  const record = {
    id: "attendance",
    attendanceDate: new Date("2026-11-12T00:00:00Z"),
    checkInAt: new Date("2026-11-12T09:00:00Z"),
    checkOutAt: new Date("2026-11-12T17:00:00Z"),
    scheduledStartAt: new Date("2026-11-12T09:00:00Z"),
    scheduledEndAt: new Date("2026-11-12T17:30:00Z"),
    ruleVersion: 2,
    requiredWorkMinutes: 450,
    unpaidBreakMinutes: 60,
    halfDayThresholdMinutes: 240,
    shiftTimezone: "Asia/Dhaka",
    lateMinutes: 6,
    lateReason: "Traffic delay reviewed by the administrator.",
    workedMinutes: 420,
    overtimeMinutes: 0,
    status: "LATE" as const,
    lateApproval: {
      status: "APPROVED" as const,
      checkInAt: new Date("2026-11-12T09:00:00Z"),
      lateMinutes: 6,
    },
    overtimeRequest: null,
    shift,
  };
  return {
    ...record,
    ...attendanceOutcome(record, now),
    employee: {
      id: "employee",
      employeeCode: "EMP-1",
      userId: "user",
      departmentId: null,
      officeId: office.id,
      joinedAt: new Date("2020-01-01Z"),
      user: {
        id: "user",
        name: "Employee",
        email: "employee@example.test",
        status: "ACTIVE",
      },
      office,
      department: null,
    },
    office,
    derived: false,
  };
}
const render = mock.fn(async (report: PdfReport) => {
  void report;
  return new TextEncoder().encode("%PDF-1.7\nfixture");
});
let attendanceReportPdf: typeof import("../src/modules/reports/attendance-pdf").attendanceReportPdf;
before(async () => {
  const projectRequire = createRequire(`${process.cwd()}/package.json`);
  const intlRequire = createRequire(projectRequire.resolve("next-intl"));
  const { createTranslator } = await import(
    intlRequire.resolve("use-intl/core")
  );
  mock.module("next-intl", { namedExports: { createTranslator } });
  mock.module("../src/modules/reports/pdf.ts", {
    namedExports: { createReportPdf: render },
  });
  ({ attendanceReportPdf } =
    await import("../src/modules/reports/attendance-pdf"));
});
beforeEach(() => render.mock.resetCalls());
after(() => mock.restoreAll());

for (const locale of ["en", "zh-CN"] as const) {
  test(`${locale} attendance PDF separates approved credit from dynamic shortage and lateness deductions`, async () => {
    const response = await attendanceReportPdf(
      [fixture()],
      {
        from: "2026-11-12",
        to: "2026-11-12",
        format: "pdf",
        page: 1,
        pageSize: 25,
      },
      now,
      locale,
    );
    assert.equal(response.headers.get("Content-Type"), "application/pdf");
    assert.equal(render.mock.callCount(), 1);
    const report = render.mock.calls[0].arguments[0];
    assert.equal(report.locale, locale);
    assert.match(report.summary[2].value, /-1/);
    // The immutable timezone wins over a later change to the live shift's UTC timezone.
    assert.match(report.rows[0][3], /15:00/);
    assert.match(report.rows[0][4], /23:00/);
    assert.match(report.rows[0][5], /7/);
    assert.match(report.rows[0][5], /30/);
    assert.match(report.rows[0][6], /-1/);
    assert.equal(report.rows[0][7], "6");
    assert.match(
      report.rows[0][8],
      locale === "en" ? /Excused late/ : /迟到已获批准/,
    );
    assert.ok(report.footerNote);
    assert.match(
      report.footerNote,
      locale === "en" ? /captured required regular work/ : /保存的正常工作目标/,
    );
  });
}

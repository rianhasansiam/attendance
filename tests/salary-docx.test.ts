import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import type { SalaryCalculationDTO } from "../src/modules/salary/contracts";
import {
  SALARY_DOCX_MIME,
  salaryStatementDocx,
  salaryStatementFilename,
} from "../src/modules/salary/docx";

type ZipArchive = {
  files: Record<string, unknown>;
  file(name: string): { async(type: "string"): Promise<string> } | null;
};

// Read the generated OOXML with docx's existing ZIP dependency.
const projectRequire = createRequire(`${process.cwd()}/package.json`);
const docxRequire = createRequire(projectRequire.resolve("docx"));
const zip = docxRequire("jszip") as {
  loadAsync(bytes: Buffer): Promise<ZipArchive>;
};

function fixture(): SalaryCalculationDTO {
  const attendance = Array.from({ length: 30 }, (_, index) => {
    const date = `2026-11-${String(index + 1).padStart(2, "0")}`;
    return {
      id: `attendance-${index}`,
      date,
      checkInAt: `${date}T03:00:00.000Z`,
      checkOutAt: `${date}T11:00:00.000Z`,
      workedMinutes: 480,
      requestedOvertimeMinutes: 3,
      approvedOvertimeMinutes: 3,
      overtimeRequestStatus: "APPROVED" as const,
      overtimeApprovalMatchesAttendance: true,
      payableOvertimeMinutes: 3,
      status: "PRESENT",
      actualStatus: "PRESENT",
      lateMinutes: 0,
      effectiveLateMinutes: 0,
      isExcusedLate: false,
      lateApprovalStatus: null,
      incomplete: false,
      derived: false,
      timezone: "Asia/Dhaka",
    };
  });
  return {
    employee: {
      id: "employee-1",
      employeeCode: "XHYD-001",
      name: "Rian Hasan",
      email: "employee@example.test",
      department: "Engineering",
      designation: "Software Engineer",
      officeName: "Dhaka office",
    },
    period: "2026-11",
    from: "2026-11-01",
    to: "2026-11-30",
    generatedAt: "2026-12-01T03:15:00.000Z",
    timezone: "Asia/Dhaka",
    currency: "BDT",
    monthlyBaseSalary: "18000.00",
    dailyRate: "692.31",
    salaryDivisor: 26,
    calendarDays: 30,
    weekendDays: 8,
    payableDays: 22,
    weekendDates: [
      "2026-11-06",
      "2026-11-07",
      "2026-11-13",
      "2026-11-14",
      "2026-11-20",
      "2026-11-21",
      "2026-11-27",
      "2026-11-28",
    ],
    configuredWeekendDays: [5, 6],
    baseSalary: "15230.77",
    overtimeHourlyRate: "150.00",
    payableOvertimeMinutes: 90,
    overtimeEarnings: "225.00",
    totalSalary: "15455.77",
    ongoing: false,
    settings: {
      id: "setting-1",
      effectiveMonth: "2026-11",
      revision: 1,
      baseSalary: "18000.00",
      overtimeHourlyRate: "150.00",
      createdAt: "2026-10-01T00:00:00.000Z",
      createdBy: null,
    },
    attendance,
    summary: {
      workedMinutes: 14400,
      payableOvertimeMinutes: 90,
      records: 30,
      unknownOvertimeRecords: 0,
      statusCounts: { PRESENT: 30 },
    },
    token: "server-owned-preview-token",
  };
}

async function statement(data = fixture()) {
  const bytes = await salaryStatementDocx(data, { logo: null });
  assert.equal(bytes.subarray(0, 2).toString("ascii"), "PK");
  const archive = await zip.loadAsync(bytes);
  const document = archive.file("word/document.xml");
  assert.ok(document, "A salary download must be an editable Word document");
  const xml = await document.async("string");
  const text = [...xml.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)]
    .map((match) =>
      match[1]
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&amp;/g, "&"),
    )
    .join(" ")
    .replace(/\s+/g, " ");
  return { archive, xml, text };
}

test("salary Word statement preserves the complete calculation and acknowledgment", async () => {
  const { text } = await statement();
  assert.equal(
    SALARY_DOCX_MIME,
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  );
  for (const value of [
    "Rian Hasan",
    "XHYD-001",
    "Engineering",
    "Software Engineer",
    "Dhaka office",
    "November 2026",
    "01 Nov 2026",
    "30 Nov 2026",
    "Asia/Dhaka",
    "BDT 18,000.00",
    "BDT 15,230.77",
    "BDT 150.00",
    "BDT 225.00",
    "BDT 15,455.77",
    "1h 30m",
    "Friday",
    "Saturday",
  ])
    assert.ok(text.includes(value), `Statement is missing ${value}`);
  assert.match(text, /30.*8.*22.*payable days/i);
  assert.match(text, /Range base.*18,000\.00.*26.*22.*15,230\.77/i);
  assert.match(text, /Overtime: 1h 30m.*150\.00.*hour.*225\.00/i);
  assert.match(text, /Acknowledg(e)?ment/i);
  assert.match(text, /Employee.*Signature/i);
  assert.match(text, /Prepared by.*Signature.*Name.*Date/i);
  assert.match(text, /does not record payment or approval/i);
  assert.doesNotMatch(text, /server-owned-preview-token/);
});

test("a full month includes a detailed attendance appendix", async () => {
  const { xml, text } = await statement();
  assert.equal((xml.match(/<w:pageBreakBefore\b/g) ?? []).length, 1);
  assert.doesNotMatch(xml, /<w:br\b/);
  assert.match(xml, /<w:tblHeader\b/);
  assert.match(text, /Attendance details/i);
  assert.match(text, /Daily attendance records/i);
  assert.match(text, /Check-in/);
  assert.match(text, /Check-out/);
  assert.match(text, /01 Nov/);
  assert.match(text, /17:00/);
  assert.match(text, /statuses PRESENT: 30/);
  assert.match(text, /30 records/);
  assert.match(text, /240h 0m/);
  assert.match(text, /1h 30m/);
});

test("negative payable overtime retains signed amounts and explains the deduction", async () => {
  const data = fixture();
  data.payableOvertimeMinutes = -90;
  data.summary.payableOvertimeMinutes = -90;
  data.overtimeEarnings = "-225.00";
  data.totalSalary = "15005.77";
  const { text } = await statement(data);
  assert.match(text, /[-−]1h 30m/);
  assert.ok(text.includes("-BDT 225.00"));
  assert.ok(text.includes("BDT 15,005.77"));
  assert.match(text, /deductions exceed approved overtime credit/i);
  assert.match(text, /negative payable overtime/i);
});

test("ongoing calculations are identified as provisional", async () => {
  const data = fixture();
  data.ongoing = true;
  const { text } = await statement(data);
  assert.match(text, /provisional/i);
  assert.match(text, /overtime reflects attendance recorded so far/i);
});

test("statement separates approved credit, deductions and outstanding review", async () => {
  const data = fixture();
  data.summary.approvedOvertimeMinutes = 75;
  data.summary.overtimeDeductionMinutes = 30;
  data.summary.pendingOvertimeRecords = 2;
  data.summary.incompleteRecords = 1;
  data.payableOvertimeMinutes = 45;
  data.overtimeEarnings = "112.50";
  data.totalSalary = "15343.27";
  const { text } = await statement(data);
  assert.match(text, /Approved overtime credit 1h 15m/);
  assert.match(text, /Attendance deductions 0h 30m/);
  assert.match(text, /Payable overtime duration 0h 45m/);
  assert.match(text, /Pending overtime requests: 2/);
  assert.match(text, /Missing checkouts: 1/);
  assert.match(text, /more than 60 extra minutes/);
  assert.ok(text.includes("BDT 15,343.27"));
});

test("missing employee metadata and logo still produce a usable empty-period statement", async () => {
  const data = fixture();
  data.employee.name = null;
  data.employee.department = null;
  data.employee.designation = null;
  data.employee.officeName = "";
  data.attendance = [];
  data.payableOvertimeMinutes = 0;
  data.overtimeEarnings = "0.00";
  data.totalSalary = data.baseSalary;
  data.summary = {
    workedMinutes: 0,
    payableOvertimeMinutes: 0,
    records: 0,
    unknownOvertimeRecords: 0,
    statusCounts: {},
  };
  const { archive, text } = await statement(data);
  assert.ok(text.includes("XHYD-001"));
  assert.ok(text.includes("BDT 15,230.77"));
  assert.match(text, /0 records/);
  assert.match(text, /0h 0m/);
  assert.doesNotMatch(text, /\bundefined\b|\bnull\b/);
  assert.ok(
    !Object.keys(archive.files).some((name) => name.startsWith("word/media/")),
  );
});

test("large exact monetary values are not converted to floating point", async () => {
  const data = fixture();
  data.monthlyBaseSalary = "9999999999999999.99";
  data.baseSalary = "8461538461538461.53";
  data.totalSalary = "8461538461538686.53";
  const { text } = await statement(data);
  assert.ok(text.includes("BDT 9,999,999,999,999,999.99"));
  assert.ok(text.includes("BDT 8,461,538,461,538,461.53"));
  assert.ok(text.includes("BDT 8,461,538,461,538,686.53"));
});

test("filename remains a safe DOCX attachment and distinguishes custom ranges", () => {
  assert.equal(
    salaryStatementFilename("XHYD-001", "2026-11", "2026-11-01", "2026-11-30"),
    "salary-statement-XHYD-001-2026-11.docx",
  );
  assert.equal(
    salaryStatementFilename(
      ' ../员工/ABC\r\n". ',
      "2026-11",
      "2026-11-10",
      "2026-11-20",
    ),
    "salary-statement-ABC-2026-11-10-to-2026-11-20.docx",
  );
  assert.equal(
    salaryStatementFilename("员工", "2026-11"),
    "salary-statement-employee-2026-11.docx",
  );
  assert.throws(
    () => salaryStatementFilename("ABC", "2026-13"),
    /payroll month/i,
  );
  assert.throws(
    () => salaryStatementFilename("ABC", "2026-11", "2026-11-10"),
    /date range/i,
  );
  assert.throws(
    () => salaryStatementFilename("ABC", "2026-11", "2026-11-20", "2026-11-10"),
    /date range/i,
  );
  assert.throws(
    () => salaryStatementFilename("ABC", "2026-11", "2026-11-01", "2026-11-31"),
    /date range/i,
  );
});

test("a statement rejects attendance outside its selected inclusive range", async () => {
  for (const date of ["2026-10-31", "2026-12-01"]) {
    const data = fixture();
    data.attendance[0].date = date;
    await assert.rejects(
      salaryStatementDocx(data, { logo: null }),
      /attendance falls outside the selected date range/i,
    );
  }
});

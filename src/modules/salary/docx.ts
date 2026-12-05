import "server-only";

import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  AlignmentType,
  BorderStyle,
  Document,
  Footer,
  HeadingLevel,
  ImageRun,
  PageNumber,
  PageOrientation,
  Paragraph,
  Packer,
  Tab,
  TabStopType,
  Table,
  TableCell,
  TableLayoutType,
  TableRow,
  TextRun,
  VerticalAlign,
  WidthType,
  convertMillimetersToTwip,
  type IParagraphOptions,
} from "docx";
import { formatMoney } from "@/i18n/format-money";
import type { SalaryAttendanceDTO, SalaryCalculationDTO } from "./contracts";

export const SALARY_DOCX_MIME =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

const brand = {
  name: "XianHao Yida Technology Co. Ltd.",
  red: "C30708",
  ink: "000000",
  muted: "66666D",
  line: "D9D9D9",
  shade: "F7F7F8",
};
const pageWidth = convertMillimetersToTwip(210);
const margin = convertMillimetersToTwip(15);
const contentWidth = pageWidth - margin * 2;

type StatementOptions = {
  /** null deliberately omits the existing local company mark. */
  logo?: Buffer | null;
};

function plain(value: string) {
  return value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
}

function text(value: string, options: IParagraphOptions = {}, bold?: boolean) {
  return new Paragraph({
    widowControl: true,
    spacing: { before: 0, after: 60 },
    ...options,
    children: [new TextRun({ text: plain(value), bold })],
  });
}

function duration(minutes: number) {
  const absolute = Math.abs(minutes);
  return `${minutes < 0 ? "−" : ""}${Math.floor(absolute / 60)}h ${absolute % 60}m`;
}

function shortDate(value: string) {
  // Report dates are already office-local calendar dates, not timestamps.
  return new Intl.DateTimeFormat("en-GB", {
    day: "2-digit",
    month: "short",
    timeZone: "UTC",
  }).format(new Date(`${value}T12:00:00.000Z`));
}

function date(value: string) {
  // Report dates are already office-local calendar dates, not timestamps.
  return new Intl.DateTimeFormat("en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(`${value}T12:00:00.000Z`));
}

function time(value: string | null, timezone: string) {
  if (!value) return "—";
  return new Intl.DateTimeFormat("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZone: timezone,
  }).format(new Date(value));
}

function cell(
  value: string,
  width: number,
  {
    right = false,
    bold = false,
    fill,
    size = 20,
    color = brand.ink,
    padding = 55,
    columnSpan,
  }: {
    right?: boolean;
    bold?: boolean;
    fill?: string;
    size?: number;
    color?: string;
    padding?: number;
    columnSpan?: number;
  } = {},
) {
  return new TableCell({
    width: { size: width, type: WidthType.DXA },
    columnSpan,
    verticalAlign: VerticalAlign.CENTER,
    shading: fill ? { fill } : undefined,
    margins: { top: padding, bottom: padding, left: 120, right: 120 },
    children: [
      new Paragraph({
        alignment: right ? AlignmentType.RIGHT : AlignmentType.LEFT,
        spacing: { before: 0, after: 0, line: 240 },
        children: value.split("\n").map(
          (line, index) =>
            new TextRun({
              text: plain(line),
              bold,
              size,
              color,
              break: index ? 1 : undefined,
            }),
        ),
      }),
    ],
  });
}

function table(rows: TableRow[], widths: number[]) {
  const border = { style: BorderStyle.SINGLE, size: 4, color: brand.line };
  return new Table({
    width: { size: contentWidth, type: WidthType.DXA },
    columnWidths: widths,
    layout: TableLayoutType.FIXED,
    borders: {
      top: border,
      bottom: border,
      left: border,
      right: border,
      insideHorizontal: border,
      insideVertical: border,
    },
    rows,
  });
}

function heading(value: string, options: { pageBreakBefore?: boolean } = {}) {
  return text(value, {
    heading: HeadingLevel.HEADING_1,
    keepNext: true,
    pageBreakBefore: options.pageBreakBefore,
    spacing: { before: 150, after: 80 },
  });
}

function metadata(pairs: Array<[string, string | null | undefined]>) {
  return new Paragraph({
    keepNext: true,
    widowControl: true,
    spacing: { after: 60 },
    children: pairs.flatMap(([label, value], index) => [
      ...(index ? [new TextRun({ text: "   ·   " })] : []),
      new TextRun({ text: `${label} `, bold: true }),
      new TextRun({ text: plain(value || "—") }),
    ]),
  });
}

function signatureLine(
  employee: string,
  preparer: string,
  options: { before?: number; bold?: boolean; last?: boolean } = {},
) {
  // Tab stops keep the editable form open and usable without a boxed grid.
  return new Paragraph({
    keepNext: !options.last,
    widowControl: true,
    tabStops: [
      { type: TabStopType.LEFT, position: Math.round(contentWidth * 0.54) },
    ],
    spacing: { before: options.before ?? 0, after: 70 },
    children: [
      new TextRun({ text: employee, bold: options.bold, size: 20 }),
      new TextRun({ children: [new Tab()] }),
      new TextRun({ text: preparer, bold: options.bold, size: 20 }),
    ],
  });
}

function attendanceStatus(row: SalaryAttendanceDTO) {
  if (row.derived) return `${row.status}\nScheduled`;
  if (row.incomplete) return `${row.status}\nMissing checkout`;
  if (row.isExcusedLate) return `${row.status}\nLate excused`;
  if (row.status !== row.actualStatus)
    return `${row.status}\nRecorded ${row.actualStatus}`;
  return row.status;
}

function overtimeRequestLabel(row: SalaryAttendanceDTO) {
  if (!row.overtimeRequestStatus) return "Not requested";
  if (
    row.overtimeRequestStatus === "APPROVED" &&
    !row.overtimeApprovalMatchesAttendance
  )
    return "Outdated";
  return (
    row.overtimeRequestStatus[0] +
    row.overtimeRequestStatus.slice(1).toLowerCase()
  );
}

function statusBreakdown(statusCounts: Record<string, number>) {
  const entries = Object.entries(statusCounts).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  return entries.length
    ? entries.map(([status, count]) => `${status}: ${count}`).join(", ")
    : "None";
}

async function localLogo(options: StatementOptions) {
  if (options.logo !== undefined) return options.logo;
  // A fixed application asset avoids external image requests and arbitrary paths.
  try {
    return await readFile(path.join(process.cwd(), "public/company_logo.jpeg"));
  } catch {
    return null;
  }
}

export function salaryStatementFilename(
  employeeCode: string,
  period: string,
  from?: string,
  to?: string,
) {
  const code =
    employeeCode
      .normalize("NFKC")
      .replace(/[^A-Za-z0-9_-]/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 80) || "employee";
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period))
    throw new Error("Invalid payroll month.");
  let range = "";
  if (from !== undefined || to !== undefined) {
    const validDate = (value: string | undefined): value is string => {
      if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
      const parsed = new Date(`${value}T12:00:00.000Z`);
      return (
        !Number.isNaN(parsed.valueOf()) &&
        parsed.toISOString().slice(0, 10) === value
      );
    };
    if (!validDate(from) || !validDate(to) || from > to)
      throw new Error("Invalid salary date range.");
    if (from !== `${period}-01` || to !== monthEnd(period))
      range = `${from}-to-${to}`;
  }
  return `salary-statement-${code}-${range || period}.docx`;
}

function monthEnd(period: string) {
  const end = new Date(`${period}-01T12:00:00.000Z`);
  end.setUTCMonth(end.getUTCMonth() + 1);
  end.setUTCDate(0);
  return end.toISOString().slice(0, 10);
}

/** One-page salary summary using the same server-owned amounts as the preview. */
export async function salaryStatementDocx(
  data: SalaryCalculationDTO,
  options: StatementOptions = {},
): Promise<Buffer> {
  if (data.attendance.some((row) => row.date < data.from || row.date > data.to))
    throw new Error("Salary attendance falls outside the selected date range.");
  const logo = await localLogo(options);
  const periodLabel = new Intl.DateTimeFormat("en-GB", {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(`${data.period}-01T12:00:00Z`));
  const generated = new Intl.DateTimeFormat("en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZone: data.timezone,
  }).format(new Date(data.generatedAt));
  const rangeLabel = `${date(data.from)} to ${date(data.to)} inclusive`;
  const weekendNames =
    data.configuredWeekendDays
      .map(
        (day) =>
          [
            "Sunday",
            "Monday",
            "Tuesday",
            "Wednesday",
            "Thursday",
            "Friday",
            "Saturday",
          ][day],
      )
      .join(", ") || "None";
  const money = (value: string) => formatMoney(value, data.currency, "en");
  const approvedMinutes =
    data.summary.approvedOvertimeMinutes ??
    data.attendance.reduce(
      (total, row) => total + row.approvedOvertimeMinutes,
      0,
    );
  const deductionMinutes =
    data.summary.overtimeDeductionMinutes ??
    data.attendance.reduce(
      (total, row) =>
        total + row.approvedOvertimeMinutes - row.payableOvertimeMinutes,
      0,
    );
  const pending =
    data.summary.pendingOvertimeRecords ??
    data.attendance.filter((row) => row.overtimeRequestStatus === "PENDING")
      .length;
  const rejected =
    data.summary.rejectedOvertimeRecords ??
    data.attendance.filter((row) => row.overtimeRequestStatus === "REJECTED")
      .length;
  const incomplete =
    data.summary.incompleteRecords ??
    data.attendance.filter((row) => row.incomplete).length;
  const arrivalCredit = data.attendance.reduce(
    (total, row) => total + (row.creditedArrivalMinutes ?? 0),
    0,
  );
  const creditedWork = data.attendance.reduce(
    (total, row) => total + (row.creditedWorkMinutes ?? row.workedMinutes),
    0,
  );
  const attendanceWidth = [1100, 1800, 1200, 1200, 1150, 1150, 850, 850, 905];
  const attendanceHeader = [
    "Date",
    "Status",
    "Check-in",
    "Check-out",
    "Worked",
    "Credited",
    "Late",
    "OT approved",
    "OT payable",
  ];
  const attendanceTableRows = data.attendance.map((row, index) => {
    const fill = index % 2 ? "FBFBFC" : undefined;
    const rowCell = (value: string, width: number, right = false) =>
      cell(value, width, {
        right,
        fill,
        size: 16,
        padding: 42,
      });
    return new TableRow({
      cantSplit: true,
      children: [
        rowCell(shortDate(row.date), attendanceWidth[0]),
        rowCell(attendanceStatus(row), attendanceWidth[1]),
        rowCell(time(row.checkInAt, row.timezone), attendanceWidth[2]),
        rowCell(time(row.checkOutAt, row.timezone), attendanceWidth[3]),
        rowCell(duration(row.workedMinutes), attendanceWidth[4], true),
        rowCell(
          duration(row.creditedWorkMinutes ?? row.workedMinutes),
          attendanceWidth[5],
          true,
        ),
        rowCell(
          `${duration(row.lateMinutes)}${row.isExcusedLate ? "\nExcused" : ""}`,
          attendanceWidth[6],
          true,
        ),
        rowCell(
          `${duration(row.approvedOvertimeMinutes)}\n${overtimeRequestLabel(row)}`,
          attendanceWidth[7],
          true,
        ),
        rowCell(
          `${duration(row.payableOvertimeMinutes)}\n${
            row.payableOvertimeMinutes !== row.approvedOvertimeMinutes
              ? "After deductions"
              : "Net"
          }`,
          attendanceWidth[8],
          true,
        ),
      ],
    });
  });
  const attendanceRows = [
    new TableRow({
      tableHeader: true,
      cantSplit: true,
      children: attendanceHeader.map((label, index) =>
        cell(label, attendanceWidth[index], {
          bold: true,
          fill: brand.shade,
          size: 16,
          padding: 48,
        }),
      ),
    }),
    ...(attendanceTableRows.length
      ? attendanceTableRows
      : [
          new TableRow({
            cantSplit: true,
            children: [
              cell(
                "No attendance records were returned for this date range.",
                attendanceWidth.reduce((total, width) => total + width, 0),
                {
                  size: 17,
                  color: brand.muted,
                  columnSpan: attendanceWidth.length,
                },
              ),
            ],
          }),
        ]),
  ];
  const salaryWidth = [Math.round(contentWidth * 0.56), 0];
  salaryWidth[1] = contentWidth - salaryWidth[0];
  const salaryRow = (label: string, value: string, total = false) =>
    new TableRow({
      cantSplit: true,
      children: [
        cell(label, salaryWidth[0], {
          bold: total,
          fill: total ? "FFF1F1" : undefined,
        }),
        cell(value, salaryWidth[1], {
          right: true,
          bold: total,
          fill: total ? "FFF1F1" : undefined,
          color: total ? brand.red : brand.ink,
          size: total ? 26 : 20,
        }),
      ],
    });
  const attendanceSummaryWidth = [Math.round(contentWidth * 0.43), 0];
  attendanceSummaryWidth[1] = contentWidth - attendanceSummaryWidth[0];
  const attendanceSummaryRow = (label: string, value: string, total = false) =>
    new TableRow({
      cantSplit: true,
      children: [
        cell(label, attendanceSummaryWidth[0], {
          bold: total,
          fill: total ? "FFF1F1" : undefined,
        }),
        cell(value, attendanceSummaryWidth[1], {
          right: true,
          bold: total,
          fill: total ? "FFF1F1" : undefined,
          color: total ? brand.red : brand.ink,
        }),
      ],
    });
  const children: Array<Paragraph | Table> = [];
  if (logo)
    children.push(
      new Paragraph({
        keepNext: true,
        spacing: { after: 50 },
        children: [
          new ImageRun({
            data: logo,
            type: "jpg",
            transformation: { width: 115, height: 22 },
            altText: {
              title: "XHYD",
              description: "XHYD company logo",
              name: "XHYD logo",
            },
          }),
        ],
      }),
    );
  children.push(
    text(brand.name, { keepNext: true, spacing: { after: 60 } }, true),
    text("Employee Salary Statement", {
      heading: HeadingLevel.TITLE,
      keepNext: true,
      spacing: { after: 80 },
    }),
    metadata([["Payroll month", periodLabel]]),
    metadata([["Attendance range", rangeLabel]]),
    new Paragraph({
      keepNext: true,
      spacing: { after: 60 },
      children: [
        new TextRun({
          text: `Generated ${generated} (${data.timezone})`,
          size: 18,
          color: brand.muted,
        }),
      ],
    }),
    text(
      data.ongoing
        ? "Provisional calculation for an unfinished period. Overtime reflects attendance recorded so far."
        : "Range base salary and payable overtime for the selected inclusive dates.",
      {
        keepNext: true,
        spacing: { after: 60 },
      },
    ),
    heading("Employee details"),
    metadata([["Employee name", data.employee.name]]),
    metadata([
      ["Employee ID", data.employee.employeeCode],
      ["Office", data.employee.officeName],
    ]),
    metadata([
      ["Department", data.employee.department],
      ["Designation", data.employee.designation],
    ]),
    heading("Salary summary"),
    text(
      `${data.calendarDays} inclusive calendar days − ${data.weekendDays} office weekend days = ${data.payableDays} payable days`,
      {
        keepNext: true,
        spacing: { after: 80 },
      },
    ),
    table(
      [
        new TableRow({
          tableHeader: true,
          cantSplit: true,
          children: [
            cell("Calculation component", salaryWidth[0], {
              bold: true,
              fill: brand.shade,
            }),
            cell("Amount or quantity", salaryWidth[1], {
              right: true,
              bold: true,
              fill: brand.shade,
            }),
          ],
        }),
        salaryRow("Monthly reference salary", money(data.monthlyBaseSalary)),
        salaryRow("Range base salary", money(data.baseSalary)),
        salaryRow("Approved overtime credit", duration(approvedMinutes)),
        salaryRow("Attendance deductions", duration(deductionMinutes)),
        salaryRow(
          "Payable overtime duration",
          duration(data.payableOvertimeMinutes),
        ),
        salaryRow("Overtime hourly rate", money(data.overtimeHourlyRate)),
        salaryRow("Overtime earnings", money(data.overtimeEarnings)),
        salaryRow("Total calculated salary", money(data.totalSalary), true),
      ],
      salaryWidth,
    ),
    text(
      `Range base: ${money(data.monthlyBaseSalary)} ÷ ${data.salaryDivisor} × ${data.payableDays} payable days = ${money(data.baseSalary)}`,
      {
        spacing: { before: 100, after: 60 },
      },
    ),
    text(
      `Overtime: ${duration(data.payableOvertimeMinutes)} × ${money(data.overtimeHourlyRate)} / hour = ${money(data.overtimeEarnings)}`,
      { spacing: { after: 60 } },
    ),
    text(
      `Office weekends: ${weekendNames}. Regular hours = scheduled time less unpaid break. Late deduction: up to 5 min = 0; 6-30 min = 30; over 30 min = actual late minutes. Matching approved lateness counts work from scheduled start with no late deduction. Remaining work shortages are deducted. Overtime requires more than 60 extra minutes after duty end and separate approval.`,
      { spacing: { after: 60 } },
    ),
    text(
      `Attendance summary: ${data.summary.records} records · Actual worked ${duration(data.summary.workedMinutes)}${arrivalCredit > 0 ? ` · Excused arrival ${duration(arrivalCredit)} · Credited work ${duration(creditedWork)}` : ""}`,
      {
        spacing: { after: 60 },
      },
    ),
    text(
      `Pending overtime requests: ${pending} · Missing checkouts: ${incomplete}. Pending, rejected and outdated requests add no overtime credit.`,
      { spacing: { after: 60 } },
    ),
  );
  if (data.payableOvertimeMinutes < 0)
    children.push(
      text(
        "Attendance deductions exceed approved overtime credit in this date range, producing a negative payable overtime balance.",
        { spacing: { after: 60 } },
      ),
    );
  children.push(
    heading("Acknowledgment"),
    text(
      "Signing acknowledges receipt and review of this statement only. It does not record payment or approval.",
      { keepNext: true, spacing: { after: 80 } },
    ),
    signatureLine("Employee acknowledgment", "Prepared by", { bold: true }),
    signatureLine(
      "Signature ________________________",
      "Signature ________________________",
      { before: 200 },
    ),
    signatureLine(
      "Date _____________________________",
      "Name _____________________________",
    ),
    signatureLine("", "Date _____________________________", { last: true }),
    heading("Attendance details", { pageBreakBefore: true }),
    text(
      "Daily attendance records supporting this calculation. Punch times use each record's captured shift timezone. Worked time is actual recorded work; credited time includes any approved arrival credit.",
      { keepNext: true, spacing: { after: 80 } },
    ),
    table(
      [
        new TableRow({
          tableHeader: true,
          cantSplit: true,
          children: [
            cell("Attendance metric", attendanceSummaryWidth[0], {
              bold: true,
              fill: brand.shade,
            }),
            cell("Value", attendanceSummaryWidth[1], {
              right: true,
              bold: true,
              fill: brand.shade,
            }),
          ],
        }),
        attendanceSummaryRow("Records", String(data.summary.records)),
        attendanceSummaryRow(
          "Status breakdown",
          statusBreakdown(data.summary.statusCounts),
        ),
        attendanceSummaryRow(
          "Actual worked",
          duration(data.summary.workedMinutes),
        ),
        attendanceSummaryRow("Credited work", duration(creditedWork)),
        attendanceSummaryRow(
          "Approved overtime credit",
          duration(approvedMinutes),
        ),
        attendanceSummaryRow(
          "Attendance deductions",
          duration(deductionMinutes),
        ),
        attendanceSummaryRow(
          "Net payable overtime",
          duration(data.payableOvertimeMinutes),
          true,
        ),
        attendanceSummaryRow(
          "Pending / rejected requests",
          `${pending} / ${rejected}`,
        ),
        attendanceSummaryRow("Missing checkouts", String(incomplete)),
        attendanceSummaryRow(
          "Unknown overtime records",
          String(data.summary.unknownOvertimeRecords),
        ),
      ],
      attendanceSummaryWidth,
    ),
    text("Daily attendance records", {
      heading: HeadingLevel.HEADING_2,
      keepNext: true,
      spacing: { before: 150, after: 80 },
    }),
    table(attendanceRows, attendanceWidth),
    text(
      "OT approved is the reviewer-approved request for that date. OT payable is the net amount after late and remaining regular-work deductions. Scheduled rows represent derived attendance such as absence, leave, holiday, or weekend; an outdated approval contributes no credit.",
      { spacing: { before: 80, after: 60 } },
    ),
  );
  const document = new Document({
    creator: brand.name,
    title: "Employee Salary Statement",
    subject: `${data.employee.employeeCode} ${data.period} ${data.from} to ${data.to}`,
    description:
      "Employee salary calculation with detailed attendance appendix",
    styles: {
      default: {
        document: {
          run: { font: "Arial", size: 20, color: brand.ink },
          paragraph: { spacing: { line: 240 } },
        },
        title: {
          run: { font: "Arial", size: 36, bold: true, color: brand.ink },
          paragraph: { spacing: { after: 80 } },
        },
        heading1: {
          run: { font: "Arial", size: 23, bold: true, color: brand.ink },
          paragraph: { keepNext: true },
        },
      },
    },
    sections: [
      {
        properties: {
          page: {
            size: {
              width: pageWidth,
              height: convertMillimetersToTwip(297),
              orientation: PageOrientation.PORTRAIT,
            },
            margin: {
              top: margin,
              bottom: margin,
              left: margin,
              right: margin,
              header: convertMillimetersToTwip(8),
              footer: convertMillimetersToTwip(9),
            },
          },
        },
        footers: {
          default: new Footer({
            children: [
              new Paragraph({
                tabStops: [{ type: TabStopType.RIGHT, position: contentWidth }],
                children: [
                  new TextRun({
                    text: plain(
                      `${data.employee.employeeCode} · ${data.period}`,
                    ),
                    size: 16,
                    color: brand.muted,
                  }),
                  new TextRun({ children: [new Tab()] }),
                  new TextRun({
                    children: [
                      "Page ",
                      PageNumber.CURRENT,
                      " of ",
                      PageNumber.TOTAL_PAGES,
                    ],
                    size: 16,
                    color: brand.muted,
                  }),
                ],
              }),
            ],
          }),
        },
        children,
      },
    ],
  });
  return Packer.toBuffer(document);
}

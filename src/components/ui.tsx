import { useLocale, useTranslations, createTranslator } from "next-intl";
import { localizeKnownMessage } from "@/i18n/errors";
import enCommon from "../../messages/en/common.json";
import zhCommon from "../../messages/zh-CN/common.json";
import { Children, isValidElement, type ReactNode } from "react";
import { AlertNotification } from "@/components/alert-notification";
import { DELETED_INFO } from "@/lib/deleted-info";
import { AlertCircle, ArrowUpRight, RefreshCw } from "lucide-react";
import attendanceStyles from "./attendance-workspace.module.css";

export type DataRow = Record<string, unknown>;
export function PageHeader({
  eyebrow,
  title,
  description,
  action,
}: {
  eyebrow?: string;
  title: string;
  description: string;
  action?: ReactNode;
}) {
  return (
    <div className="page-heading">
      <div>
        {eyebrow && <p className="eyebrow">{eyebrow}</p>}
        <h1>{title}</h1>
        <p className="muted">{description}</p>
      </div>
      {action}
    </div>
  );
}
export function ErrorNotice({
  message,
  notify = true,
}: {
  message?: string;
  notify?: boolean;
}) {
  const locale = useLocale();
  const localized = message ? localizeKnownMessage(message, locale) : "";
  return message ? (
    <div className="notice error" role="alert">
      <AlertCircle size={18} />
      <span>{localized}</span>
      {notify && <AlertNotification message={localized} kind="error" />}
    </div>
  ) : null;
}
function notificationText(children: ReactNode): string {
  return Children.toArray(children)
    .map((child) => {
      if (typeof child === "string" || typeof child === "number")
        return String(child);
      if (isValidElement<{ children?: ReactNode }>(child))
        return notificationText(child.props.children);
      return "";
    })
    .join("");
}

export function Notice({
  children,
  notify = false,
}: {
  children: ReactNode;
  notify?: boolean;
}) {
  return (
    <div className="notice success" role="status">
      {children}
      {notify && (
        <AlertNotification
          message={notificationText(children)}
          kind="success"
        />
      )}
    </div>
  );
}
export { LoadingIndicator as Loading } from "./loading-indicator";

export function Empty({
  title,
  description,
}: {
  title?: string;
  description?: string;
}) {
  const t = useTranslations("common");
  return (
    <div className="empty">
      <div className="empty-icon">
        <ArrowUpRight size={24} />
      </div>
      <h3>{title || t("emptyTitle")}</h3>
      <p className="muted">{description || t("emptyDescription")}</p>
    </div>
  );
}
export function Refresh({ onClick }: { onClick: () => void }) {
  const t = useTranslations("common");
  return (
    <button className="button secondary" onClick={onClick}>
      <RefreshCw size={15} />
      {t("refresh")}
    </button>
  );
}
export function Badge({ value }: { value: unknown }) {
  const t = useTranslations("common");
  const text = String(value ?? "Pending");
  return (
    <span
      className={`badge ${["ACTIVE", "PRESENT", "APPROVED", "Verified"].includes(text) ? "green" : ["LATE", "PENDING", "HALF_DAY"].includes(text) ? "amber" : ["ABSENT", "REJECTED", "SUSPENDED", "REVOKED"].includes(text) ? "red" : ""}`}
    >
      {t.has(
        `status.${text.toUpperCase().replaceAll(" ", "_") as keyof typeof enCommon.status}`,
      )
        ? t(
            `status.${text.toUpperCase().replaceAll(" ", "_") as keyof typeof enCommon.status}`,
          )
        : text.replaceAll("_", " ").toLowerCase()}
    </span>
  );
}
export function AttendanceStatus({ record }: { record: DataRow }) {
  const t = useTranslations("common");
  return (
    <div
      className="stack"
      style={{
        gap: 5,
        alignItems: "flex-start",
        fontSize: 12,
        lineHeight: 1.4,
        letterSpacing: "normal",
        fontWeight: 400,
      }}
    >
      <Badge value={record.status} />
      {record.attendanceState === "IN_PROGRESS" && (
        <small className="muted">{t("attendance.inProgress")}</small>
      )}
      {record.attendanceState === "MISSING_CHECKOUT" && (
        <small className={attendanceStyles.missingCheckout}>
          {t("attendance.missingCheckout")}
        </small>
      )}
      {record.actualStatus != null && record.actualStatus !== record.status && (
        <small className="muted">
          {t("actualStatus", {
            status: t.has(
              `status.${record.actualStatus as keyof typeof enCommon.status}`,
            )
              ? t(
                  `status.${record.actualStatus as keyof typeof enCommon.status}`,
                )
              : String(record.actualStatus),
          })}
        </small>
      )}
      {record.lateApprovalStatus != null && (
        <small>
          {t("lateApproval")} <Badge value={record.lateApprovalStatus} />
        </small>
      )}
      {record.isExcusedLate === true && (
        <small className="muted">{t("excusedLate")}</small>
      )}
      {record.lateApprovalStatus === "APPROVED" &&
        record.isExcusedLate === false && (
          <small className="muted">
            {t(
              Number(record.lateMinutes) > 0
                ? "lateStillCounted"
                : "approvalMismatch",
            )}
          </small>
        )}
      {Number(record.lateMinutes) > 0 && (
        <small className="muted">
          {t("attendance.actualLate", { minutes: Number(record.lateMinutes) })}
        </small>
      )}
      {typeof record.lateReason === "string" && record.lateReason && (
        <details className={attendanceStyles.inlineReason}>
          <summary>{t("attendance.reason")}</summary>
          <p>{record.lateReason}</p>
        </details>
      )}
    </div>
  );
}

export function AttendanceIdentity({ record }: { record: DataRow }) {
  const t = useTranslations("common");
  const name =
    nested(record, "employee.user.name") ||
    nested(record, "employee.user.email") ||
    nested(record, "employee.employeeCode") ||
    t("deleted");
  const code = nested(record, "employee.employeeCode");
  const department = nested(record, "employee.department.name");
  const location = [nested(record, "office.name"), nested(record, "shift.name")]
    .filter(Boolean)
    .join(" · ");
  return (
    <div className={attendanceStyles.identity}>
      <strong title={String(name)}>{String(name)}</strong>
      {code != null && <small title={String(code)}>{String(code)}</small>}
      {location ? (
        <small title={location}>{location}</small>
      ) : department != null ? (
        <small title={String(department)}>{String(department)}</small>
      ) : null}
    </div>
  );
}

function attendanceTimezone(record: DataRow) {
  const value =
    record.timezone ||
    record.shiftTimezone ||
    nested(record, "shift.timezone") ||
    nested(record, "office.timezone");
  return typeof value === "string" ? value : undefined;
}

function attendanceMinutes(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function AttendancePunch({
  value,
  record,
}: {
  value: unknown;
  record: DataRow;
}) {
  const locale = useLocale();
  const timezone = attendanceTimezone(record);
  if (!value) return <>—</>;
  let nextDate: string | undefined;
  if (record.attendanceDate) {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone || "Asia/Dhaka",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(new Date(String(value)));
    const part = (name: string) =>
      parts.find((entry) => entry.type === name)?.value;
    const localDate = `${part("year")}-${part("month")}-${part("day")}`;
    if (localDate !== String(record.attendanceDate).slice(0, 10))
      nextDate = localDate;
  }
  return (
    <span className={attendanceStyles.punch}>
      {time(value, timezone, locale)}
      {nextDate && <small>{date(`${nextDate}T00:00:00Z`, locale)}</small>}
    </span>
  );
}

export function AttendancePunches({ record }: { record: DataRow }) {
  const t = useTranslations("common");
  const locale = useLocale();
  return (
    <div className={attendanceStyles.detailCell}>
      <strong>{date(record.attendanceDate, locale)}</strong>
      <div className={attendanceStyles.punchRow}>
        <small>{t("attendance.checkIn")}</small>
        <AttendancePunch value={record.checkInAt} record={record} />
      </div>
      <div className={attendanceStyles.punchRow}>
        <small>{t("attendance.checkOut")}</small>
        <AttendancePunch value={record.checkOutAt} record={record} />
      </div>
    </div>
  );
}

export function AttendanceSchedule({ record }: { record: DataRow }) {
  const t = useTranslations("common");
  const locale = useLocale();
  const timezone = attendanceTimezone(record);
  const required = attendanceMinutes(record.requiredWorkMinutes);
  const unpaidBreak = attendanceMinutes(record.unpaidBreakMinutes);
  return (
    <div className={attendanceStyles.detailCell}>
      {record.scheduledStartAt || record.scheduledEndAt ? (
        <strong>
          {time(record.scheduledStartAt, timezone, locale)} –{" "}
          {time(record.scheduledEndAt, timezone, locale)}
        </strong>
      ) : (
        <span className="muted">{t("attendance.scheduleUnknown")}</span>
      )}
      {required !== null && (
        <small>
          {t("attendance.regularTarget", {
            duration: duration(required, locale),
          })}
        </small>
      )}
      {unpaidBreak !== null && (
        <small>
          {t("attendance.unpaidBreak", {
            duration: duration(unpaidBreak, locale),
          })}
        </small>
      )}
      {timezone && <small>{timezone}</small>}
    </div>
  );
}

export function AttendanceHours({ record }: { record: DataRow }) {
  const t = useTranslations("common");
  const locale = useLocale();
  if (record.checkInAt && !record.checkOutAt)
    return (
      <div className={attendanceStyles.detailCell}>
        <strong>
          {t(
            record.attendanceState === "MISSING_CHECKOUT"
              ? "attendance.missingCheckout"
              : "attendance.inProgress",
          )}
        </strong>
        <small>{t("attendance.completeAtCheckout")}</small>
      </div>
    );
  const regular = attendanceMinutes(record.regularWorkedMinutes);
  const credited = attendanceMinutes(record.creditedWorkMinutes);
  const arrivalCredit = attendanceMinutes(record.creditedArrivalMinutes);
  const extra = attendanceMinutes(record.extraWorkedMinutes);
  const shortage = attendanceMinutes(record.workShortageMinutes);
  return (
    <div className={attendanceStyles.detailCell}>
      <strong>
        {t("attendance.totalWorked", {
          duration: duration(record.workedMinutes, locale),
        })}
      </strong>
      {credited !== null &&
        credited !== attendanceMinutes(record.workedMinutes) && (
          <small>
            {t("attendance.creditedWork", {
              duration: duration(credited, locale),
            })}
          </small>
        )}
      {regular !== null && (
        <small>
          {t("attendance.regularWorked", {
            duration: duration(regular, locale),
          })}
        </small>
      )}
      {arrivalCredit !== null && arrivalCredit > 0 && (
        <small title={t("attendance.creditedStart")}>
          {t("attendance.creditedArrival", {
            duration: duration(arrivalCredit, locale),
          })}
        </small>
      )}
      {extra !== null && (
        <small>
          {t("attendance.extraWorked", {
            duration: duration(extra, locale),
          })}
        </small>
      )}
      {shortage !== null && shortage > 0 && (
        <small className={attendanceStyles.missingCheckout}>
          {t("attendance.shortage", {
            duration: duration(shortage, locale),
          })}
        </small>
      )}
    </div>
  );
}

export function AttendanceOvertime({ record }: { record: DataRow }) {
  const t = useTranslations("common");
  const locale = useLocale();
  const net = attendanceMinutes(record.payableOvertimeMinutes);
  const approved = attendanceMinutes(record.approvedOvertimeMinutes) ?? 0;
  const requested = attendanceMinutes(record.requestedOvertimeMinutes);
  const status = record.overtimeRequestStatus;
  const mismatched =
    status != null && record.overtimeApprovalMatchesAttendance === false;
  return (
    <div className={attendanceStyles.detailCell}>
      <strong
        className={
          net !== null && net < 0 ? attendanceStyles.negative : undefined
        }
      >
        {t("attendance.netPayable", {
          duration: net === null ? "—" : duration(net, locale),
        })}
      </strong>
      <small>
        {t("attendance.approvedExtra", {
          duration: duration(approved, locale),
        })}
      </small>
      {status == null ? (
        <small>{t("attendance.noRequest")}</small>
      ) : (
        <>
          {requested !== null && (
            <small>
              {t("attendance.requestedExtra", {
                duration: duration(requested, locale),
              })}
            </small>
          )}
          <Badge value={status} />
          {mismatched ? (
            <small>{t("approvalMismatch")}</small>
          ) : status === "PENDING" ? (
            <small>{t("attendance.awaitingReview")}</small>
          ) : null}
        </>
      )}
    </div>
  );
}
export function nested(row: DataRow, key: string): unknown {
  return key
    .split(".")
    .reduce<unknown>(
      (value, part) =>
        value && typeof value === "object"
          ? (value as DataRow)[part]
          : undefined,
      row,
    );
}
export function label(value: unknown, locale = "en"): string {
  const t = createTranslator({
    locale,
    messages: locale === "zh-CN" ? zhCommon : enCommon,
  });
  if (value == null || value === "") return "—";
  if (typeof value === "boolean") return t(value ? "yes" : "no");
  if (typeof value === "object") {
    const row = value as DataRow;
    return String(row.name || row.email || row.id || "—");
  }
  return String(value);
}
export function date(value: unknown, locale = "en") {
  return value
    ? new Date(String(value)).toLocaleDateString(locale, {
        month: "short",
        day: "numeric",
        year: "numeric",
        timeZone: "UTC",
      })
    : "—";
}
export function time(value: unknown, timeZone?: string, locale = "en") {
  return value
    ? new Date(String(value)).toLocaleTimeString(locale, {
        hour: "2-digit",
        minute: "2-digit",
        timeZone: timeZone || "Asia/Dhaka",
      })
    : "—";
}
export function duration(value: unknown, locale = "en") {
  const t = createTranslator({
    locale,
    messages: locale === "zh-CN" ? zhCommon : enCommon,
  });
  const minutes = Number(value || 0);
  const magnitude = Math.abs(minutes);
  return t("duration", {
    sign: minutes < 0 ? "-" : "",
    hours: Math.floor(magnitude / 60),
    minutes: magnitude % 60,
  });
}
export function Table({
  rows,
  columns,
  actions,
  dateGroupKey,
  compactCards = false,
}: {
  rows: DataRow[];
  columns: {
    key: string;
    label: string;
    render?: (value: unknown, row: DataRow) => ReactNode;
    cardOrder?: number;
    cardSpan?: 2;
    format?:
      | "date"
      | "time"
      | "badge"
      | "attendance-status"
      | "attendance-schedule"
      | "attendance-hours"
      | "attendance-overtime"
      | "attendance-identity"
      | "attendance-punches"
      | "duration"
      | "nullable-duration"
      | "overtime-duration"
      | "text";
  }[];
  actions?: (row: DataRow) => ReactNode;
  dateGroupKey?: string;
  compactCards?: boolean;
}) {
  const locale = useLocale();
  const t = useTranslations("common");
  if (!rows.length) return <Empty />;
  const dateGroups = new Map<string, number>();
  const rowClasses = dateGroupKey
    ? rows.map((row) => {
        const groupDate = date(nested(row, dateGroupKey), locale);
        if (!dateGroups.has(groupDate)) {
          dateGroups.set(groupDate, dateGroups.size % 2);
        }
        return `date-group-${dateGroups.get(groupDate)}`;
      })
    : [];
  return (
    <div
      className={`table-scroll ${compactCards ? attendanceStyles.compactCards : ""}`}
    >
      <table>
        <thead>
          <tr>
            {columns.map((column) => (
              <th key={column.key}>{column.label}</th>
            ))}
            {actions && (
              <th className="align-right" data-actions="true">
                {t("actions")}
              </th>
            )}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => (
            <tr key={String(row.id || index)} className={rowClasses[index]}>
              {columns.map((column) => {
                const missingIdentity = [
                  "employee",
                  "attendance.employee",
                  "actor",
                  "createdBy",
                ].some(
                  (path) =>
                    column.key.startsWith(`${path}.`) &&
                    nested(row, path) === null,
                );
                const value = missingIdentity
                  ? DELETED_INFO
                  : nested(row, column.key);
                return (
                  <td
                    key={column.key}
                    data-label={column.label}
                    data-span={column.cardSpan}
                    style={
                      compactCards ? { order: column.cardOrder } : undefined
                    }
                  >
                    {missingIdentity ? (
                      t("deleted")
                    ) : column.render ? (
                      column.render(value, row)
                    ) : column.format === "attendance-status" ? (
                      <AttendanceStatus record={row} />
                    ) : column.format === "attendance-schedule" ? (
                      <AttendanceSchedule record={row} />
                    ) : column.format === "attendance-hours" ? (
                      <AttendanceHours record={row} />
                    ) : column.format === "attendance-overtime" ? (
                      <AttendanceOvertime record={row} />
                    ) : column.format === "attendance-identity" ? (
                      <AttendanceIdentity record={row} />
                    ) : column.format === "attendance-punches" ? (
                      <AttendancePunches record={row} />
                    ) : column.key === "overtimeRequestStatus" ? (
                      value == null ? (
                        "—"
                      ) : (
                        <div
                          className="stack"
                          style={{ gap: 5, alignItems: "flex-start" }}
                        >
                          <Badge value={value} />
                          {row.overtimeApprovalMatchesAttendance === false && (
                            <small className="muted">
                              {t("approvalMismatch")}
                            </small>
                          )}
                        </div>
                      )
                    ) : column.format === "badge" ? (
                      <Badge value={value} />
                    ) : column.format === "date" ? (
                      date(value, locale)
                    ) : column.format === "time" ? (
                      <AttendancePunch value={value} record={row} />
                    ) : column.format === "overtime-duration" ? (
                      value == null ? (
                        "—"
                      ) : (
                        <span
                          className={`overtime-duration ${Number(value) > 0 ? "overtime-counted" : "overtime-excluded"}`}
                        >
                          {duration(value, locale)}
                        </span>
                      )
                    ) : column.format === "duration" ||
                      column.format === "nullable-duration" ? (
                      column.format === "nullable-duration" && value == null ? (
                        "—"
                      ) : (
                        duration(value, locale)
                      )
                    ) : column.format === "text" ? (
                      <span
                        style={{
                          display: "block",
                          minWidth: 180,
                          maxWidth: 320,
                          whiteSpace: "pre-wrap",
                          overflowWrap: "anywhere",
                        }}
                      >
                        {label(value, locale)}
                      </span>
                    ) : (
                      label(value, locale)
                    )}
                  </td>
                );
              })}
              {actions && (
                <td className="align-right" data-actions="true">
                  {actions(row)}
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
export function items(data: unknown): DataRow[] {
  if (Array.isArray(data)) return data as DataRow[];
  if (data && typeof data === "object") {
    const result = data as DataRow;
    return (result.items || result.rows || result.records || []) as DataRow[];
  }
  return [];
}
export function Pagination({
  page,
  pageSize,
  total,
  loading,
  onPage,
}: {
  page: number;
  pageSize: number;
  total: number;
  loading: boolean;
  onPage: (page: number) => void;
}) {
  const t = useTranslations("common");
  return (
    <div className="pagination">
      <span>{t("pagination", { page, total })}</span>
      <div className="buttons">
        <button
          className="button small secondary"
          disabled={loading || page <= 1}
          onClick={() => onPage(page - 1)}
        >
          {t("previous")}
        </button>
        <button
          className="button small secondary"
          disabled={loading || page * pageSize >= total}
          onClick={() => onPage(page + 1)}
        >
          {t("next")}
        </button>
      </div>
    </div>
  );
}

export function Metric({
  title,
  value,
  note,
  icon,
  featured = false,
}: {
  title: string;
  value: ReactNode;
  note: string;
  icon: ReactNode;
  featured?: boolean;
}) {
  return (
    <div className={`stat-card ${featured ? "featured" : ""}`}>
      <div className="stat-top">
        <span>{title}</span>
        <span className="stat-icon">{icon}</span>
      </div>
      <div
        className="stat-value"
        style={
          typeof value === "string" && value.length > 14
            ? { fontSize: 19, padding: "6px 0" }
            : undefined
        }
      >
        {value}
      </div>
      <p className="stat-note">{note}</p>
    </div>
  );
}

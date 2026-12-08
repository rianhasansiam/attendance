import "server-only";
import { DomainError } from "@/lib/errors";
import { shiftDate } from "@/modules/shifts/calculations";

export function configuredBusinessTimezone() {
  const timezone = (process.env.DAILY_EXPENSES_TIMEZONE ?? "Asia/Dhaka").trim();
  try {
    new Intl.DateTimeFormat("en", { timeZone: timezone }).format();
    return timezone;
  } catch {
    throw new DomainError(
      "BUSINESS_TIME_CONFIGURATION",
      "Configure a valid DAILY_EXPENSES_TIMEZONE before using attendance dates.",
      500,
    );
  }
}

export function configuredBusinessDate(now = new Date()) {
  return shiftDate(now, configuredBusinessTimezone());
}

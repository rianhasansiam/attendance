import { configuredBusinessTimezone } from "@/modules/business-time";
import { addCalendarDays, shiftDate } from "@/modules/shifts/calculations";

export function reportDateRange(
  filters: { from?: string; to?: string },
  now = new Date(),
) {
  const timezone = configuredBusinessTimezone();
  const to = filters.to ?? shiftDate(now, timezone);
  const from = filters.from ?? addCalendarDays(to, -29);
  return { from, to, timezone };
}

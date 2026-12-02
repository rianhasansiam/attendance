import "server-only";
import { DomainError } from "@/lib/errors";

/** Retired endpoints remain explicit; historical leave records are retained. */
export function leaveRequestsDisabled(): never {
  throw new DomainError(
    "LEAVE_REQUESTS_DISABLED",
    "Leave requests are no longer available. Contact your administrator about attendance adjustments.",
    410,
  );
}

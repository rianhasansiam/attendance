# Late approval and overtime implementation

## Behavior and calculations

The existing late-reason dialog retains its required reason and adds an optional
**Request late approval** checkbox. Saving the reason and creating the request
happen in the same transaction. A unique attendance reference prevents duplicate
requests; identical retries return the existing result without repeating events.

Both `EMPLOYEE` and `MANAGE_DRIVER` users with an employee profile can submit
requests for their own attendance through **My day**. Manage Driver keeps the
same employee attendance permissions; it cannot review, approve, or reject
requests. Review remains available to Admin and Super Admin.

Admin and Super Admin can review requests at `/admin/late-approvals`, filter by
status, and approve or reject with an optional review note. A request transitions
from `PENDING` to `APPROVED` or `REJECTED`. Matching reviewed decisions remain final. An explicit corrected-lateness approval is available only when the request no longer matches current attendance and the employee still has a late check-in. Review records the reviewer and time
and writes both the administrative audit and attendance event transactionally.

The attendance record keeps its original status, punches, late duration, and
reason. API display projections expose the original `actualStatus`,
`actualLateMinutes`, `lateApprovalStatus`, `isExcusedLate`, `effectiveLateMinutes`,
and effective `status`. Matching approved lateness has zero effective late
minutes and waives the late deduction. Regular work is credited from the
scheduled start while actual check-in, checkout, lateness, and actual worked
hours stay recorded. Displays distinguish actual work from credited regular
work. Pending, rejected, unrequested, and mismatched late arrivals receive no
waiver or arrival credit.

An approval only excuses the check-in and late-duration facts captured in its
request. A subsequent correction preserves the audit decision but stops it from
excusing different arrival facts. An outdated pending request can still be rejected. To excuse corrected facts, an administrator must review the original and current arrival details, enter a required review note, and explicitly confirm **Approve corrected lateness**. This captures the current check-in, scheduled start, and derived late minutes after an optimistic comparison under the employee lock. Original reason and request time remain unchanged; the prior decision and old/new facts are audited with `LATE_APPROVAL_REAPPROVED`. A matching reviewed decision cannot be approved again.

Arrival checks use a fixed five-minute grace for every shift. The configurable
shift-grace input is retired; administrators cannot choose a different grace.
Recorded arrivals no more than five minutes after scheduled start have zero late
minutes. Once five minutes is exceeded, late minutes are the full delay rounded
up: `ceil((checkIn - scheduledStart) / 60000)`. Known saved schedule boundaries
govern corrections and reporting, preserving actual punches and stored audit
facts while projecting the current attendance policy.

New attendance uses the version 2 working-time policy captured at check-in:

```text
requiredWorkMinutes = capturedScheduleMinutes - capturedUnpaidBreakMinutes
workedMinutes = max(0, floor((checkOut - checkIn) / 60000) - capturedUnpaidBreakMinutes)
creditedRegularStart = matchingApprovedLate ? capturedScheduledStart : actualCheckIn
creditedWorkMinutes = max(0, floor((checkOut - creditedRegularStart) / 60000) - capturedUnpaidBreakMinutes)
afterDutyEndMinutes = max(0, floor((checkOut - max(checkIn, capturedDutyEnd)) / 60000))
extraMinutes = min(afterDutyEndMinutes, max(0, creditedWorkMinutes - requiredWorkMinutes))
```

An 08:30-17:30 shift with a 30-minute unpaid break requires 510 net minutes;
a 09:00-17:30 shift with a 60-minute break requires 450. The office-bound shift,
schedule boundaries, required work, break, half-day threshold, and timezone are
captured so later configuration edits do not change an existing day's policy.
Checkout and corrections use these saved values. A new capture clamps an existing
legacy shift's half-day threshold to its regular requirement when necessary;
newly configured shifts must pass the stricter cross-field validation.

Official overtime requires [Super Admin overtime approval](overtime-approval.md)
and **more than 60 completed extra minutes**. Exactly 60 earns zero; 61 requests
all 61. Completion of regular net work and work after duty end are both required.
Pending, rejected, outdated, and unrequested overtime earns zero positive credit.
An unchanged pending request remains Pending on that attendance day.

Late deductions use the recorded late minutes after the fixed five-minute grace:

| Recorded late minutes | Deduction without matching late approval |
| --------------------- | ---------------------------------------- |
| 0-5                   | 0 minutes                                |
| 6-30                  | 30 minutes                               |
| Above 30              | Actual late minutes                      |

A matching approved late request waives the entire late deduction and credits
regular work from scheduled start. For example, on an 08:30-17:30 shift with a
30-minute break, an employee who arrives at 09:00 and leaves at 17:30 has eight
actual net worked hours. Matching late approval adds 30 minutes of arrival
credit, meeting the 8.5-hour regular target with no late or arrival-related
shortage deduction. The actual 09:00 check-in remains visible.

Completed version 2 days deduct any remaining shortage against their regular
target after arrival credit. Leaving early can therefore still create a
shortfall. Open attendance has no completed-day shortage. Deductions may make net
payable overtime negative when they exceed separately approved overtime credit.
Late approval itself grants no approved overtime, and extra time remains capped
by actual completed work after duty end.

Credited regular work also determines the effective half-day classification
using the captured threshold. Approval can therefore make the effective status
Present when the credited requirement is met, while `actualStatus` retains the
original classification for audit.

If late approval makes more than 60 extra minutes eligible after checkout, the
employee can use **Request overtime** in My day, recent attendance, or history.
This requires a reason and creates a separate Pending request; it grants no
automatic overtime approval. A workday with any existing overtime request cannot
create a second request or resize the original duration.

Version 1 completed attendance retains its historical actual worked-time
calculation and fixed 510-minute shortage target; existing overtime requests
retain their original 60-minute eligibility and captured request facts. Current
totals use the same tiered late deduction and matching-approval waiver policy.
Known historical signed balances remain diagnostic facts; unknown
completed schedules remain unknown. A legacy open row can establish version 2
policy once at checkout using its original business date and available schedule.
Late approval alone never grants overtime credit. Leave requests are disabled;
existing leave records and historical statuses are retained.

## Schema and API

Migration `20260926120000_late_approval` adds:

- `LateApprovalStatus` (`PENDING`, `APPROVED`, `REJECTED`).
- `LateApprovalRequest`, uniquely referencing attendance. Employee identity is
  obtained through attendance; no duplicate attendance or employee record is made.
  The request stores immutable reason, check-in, late duration, scheduled-start
  snapshot, request time, reviewer, review time, and optional note.
- Nullable `Attendance.scheduledStartAt`, captured for new attendance. Historical
  completed rows retain unknown starts rather than guessing historical schedules.
- Foreign keys, a positive-lateness check, review-field consistency checks, and
  indexes for request status/time and reviewer.

The migration recalculates known historical overtime from existing punches and
captured scheduled ends. It does not alter punches, stored actual status, actual
late duration, or audit history. Completed legacy records without a scheduled-end
snapshot retain unknown overtime.

The subsequent `20260927120000_signed_overtime` migration allows negative
balances and recalculates completed records with a known scheduled end using the
signed formula applicable at that migration. It preserves unknown historical balances, open attendance,
punches, and approval records. It remains part of the migration history.

API changes:

- `POST /api/attendance/late-reason`: adds optional boolean `requestApproval`.
- `GET /api/admin/late-approvals`: bounded `page`, `pageSize`, and optional `status`.
- `PATCH /api/admin/late-approvals/[id]`: accepts `status` and optional `reviewNote`. An explicit corrected approval also sends `currentAttendance: { checkInAt, scheduledStartAt, lateMinutes }` and requires a nonblank review note. The server compares those exact current facts before replacing the stale captured arrival facts.
- Late-review DTOs include `matchesAttendance` and the current attendance scheduled start and derived late minutes for the original/current comparison.

Existing role helpers, database sessions, same-origin checks, rate limits, and
strict request validation apply. Submission rechecks attendance ownership and
employee/session authorization. Review rechecks the active persisted admin role
and prevents self-review. Serializable transactions and a conditional pending-only
update protect competing decisions. Clients cannot supply authoritative lateness,
overtime, reviewer, timestamps, or approval status at submission. Passkey, location,
network, and device verification are unchanged.

The subsequent `20261202100000_office_working_hours` migration introduces versioned
working-time snapshots and preserves completed historical facts and decisions.
New-rule approvals also match the captured regular-work and break policy.

## Deployment

1. Test the migration against an isolated database or branch with representative
   historical data.
2. In a coordinated release, stop older application writers, run
   `pnpm db:migrate` using the target database's direct migration connection,
   regenerate the Prisma client with `pnpm db:generate`, then build/start the
   updated app (`pnpm build`, `pnpm start`).
3. Do not run `prisma db push`, reset attendance, or reseed production. There is
   no separate timestamp backfill or manual overtime subtraction to run.

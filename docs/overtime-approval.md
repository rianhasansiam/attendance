# Overtime approval

New attendance uses version 2 of the office working-time policy. Each shift defines its office, start/end time, timezone, unpaid break, and half-day threshold. All shifts use a fixed five-minute arrival grace; it is not configurable. Required regular work is the captured schedule duration minus the configured unpaid break. An 08:30-17:30 shift with a 30-minute break requires 510 net minutes (8.5 hours); a 09:00-17:30 shift with a 60-minute break requires 450 net minutes (7.5 hours).

```text
elapsedMinutes = floor((checkout - checkin) / 60000)
actualWorkedMinutes = max(0, elapsedMinutes - capturedUnpaidBreakMinutes)
requiredWorkMinutes = capturedScheduleMinutes - capturedUnpaidBreakMinutes
creditedRegularStart = matchingApprovedLate ? capturedScheduledStart : actualCheckIn
creditedWorkMinutes = max(0, floor((checkout - creditedRegularStart) / 60000) - capturedUnpaidBreakMinutes)
afterDutyEndMinutes = max(0, floor((checkout - max(checkin, capturedDutyEnd)) / 60000))
extraMinutes = min(afterDutyEndMinutes, max(0, creditedWorkMinutes - requiredWorkMinutes))
```

Employees qualify only when `extraMinutes > 60`: 60 completed extra minutes earns zero credit; 61 completed extra minutes requests all 61. The threshold is not subtracted from approved duration. A matching late approval counts regular work from scheduled start, but extra time remains capped by actual work after duty end. It never becomes approved overtime automatically. Early arrival alone earns no overtime. Version 1 historical attendance and overtime requests retain their original request calculation and 60-minute eligibility.

## Employee checkout

Checkout first reads a private server preview of the active attendance record. At more than 60 completed extra minutes, the modal shows the employee, captured schedule and break, required regular work, checkout-time preview, extra duration, and a required 10-1,000-character reason. Cancel leaves attendance open. Submit starts the existing passkey/GPS/network verification; final server time determines the actual checkout and requested duration.

`GET /api/attendance/check-out` returns the preview. The existing POST adds the expected `attendanceId` and optional `overtimeReason`. The server recomputes eligibility and atomically saves checkout and one Pending request. It accepts no client duration, approval status, or authoritative timestamp. If verification crosses the threshold after an ineligible preview, the client collects a reason and starts fresh verification. Consumed assertions and stale location evidence are never replayed. Lost responses use the existing authoritative attendance recovery.

New check-ins save version 2 schedule boundaries, required net work, break, half-day threshold, and timezone. These snapshots govern checkout and overnight work even if the linked shift is edited later. Office-bound shifts must match the employee office; existing global shifts remain supported. Legacy open rows can establish version 2 policy once using their original business date and available schedule. Completed legacy rows are not upgraded or assigned guessed policy snapshots. Invalid or incomplete captured policies fail closed. Check-in must fall between 12 hours before duty start and duty end, matching manual correction validation. Employee checkout, its preview, and corrections reject elapsed durations exceeding 48 hours. Corrections to records with an overtime request must retain both punches and the scheduled shift end.

## Super Admin review

An employee whose completed version 2 workday becomes eligible after late approval can submit a reason from **Request overtime** in My day, recent attendance, or history. `POST /api/attendance/[id]/overtime-request` accepts only `{ reason }` for the employee's own completed workday, uses the saved punches and policy, and creates one Pending request when eligible extra work exceeds 60 minutes. It accepts no client duration or decision and does not alter attendance times. Employees cannot resubmit or resize an existing request, even if it was rejected or is outdated. Network failures require a fresh read before another manual attempt, with no automatic POST retry.

Only Super Admins can open `/admin/overtime-requests` or its list/review APIs. The table supports employee-name/ID search, status, inclusive attendance-date range, department, and pagination. Pending requests appear first by default, newest first. Approval and rejection require confirmation; rejection permits an optional reason. Super Admin self-review is allowed.

`GET /api/admin/overtime-requests` lists requests; `PATCH /api/admin/overtime-requests/[id]` accepts Approved or Rejected, with a rejection reason only for rejection. The service rechecks the persisted active role inside its transaction. Employee locks, a unique attendance reference, and a conditional Pending-only transition prevent competing checkouts and decisions. A decision stores reviewer/time and writes audit and attendance events in the same transaction. Deleted employees' requests remain read-only history; deleting a reviewer retains the decision timestamp.

An attendance correction preserves the request's status. If the corrected workday still qualifies for overtime, the correction updates the request's punches and duration and records the change in the audit log. If it falls below the eligibility minimum, the correction saves and the original request remains as history. An outdated request earns no credit. A Super Admin can reject an outdated Pending request but cannot approve it. A previously unrequested completed version 2 workday may use the employee submission flow described above.

## Official totals and payroll

Attendance displays expose requested duration/status and approved minutes separately from the retained signed work-hour balance. Pending, rejected, outdated, and unrequested records contribute zero positive credit on all dates. Historical records are preserved without automatic requests or approvals. Unknown historical schedules remain unknown facts, while their unapproved credit is known zero.

The late deduction is zero for recorded lateness of 0-5 minutes, 30 minutes for 6-30 minutes, and the actual late minutes above 30. A matching approved late request waives this deduction entirely and counts regular work from scheduled start. Actual punches, actual late duration, and actual worked minutes remain available as recorded facts; credited work is shown separately. Pending, rejected, and mismatched late requests grant no waiver or arrival credit.

Completed version 2 days subtract `max(0, capturedRequiredWorkMinutes - creditedWorkMinutes)`. An approved arrival therefore removes the shortage caused by that arrival, while any remaining early-departure or other regular-work shortage still applies. Completed legacy days retain their fixed 510-minute target and original actual worked-time calculation, with the same current late deduction and matching-approval waiver policy. Open attendance has no completed-day shortage yet. Deductions can still make totals negative when approved overtime credit is zero. Overtime approval grants the full requested extra time before any unexcused late deduction and remaining shortage. Attendance tables distinguish actual work, credited regular work, approved overtime, and net payable overtime.

Employee/admin views, filtered totals, PDF reports, and salary/DOCX calculations share this policy. Report hydration retains the scanned request facts, preventing concurrent decisions from mixing row and total snapshots. Salary tokens cover request status and source facts; changes require recalculation before download. Retained salary previews become stale on relevant refreshes and route activation.

## Migration and deployment

`20261114000000_overtime_approval` introduced request storage and review. The additive `20261202100000_office_working_hours` migration adds shift office/break configuration, attendance policy snapshots, request policy snapshots, and version-aware consistency constraints. Existing attendance and requests become version 1 without recalculating punches, worked minutes, approvals, or financial history. Existing shifts receive a zero-minute break to preserve their prior duration; new shifts default to a 30-minute break. Configure the actual unpaid break for each office shift before new attendance is recorded.

Rehearse migrations on an isolated database with representative historical data, including legacy open rows and overnight shifts. Stop older application writers during a coordinated cutover, apply `pnpm db:migrate` with a valid direct deployment connection, regenerate the Prisma client, then build and switch every instance to the new release. Older writers do not capture the new policy or enforce the strict threshold. Do not reset, push, or reseed production data. No live database migration is executed by a source-code update.

Leave requests are retired: active forms, review actions, navigation, and badge counts are removed; authenticated legacy operations return `410 LEAVE_REQUESTS_DISABLED`. Existing leave records and historical attendance statuses remain available to historical reporting.

## Focused verification

`pnpm test:overtime` uses Node's test runner and existing `tsx`; it adds no packages. Unit/HTTP/client tests run without a database. Integration tests require `TEST_DATABASE_URL` pointing to a disposable local PostgreSQL database whose name contains `test`, with all migrations applied. Fixtures are synthetic and the database must be discarded afterward.

```sh
DATABASE_URL="$TEST_DATABASE_URL" pnpm db:migrate
TEST_DATABASE_URL="$TEST_DATABASE_URL" pnpm test:overtime
pnpm lint
pnpm typecheck
pnpm format:check
pnpm db:validate
pnpm build
```

Coverage includes the 60/61-minute boundary, both regular-work examples, late arrivals completing their regular target, early arrival, break deduction, full approved durations, reason validation, authorization/self-review, duplicate and concurrent decisions, transaction rollback, correction mismatches, schedule/policy snapshots, historical zero credit, and salary token invalidation. Browser verification additionally covers responsive English/Chinese dialogs/tables, cancellation, confirmation, and network recovery. Physical passkey and GPS-provider behavior still requires an enrolled device.

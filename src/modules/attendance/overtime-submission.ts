import "server-only";

import { Prisma } from "@prisma/client";
import { z } from "zod";
import { db } from "@/lib/db";
import { DomainError } from "@/lib/errors";
import { hasLoginIdentity } from "@/modules/auth/account-policy";
import { writeAudit } from "@/modules/audit/service";
import { idSchema } from "@/modules/management/validation";
import type { EmployeeActor } from "@/modules/webauthn/service";
import { attendanceOutcome } from "./outcome";
import { MINIMUM_ELIGIBLE_OVERTIME_MINUTES } from "./overtime-policy";
import { attendanceDisplaySelect } from "./queries";
import { assertCheckoutDuration, sanitizeAttendance } from "./service";

export const overtimeSubmissionSchema = z
  .object({
    reason: z
      .string()
      .trim()
      .min(10)
      .max(2000)
      .refine(
        (value) => {
          const length = Array.from(value).length;
          return length >= 10 && length <= 1000;
        },
        { message: "Provide an overtime reason of 10 to 1,000 characters." },
      ),
  })
  .strict();

/** Request unreviewed extra work without changing the completed attendance. */
export async function submitOvertimeRequest(
  actor: EmployeeActor,
  attendanceId: string,
  input: z.input<typeof overtimeSubmissionSchema>,
) {
  const id = idSchema.parse(attendanceId);
  const { reason } = overtimeSubmissionSchema.parse(input);
  return db.$transaction(
    async (tx) => {
      // Serialize with checkout, corrections, late approval and overtime review.
      await tx.$queryRaw`SELECT id FROM "Employee" WHERE id = ${actor.employee.id} FOR UPDATE`;
      const employee = await tx.employee.findUnique({
        where: { id: actor.employee.id },
        select: {
          id: true,
          user: {
            select: {
              id: true,
              status: true,
              googleAccountId: true,
              passwordHash: true,
            },
          },
        },
      });
      if (employee?.user.status !== "ACTIVE")
        throw new DomainError(
          "USER_INACTIVE",
          "Your account is not active.",
          403,
        );
      const session = await tx.session.findFirst({
        where: {
          id: actor.sessionId,
          userId: actor.id,
          expires: { gt: new Date() },
        },
        select: { id: true },
      });
      if (
        !session ||
        employee.user.id !== actor.id ||
        !hasLoginIdentity(employee.user) ||
        employee.user.googleAccountId !== actor.googleAccountId
      )
        throw new DomainError(
          "USER_NOT_AUTHORIZED",
          "Your authorization has changed. Sign in again.",
          403,
        );
      const attendance = await tx.attendance.findFirst({
        where: { id, employeeId: employee.id },
        select: {
          ...attendanceDisplaySelect,
          lateApproval: {
            select: {
              id: true,
              status: true,
              checkInAt: true,
              scheduledStartAt: true,
              lateMinutes: true,
              reviewedAt: true,
            },
          },
        },
      });
      if (!attendance)
        throw new DomainError(
          "ATTENDANCE_NOT_FOUND",
          "Attendance was not found.",
          404,
        );
      if (!attendance.checkInAt || !attendance.checkOutAt)
        throw new DomainError(
          "ATTENDANCE_INCOMPLETE",
          "Check out before requesting overtime for this attendance.",
          409,
        );
      if (attendance.overtimeRequest)
        throw new DomainError(
          "OVERTIME_ALREADY_REQUESTED",
          "This attendance already has an overtime request. Existing decisions cannot be changed or resubmitted.",
          409,
        );
      assertCheckoutDuration(attendance.checkInAt, attendance.checkOutAt);
      const outcome = attendanceOutcome(attendance);
      if (
        attendance.ruleVersion !== 2 ||
        !attendance.scheduledStartAt ||
        !attendance.scheduledEndAt ||
        attendance.requiredWorkMinutes == null ||
        attendance.unpaidBreakMinutes == null ||
        outcome.extraWorkedMinutes == null ||
        outcome.extraWorkedMinutes <= MINIMUM_ELIGIBLE_OVERTIME_MINUTES
      )
        throw new DomainError(
          "OVERTIME_NOT_ELIGIBLE",
          "This attendance does not have more than 60 eligible extra minutes.",
          409,
        );
      const request = await tx.overtimeRequest.create({
        data: {
          attendanceId: attendance.id,
          checkInAt: attendance.checkInAt,
          scheduledEndAt: attendance.scheduledEndAt,
          checkOutAt: attendance.checkOutAt,
          requestedMinutes: outcome.extraWorkedMinutes,
          ruleVersion: 2,
          requiredWorkMinutes: attendance.requiredWorkMinutes,
          unpaidBreakMinutes: attendance.unpaidBreakMinutes,
          creditedStartAt: outcome.isExcusedLate
            ? outcome.creditedStartAt
            : null,
          reason,
        },
      });
      await tx.attendanceEvent.create({
        data: {
          employeeId: employee.id,
          attendanceId: attendance.id,
          type: "OVERTIME_REQUESTED",
          metadata: { requestId: request.id, submission: "POST_CHECKOUT" },
        },
      });
      await writeAudit(
        actor.id,
        "OVERTIME_REQUESTED",
        "OvertimeRequest",
        request.id,
        undefined,
        request,
        tx,
      );
      return sanitizeAttendance({ ...attendance, overtimeRequest: request });
    },
    {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      timeout: 15_000,
    },
  );
}

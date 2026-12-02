import "server-only";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { db } from "@/lib/db";
import { DomainError } from "@/lib/errors";
import { authorizeRole } from "@/modules/auth/authorization";
import { writeAudit } from "@/modules/audit/service";
import type { Actor } from "@/modules/management/permissions";
import {
  idSchema,
  leaveReviewSchema,
  paginationSchema,
} from "@/modules/management/validation";
import { approvalMatchesAttendance } from "./outcome";
import { calculateRecordedLateMinutes } from "./overtime-policy";

export const lateApprovalReviewSchema = leaveReviewSchema
  .extend({
    currentAttendance: z
      .object({
        checkInAt: z.iso.datetime(),
        scheduledStartAt: z.iso.datetime().nullable(),
        lateMinutes: z.number().int().min(6).max(2880),
      })
      .strict()
      .optional(),
  })
  .superRefine((value, context) => {
    if (
      value.currentAttendance &&
      (value.status !== "APPROVED" || !value.reviewNote?.trim())
    )
      context.addIssue({
        code: "custom",
        path: ["reviewNote"],
        message:
          "Approving corrected lateness requires an approval and a review note.",
      });
  });
export const lateApprovalFilterSchema = paginationSchema
  .pick({ page: true, pageSize: true })
  .extend({
    status: z.enum(["PENDING", "APPROVED", "REJECTED"]).optional(),
  })
  .strict();

// Keep attendance verification evidence out of the review API.
const reviewSelect = {
  id: true,
  attendanceId: true,
  status: true,
  checkInAt: true,
  scheduledStartAt: true,
  lateMinutes: true,
  reason: true,
  requestedAt: true,
  reviewedAt: true,
  reviewNote: true,
  reviewedBy: { select: { id: true, name: true, email: true } },
  attendance: {
    select: {
      id: true,
      attendanceDate: true,
      checkInAt: true,
      scheduledStartAt: true,
      lateMinutes: true,
      shiftTimezone: true,
      employee: {
        select: {
          id: true,
          employeeCode: true,
          user: { select: { id: true, name: true, email: true } },
        },
      },
      shift: { select: { timezone: true } },
    },
  },
} satisfies Prisma.LateApprovalRequestSelect;

type ReviewRecord = Prisma.LateApprovalRequestGetPayload<{
  select: typeof reviewSelect;
}>;
function requestDTO(request: ReviewRecord) {
  return {
    ...request,
    matchesAttendance: approvalMatchesAttendance(request.attendance, request),
    attendance: {
      ...request.attendance,
      lateMinutes: calculateRecordedLateMinutes(
        request.attendance.checkInAt,
        request.attendance.scheduledStartAt,
        request.attendance.lateMinutes,
      ),
      shift: {
        timezone:
          request.attendance.shiftTimezone ?? request.attendance.shift.timezone,
      },
    },
  };
}

export async function listLateApprovals(
  actor: Actor,
  input: z.input<typeof lateApprovalFilterSchema>,
) {
  authorizeRole(actor.role, "ADMIN");
  const { page, pageSize, status } = lateApprovalFilterSchema.parse(input);
  const where = status ? { status } : {};
  const [items, total] = await db.$transaction(
    [
      db.lateApprovalRequest.findMany({
        where,
        select: reviewSelect,
        orderBy: [{ requestedAt: "desc" }, { id: "desc" }],
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      db.lateApprovalRequest.count({ where }),
    ],
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
  return { items: items.map(requestDTO), total, page, pageSize };
}

export async function reviewLateApproval(
  actor: Actor,
  requestId: string,
  input: z.infer<typeof lateApprovalReviewSchema>,
) {
  authorizeRole(actor.role, "ADMIN");
  const id = idSchema.parse(requestId);
  const decision = lateApprovalReviewSchema.parse(input);
  const { currentAttendance, ...review } = decision;
  const target = await db.lateApprovalRequest.findUnique({
    where: { id },
    select: { attendance: { select: { employeeId: true } } },
  });
  if (!target)
    throw new DomainError("NOT_FOUND", "Late approval request not found.", 404);
  return db.$transaction(
    async (tx) => {
      // Match the lock order used by checkout, corrections and overtime submission.
      if (target.attendance.employeeId)
        await tx.$queryRaw`SELECT id FROM "Employee" WHERE id = ${target.attendance.employeeId} FOR UPDATE`;
      // Hold access stable for the transaction, and reject stale role DTOs.
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${actor.id} FOR SHARE`;
      const reviewer = await tx.user.findUnique({
        where: { id: actor.id },
        select: { role: true, status: true },
      });
      if (!reviewer || reviewer.status !== "ACTIVE")
        throw new DomainError(
          "FORBIDDEN",
          "An active administrator account is required.",
          403,
        );
      authorizeRole(reviewer.role, "ADMIN");
      const previous = await tx.lateApprovalRequest.findUnique({
        where: { id },
        select: reviewSelect,
      });
      if (!previous)
        throw new DomainError(
          "NOT_FOUND",
          "Late approval request not found.",
          404,
        );
      if (!previous.attendance.employee)
        throw new DomainError(
          "EMPLOYEE_DELETED",
          "This employee was deleted. Their late request is retained as history and cannot be reviewed.",
          409,
        );
      if (previous.attendance.employee.user.id === actor.id)
        throw new DomainError(
          "SELF_APPROVAL",
          "Another administrator must review your late request.",
          403,
        );
      const matches = approvalMatchesAttendance(previous.attendance, previous);
      const reapprove = currentAttendance !== undefined;
      const currentLateMinutes = calculateRecordedLateMinutes(
        previous.attendance.checkInAt,
        previous.attendance.scheduledStartAt,
        previous.attendance.lateMinutes,
      );
      if (
        reapprove &&
        (matches ||
          !previous.attendance.checkInAt ||
          currentLateMinutes <= 5 ||
          previous.attendance.checkInAt.toISOString() !==
            currentAttendance.checkInAt ||
          (previous.attendance.scheduledStartAt?.toISOString() ?? null) !==
            currentAttendance.scheduledStartAt ||
          currentLateMinutes !== currentAttendance.lateMinutes)
      )
        throw new DomainError(
          "ATTENDANCE_CHANGED",
          "The current arrival changed or has already been reviewed. Refresh before approving corrected lateness.",
          409,
        );
      if (!reapprove && previous.status !== "PENDING")
        throw new DomainError(
          "LATE_APPROVAL_ALREADY_REVIEWED",
          "This late request has already been reviewed. Refresh the list.",
          409,
        );
      // Corrections must not make an old request authorize different arrival facts.
      // Rejection remains available so a stale pending request can be finalized.
      if (!reapprove && review.status === "APPROVED" && !matches)
        throw new DomainError(
          "ATTENDANCE_CHANGED",
          "Attendance changed after this request. This request can no longer be approved.",
          409,
        );
      const changed = await tx.lateApprovalRequest.updateMany({
        where: {
          id,
          status: previous.status,
          reviewedAt: previous.reviewedAt,
          checkInAt: previous.checkInAt,
          lateMinutes: previous.lateMinutes,
        },
        data: {
          ...review,
          ...(reapprove
            ? {
                checkInAt: previous.attendance.checkInAt!,
                scheduledStartAt: previous.attendance.scheduledStartAt,
                lateMinutes: currentLateMinutes,
              }
            : {}),
          reviewedById: actor.id,
          reviewedAt: new Date(),
        },
      });
      if (changed.count !== 1)
        throw new DomainError(
          "LATE_APPROVAL_ALREADY_REVIEWED",
          "This late request has already been reviewed. Refresh the list.",
          409,
        );
      const result = await tx.lateApprovalRequest.findUniqueOrThrow({
        where: { id },
        select: reviewSelect,
      });
      await writeAudit(
        actor.id,
        reapprove
          ? "LATE_APPROVAL_REAPPROVED"
          : `LATE_APPROVAL_${review.status}`,
        "LateApprovalRequest",
        id,
        previous,
        result,
        tx,
      );
      await tx.attendanceEvent.create({
        data: {
          attendanceId: previous.attendanceId,
          employeeId: previous.attendance.employee.id,
          type: reapprove
            ? "LATE_APPROVAL_REAPPROVED"
            : `LATE_APPROVAL_${review.status}`,
          metadata: { actorId: actor.id, requestId: id },
        },
      });
      return requestDTO(result);
    },
    {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      timeout: 15_000,
    },
  );
}

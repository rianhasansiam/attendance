import "server-only";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { db } from "@/lib/db";
import { DomainError } from "@/lib/errors";
import { writeAudit } from "@/modules/audit/service";
import { authorizeRole, isEmployeeRole } from "@/modules/auth/authorization";
import { publicUserSelect } from "@/modules/employees/service";
import { getShiftWindow } from "@/modules/shifts/calculations";
import { attendanceOutcome } from "@/modules/attendance/outcome";
import { resolveWorkingTimePolicy } from "@/modules/attendance/overtime-policy";
import { calculateCorrection } from "./corrections";
import { deleteIdentity } from "./delete-identity";
import {
  assertMayManageUser,
  assertSuperAdmin,
  type Actor,
} from "./permissions";
import {
  correctionSchema,
  deviceUpdateSchema,
  newCorrectionSchema,
  policySchema,
  timezoneSchema,
  userSchema,
  userUpdateSchema,
  utcDate,
} from "./validation";

export const deviceSelect = {
  id: true,
  employeeId: true,
  name: true,
  deviceType: true,
  backedUp: true,
  approved: true,
  createdAt: true,
  revokedAt: true,
  employee: {
    select: {
      id: true,
      employeeCode: true,
      user: { select: publicUserSelect },
    },
  },
} satisfies Prisma.WebAuthnCredentialSelect;

export const managedUserSelect = {
  ...publicUserSelect,
  employee: { select: { id: true, employeeCode: true } },
} satisfies Prisma.UserSelect;

export async function updateDevice(
  actor: Actor,
  id: string,
  input: z.infer<typeof deviceUpdateSchema>,
) {
  authorizeRole(actor.role, "ADMIN");
  return db.$transaction(async (tx) => {
    const previous = await tx.webAuthnCredential.findUnique({
      where: { id },
      select: deviceSelect,
    });
    if (!previous) throw new DomainError("NOT_FOUND", "Device not found.", 404);
    assertMayManageUser(actor, previous.employee.user);
    if (previous.revokedAt)
      throw new DomainError(
        "DEVICE_REVOKED",
        "A revoked device cannot be approved again.",
        409,
      );
    const revoking = "revoked" in input;
    const result = await tx.webAuthnCredential.update({
      where: { id },
      data: revoking
        ? { approved: false, revokedAt: new Date() }
        : { approved: input.approved },
      select: deviceSelect,
    });
    const type = revoking
      ? "DEVICE_REVOKED"
      : result.approved
        ? "DEVICE_APPROVED"
        : "DEVICE_APPROVAL_REMOVED";
    await tx.attendanceEvent.create({
      data: {
        employeeId: previous.employeeId,
        type,
        metadata: { actorId: actor.id, deviceId: id },
      },
    });
    await writeAudit(
      actor.id,
      type,
      "WebAuthnCredential",
      id,
      previous,
      result,
      tx,
    );
    return result;
  });
}

export async function createAdministrator(
  actor: Actor,
  input: z.infer<typeof userSchema>,
) {
  assertSuperAdmin(actor);
  return userTransaction(async (tx) => {
    await lockUserManagement(actor, tx);
    const result = await tx.user.create({
      data: input,
      select: managedUserSelect,
    });
    await writeAudit(
      actor.id,
      "ADMINISTRATOR_CREATED",
      "User",
      result.id,
      undefined,
      result,
      tx,
    );
    return result;
  });
}

async function userTransaction<T>(
  action: (tx: Prisma.TransactionClient) => Promise<T>,
) {
  try {
    return await db.$transaction(action, {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      timeout: 30_000,
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      const adapterError = error.meta?.driverAdapterError as
        { cause?: { kind?: string } } | undefined;
      // Raw row locks expose the pg adapter's conflict as P2010 rather than
      // Prisma's usual P2034. Both must remain safe, retryable API conflicts.
      if (
        error.code === "P2034" ||
        (error.code === "P2010" &&
          (adapterError?.cause?.kind === "TransactionWriteConflict" ||
            error.meta?.code === "40001" ||
            error.meta?.code === "40P01"))
      )
        throw new DomainError(
          "CONFLICT",
          "Another request updated user access. Please try again.",
          409,
        );
    }
    throw error;
  }
}

async function lockUserManagement(
  actor: Actor,
  tx: Prisma.TransactionClient,
  targetId = actor.id,
) {
  // Employee operations take their profile lock first. Keep the same order,
  // then lock both identities in a stable order for concurrent role changes.
  await tx.$queryRaw`SELECT "id" FROM "Employee" WHERE "userId" = ${targetId} FOR UPDATE`;
  await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" IN (${actor.id}, ${targetId}) ORDER BY "id" FOR UPDATE`;
  const currentActor = await tx.user.findUnique({
    where: { id: actor.id },
    select: { id: true, role: true, status: true },
  });
  if (!currentActor || currentActor.status !== "ACTIVE")
    throw new DomainError(
      "FORBIDDEN",
      "An active super administrator account is required to manage users.",
      403,
    );
  assertSuperAdmin(currentActor);
  return currentActor;
}

async function assertAnotherActiveSuperAdmin(
  tx: Prisma.TransactionClient,
  target: { id: string; role: string; status: string },
) {
  if (target.role !== "SUPER_ADMIN" || target.status !== "ACTIVE") return;
  const remaining = await tx.user.count({
    where: {
      role: "SUPER_ADMIN",
      status: "ACTIVE",
      id: { not: target.id },
    },
  });
  if (remaining === 0)
    throw new DomainError(
      "LAST_SUPER_ADMIN",
      "At least one active super administrator is required.",
      409,
    );
}

export async function updateUser(
  actor: Actor,
  id: string,
  input: z.infer<typeof userUpdateSchema>,
) {
  assertSuperAdmin(actor);
  return userTransaction(async (tx) => {
    const currentActor = await lockUserManagement(actor, tx, id);
    const previous = await tx.user.findUnique({
      where: { id },
      select: managedUserSelect,
    });
    if (!previous) throw new DomainError("NOT_FOUND", "User not found.", 404);
    assertMayManageUser(currentActor, previous, input);
    if (input.role && isEmployeeRole(input.role) && !previous.employee)
      throw new DomainError(
        "EMPLOYEE_REQUIRED",
        "This user needs an employee profile before receiving an employee role.",
      );
    if (
      (input.role && input.role !== "SUPER_ADMIN") ||
      (input.status && input.status !== "ACTIVE")
    )
      await assertAnotherActiveSuperAdmin(tx, previous);
    const result = await tx.user.update({
      where: { id },
      data: input,
      select: managedUserSelect,
    });
    if (input.role || input.status)
      await tx.session.deleteMany({ where: { userId: id } });
    await writeAudit(
      actor.id,
      input.role ? "ROLE_CHANGED" : "USER_UPDATED",
      "User",
      id,
      previous,
      result,
      tx,
    );
    return result;
  });
}

function userReferenceConflict() {
  return new DomainError(
    "REFERENCE_CONFLICT",
    "Related records changed during deletion. Refresh the user list and try again.",
    409,
  );
}

/** Delete account access data atomically while preserving referenced history. */
export async function deleteUser(actor: Actor, id: string) {
  assertSuperAdmin(actor);
  try {
    return await userTransaction(async (tx) => {
      await lockUserManagement(actor, tx, id);
      if (actor.id === id)
        throw new DomainError(
          "SELF_DELETE",
          "You cannot delete your own account.",
        );
      const previous = await tx.user.findUnique({
        where: { id },
        select: managedUserSelect,
      });
      if (!previous) throw new DomainError("NOT_FOUND", "User not found.", 404);
      await assertAnotherActiveSuperAdmin(tx, previous);

      const deletedSnapshot = await deleteIdentity(
        tx,
        actor,
        id,
        previous.employee?.id,
        previous,
      );
      await writeAudit(
        actor.id,
        "USER_DELETED",
        "User",
        id,
        deletedSnapshot,
        undefined,
        tx,
      );
      return { id };
    });
  } catch (error) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2003"
    )
      throw userReferenceConflict();
    throw error;
  }
}

const settingSchema = z.discriminatedUnion("key", [
  z
    .object({
      key: z.literal("organization"),
      value: z
        .object({
          name: z.string().trim().min(1).max(160),
          timezone: timezoneSchema,
        })
        .strict(),
    })
    .strict(),
  z
    .object({ key: z.literal("attendance.defaultPolicy"), value: policySchema })
    .strict(),
]);

export async function saveSetting(actor: Actor, raw: unknown) {
  assertSuperAdmin(actor);
  const input = settingSchema.parse(raw);
  return db.$transaction(async (tx) => {
    const previous = await tx.systemSetting.findUnique({
      where: { key: input.key },
    });
    const result = await tx.systemSetting.upsert({
      where: { key: input.key },
      create: input,
      update: { value: input.value },
    });
    await writeAudit(
      actor.id,
      "GLOBAL_SETTING_UPDATED",
      "SystemSetting",
      input.key,
      previous ?? undefined,
      result,
      tx,
    );
    return result;
  });
}

async function assertCurrentCorrectionAccess(
  actor: Actor,
  tx: Prisma.TransactionClient,
) {
  await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${actor.id} FOR SHARE`;
  const currentActor = await tx.user.findUnique({
    where: { id: actor.id },
    select: { id: true, role: true, status: true },
  });
  if (!currentActor || currentActor.status !== "ACTIVE")
    throw new DomainError(
      "FORBIDDEN",
      "An active super administrator account is required to correct attendance.",
      403,
    );
  assertSuperAdmin(currentActor);
}

export async function correctAttendance(
  actor: Actor,
  id: string,
  input: z.infer<typeof correctionSchema>,
) {
  assertSuperAdmin(actor);
  const target = await db.attendance.findUnique({
    where: { id },
    select: { employeeId: true },
  });
  if (!target)
    throw new DomainError("NOT_FOUND", "Attendance record not found.", 404);
  return db.$transaction(
    async (tx) => {
      if (target.employeeId)
        await tx.$queryRaw`SELECT id FROM "Employee" WHERE id = ${target.employeeId} FOR UPDATE`;
      await assertCurrentCorrectionAccess(actor, tx);
      const previous = await tx.attendance.findUnique({
        where: { id },
        include: { shift: true, lateApproval: true, overtimeRequest: true },
      });
      if (!previous)
        throw new DomainError("NOT_FOUND", "Attendance record not found.", 404);
      if (!previous.employeeId)
        throw new DomainError(
          "EMPLOYEE_DELETED",
          "This employee was deleted. The attendance record is retained as history.",
          409,
        );
      const result = await tx.attendance.update({
        where: { id },
        data: calculateCorrection(previous, input),
        include: { lateApproval: true, overtimeRequest: true },
      });
      let resultWithSynchronizedOvertime = result;
      if (previous.overtimeRequest) {
        const correctedOutcome = attendanceOutcome({
          ...result,
          // Recalculate the request from the corrected attendance rather than
          // from the old request snapshot returned by the attendance update.
          overtimeRequest: null,
        });
        const requestedMinutes = correctedOutcome.extraWorkedMinutes;
        if (
          !result.checkInAt ||
          !result.checkOutAt ||
          !result.scheduledEndAt ||
          requestedMinutes == null
        )
          throw new DomainError(
            "OVERTIME_REQUEST_SYNC_REQUIRED",
            "Attendance with an overtime request must retain complete overtime facts.",
            409,
          );
        const synchronizedRequest = await tx.overtimeRequest.update({
          where: { id: previous.overtimeRequest.id },
          data: {
            checkInAt: result.checkInAt,
            scheduledEndAt: result.scheduledEndAt,
            checkOutAt: result.checkOutAt,
            requestedMinutes,
            ruleVersion: result.ruleVersion,
            requiredWorkMinutes: result.requiredWorkMinutes,
            unpaidBreakMinutes: result.unpaidBreakMinutes,
            creditedStartAt: correctedOutcome.isExcusedLate
              ? correctedOutcome.creditedStartAt
              : null,
          },
        });
        resultWithSynchronizedOvertime = {
          ...result,
          overtimeRequest: synchronizedRequest,
        };
        await tx.attendanceEvent.create({
          data: {
            employeeId: previous.employeeId,
            attendanceId: id,
            type: "OVERTIME_REQUEST_SYNCED",
            metadata: {
              actorId: actor.id,
              requestId: synchronizedRequest.id,
            },
          },
        });
        await writeAudit(
          actor.id,
          "OVERTIME_REQUEST_SYNCED",
          "OvertimeRequest",
          synchronizedRequest.id,
          previous.overtimeRequest,
          synchronizedRequest,
          tx,
        );
      }
      await tx.attendanceEvent.create({
        data: {
          employeeId: previous.employeeId,
          attendanceId: id,
          type: "ADMIN_CORRECTION",
          reason: input.reason,
          metadata: { actorId: actor.id },
        },
      });
      await writeAudit(
        actor.id,
        "ATTENDANCE_CORRECTED",
        "Attendance",
        id,
        previous,
        { ...resultWithSynchronizedOvertime, reason: input.reason },
        tx,
      );
      return resultWithSynchronizedOvertime;
    },
    {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      timeout: 15_000,
    },
  );
}

export async function createAttendanceCorrection(
  actor: Actor,
  input: z.infer<typeof newCorrectionSchema>,
) {
  assertSuperAdmin(actor);
  const attendanceDate = utcDate(input.attendanceDate);
  return db.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Employee" WHERE id = ${input.employeeId} FOR UPDATE`;
      await assertCurrentCorrectionAccess(actor, tx);
      const employee = await tx.employee.findUnique({
        where: { id: input.employeeId },
      });
      if (!employee)
        throw new DomainError("NOT_FOUND", "Employee not found.", 404);
      const officeAssignment = await tx.employeeOfficeAssignment.findFirst({
        where: {
          employeeId: employee.id,
          startDate: { lte: attendanceDate },
          OR: [{ endDate: null }, { endDate: { gte: attendanceDate } }],
        },
        select: { officeId: true },
        orderBy: [{ startDate: "desc" }, { id: "desc" }],
      });
      const effectiveOfficeId = officeAssignment?.officeId ?? employee.officeId;
      const assignment = await tx.employeeShift.findFirst({
        where: {
          employeeId: employee.id,
          startDate: { lte: attendanceDate },
          OR: [{ endDate: null }, { endDate: { gte: attendanceDate } }],
        },
        include: { shift: true },
      });
      if (!assignment)
        throw new DomainError(
          "NO_ACTIVE_SHIFT",
          "Assign a shift for this attendance date before correcting it.",
        );
      if (
        assignment.shift.officeId &&
        assignment.shift.officeId !== effectiveOfficeId
      )
        throw new DomainError(
          "SHIFT_OFFICE_MISMATCH",
          "Your assigned shift belongs to another office. Ask an administrator to update your shift assignment.",
          409,
        );
      const window = getShiftWindow(
        new Date(),
        assignment.shift,
        input.attendanceDate,
      );
      const workingTime = resolveWorkingTimePolicy(
        window.startsAt,
        window.endsAt,
        assignment.shift.unpaidBreakMinutes,
      );
      const data = calculateCorrection(
        {
          checkInAt: null,
          checkOutAt: null,
          attendanceDate,
          scheduledStartAt: window.startsAt,
          scheduledEndAt: window.endsAt,
          ruleVersion: 2,
          ...workingTime,
          halfDayThresholdMinutes: Math.min(
            assignment.shift.halfDayThreshold,
            workingTime.requiredWorkMinutes,
          ),
          shiftTimezone: assignment.shift.timezone,
          shift: assignment.shift,
        },
        input,
      );
      const result = await tx.attendance.create({
        data: {
          employeeId: employee.id,
          officeId: effectiveOfficeId,
          shiftId: assignment.shiftId,
          attendanceDate,
          ...data,
        },
        include: { lateApproval: true, overtimeRequest: true },
      });
      await tx.attendanceEvent.create({
        data: {
          employeeId: employee.id,
          attendanceId: result.id,
          type: "ADMIN_CORRECTION",
          reason: input.reason,
          metadata: { actorId: actor.id },
        },
      });
      await writeAudit(
        actor.id,
        "ATTENDANCE_CORRECTED",
        "Attendance",
        result.id,
        undefined,
        { ...result, reason: input.reason },
        tx,
      );
      return result;
    },
    {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      timeout: 15_000,
    },
  );
}

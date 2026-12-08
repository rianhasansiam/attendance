import "server-only";
import type { Prisma } from "@prisma/client";
import { DomainError } from "@/lib/errors";
import { dateKey } from "@/modules/office-history";

export function dayBefore(date: Date) {
  const result = new Date(date);
  result.setUTCDate(result.getUTCDate() - 1);
  return result;
}

export async function ensureInitialOfficeAssignment(
  tx: Prisma.TransactionClient,
  employeeId: string,
  officeId: string,
  startDate: Date,
  createdById: string,
) {
  await tx.employeeOfficeAssignment.upsert({
    where: {
      employeeId_startDate: { employeeId, startDate },
    },
    update: { officeId, createdById },
    create: { employeeId, officeId, startDate, createdById },
  });
}

export async function syncCurrentEmployeeOffice(
  tx: Prisma.TransactionClient,
  employeeId: string,
  today: Date,
) {
  const current = await tx.employeeOfficeAssignment.findFirst({
    where: {
      employeeId,
      startDate: { lte: today },
      OR: [{ endDate: null }, { endDate: { gte: today } }],
    },
    orderBy: [{ startDate: "desc" }, { id: "desc" }],
    select: { officeId: true },
  });
  if (current)
    await tx.employee.update({
      where: { id: employeeId },
      data: { officeId: current.officeId },
    });
  return current?.officeId ?? null;
}

/** Split a non-overlapping office history at an effective date. */
export async function changeEmployeeOfficeAt(
  tx: Prisma.TransactionClient,
  employeeId: string,
  officeId: string,
  effectiveDate: Date,
  createdById: string,
  today: Date,
) {
  await tx.$queryRaw`SELECT id FROM "Employee" WHERE id = ${employeeId} FOR UPDATE`;
  const office = await tx.office.findUnique({
    where: { id: officeId },
    select: { id: true, active: true },
  });
  if (!office)
    throw new DomainError("OFFICE_UNAVAILABLE", "Choose an existing office.");

  const assignments = await tx.employeeOfficeAssignment.findMany({
    where: { employeeId },
    orderBy: [{ startDate: "asc" }, { id: "asc" }],
  });
  const exact = assignments.find(
    (assignment) => dateKey(assignment.startDate) === dateKey(effectiveDate),
  );
  if (exact) {
    if (exact.officeId !== officeId)
      await tx.employeeOfficeAssignment.update({
        where: { id: exact.id },
        data: { officeId, createdById },
      });
  } else {
    const containing = assignments.find(
      (assignment) =>
        dateKey(assignment.startDate) < dateKey(effectiveDate) &&
        (!assignment.endDate ||
          dateKey(assignment.endDate) >= dateKey(effectiveDate)),
    );
    const next = assignments.find(
      (assignment) => dateKey(assignment.startDate) > dateKey(effectiveDate),
    );
    if (containing) {
      await tx.employeeOfficeAssignment.update({
        where: { id: containing.id },
        data: { endDate: dayBefore(effectiveDate) },
      });
      await tx.employeeOfficeAssignment.create({
        data: {
          employeeId,
          officeId,
          startDate: effectiveDate,
          endDate: containing.endDate,
          createdById,
        },
      });
    } else {
      await tx.employeeOfficeAssignment.create({
        data: {
          employeeId,
          officeId,
          startDate: effectiveDate,
          endDate: next ? dayBefore(next.startDate) : null,
          createdById,
        },
      });
    }
  }
  return syncCurrentEmployeeOffice(tx, employeeId, today);
}

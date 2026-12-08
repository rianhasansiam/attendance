import "server-only";
import { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { authorizeRole } from "@/modules/auth/authorization";
import { DomainError } from "@/lib/errors";
import { writeAudit } from "@/modules/audit/service";
import { calculateDriveCost } from "@/modules/drive-costs/calculations";
import { configuredBusinessDate } from "@/modules/business-time";
import { syncCurrentEmployeeOffice } from "./office-history";
import { assertSuperAdmin, type Actor } from "./permissions";
import {
  assignmentSchema,
  departmentSchema,
  driveCostSchema,
  driveCostUpdateSchema,
  holidaySchema,
  networkSchema,
  officeAssignmentSchema,
  officeSchema,
  policySchema,
  shiftSchema,
  utcDate,
} from "./validation";

const missing = () =>
  new DomainError("NOT_FOUND", "The requested record was not found.", 404);

export async function saveDepartment(actor: Actor, raw: unknown, id?: string) {
  authorizeRole(actor.role, "ADMIN");
  const input = id
    ? departmentSchema.partial().parse(raw)
    : departmentSchema.parse(raw);
  return db.$transaction(async (tx) => {
    const previous = id
      ? await tx.department.findUnique({ where: { id } })
      : null;
    if (id && !previous) throw missing();
    const result = id
      ? await tx.department.update({ where: { id }, data: input })
      : await tx.department.create({ data: departmentSchema.parse(input) });
    await writeAudit(
      actor.id,
      id ? "DEPARTMENT_UPDATED" : "DEPARTMENT_CREATED",
      "Department",
      result.id,
      previous ?? undefined,
      result,
      tx,
    );
    return result;
  });
}

export async function getOfficePolicyDefaults(actor: Actor) {
  authorizeRole(actor.role, "ADMIN");
  const setting = await db.systemSetting.findUnique({
    where: { key: "attendance.defaultPolicy" },
  });
  return policySchema.parse(
    setting?.value ?? {
      requireWebAuthn: true,
      requireGeofence: true,
      requireOfficeNetwork: true,
      requireApprovedDevice: true,
      maximumGpsAccuracyMeters: 50,
    },
  );
}

export async function saveOffice(actor: Actor, raw: unknown, id?: string) {
  authorizeRole(actor.role, "ADMIN");
  const defaults = id ? {} : await getOfficePolicyDefaults(actor);
  const input = id
    ? officeSchema.partial().parse(raw)
    : officeSchema.parse({ ...defaults, ...zObject(raw) });
  const createInput = id ? null : officeSchema.parse(input);
  const createData = createInput
    ? {
        name: createInput.name,
        address: createInput.address,
        latitude: createInput.latitude,
        longitude: createInput.longitude,
        geofenceRadiusMeters: createInput.geofenceRadiusMeters,
        timezone: createInput.timezone,
        active: createInput.active,
        requireWebAuthn: createInput.requireWebAuthn,
        requireGeofence: createInput.requireGeofence,
        requireOfficeNetwork: createInput.requireOfficeNetwork,
        requireApprovedDevice: createInput.requireApprovedDevice,
        maximumGpsAccuracyMeters: createInput.maximumGpsAccuracyMeters,
        weekendDays: createInput.weekendDays,
      }
    : null;
  const effectiveDate = input.effectiveDate ?? configuredBusinessDate();
  if (!id && effectiveDate > configuredBusinessDate())
    throw new DomainError(
      "INVALID_EFFECTIVE_DATE",
      "A new office's initial policy cannot start in the future.",
      409,
    );
  return db.$transaction(async (tx) => {
    if (id)
      await tx.$queryRaw`SELECT id FROM "Office" WHERE id = ${id} FOR UPDATE`;
    const previous = id ? await tx.office.findUnique({ where: { id } }) : null;
    if (id && !previous) throw missing();
    const {
      effectiveDate: inputEffectiveDate,
      timezone,
      weekendDays,
      ...otherFields
    } = input;
    void inputEffectiveDate;
    const policyChanged = timezone !== undefined || weekendDays !== undefined;
    const result = id
      ? Object.keys(otherFields).length
        ? await tx.office.update({
            where: { id },
            data: {
              ...otherFields,
              // Policy changes are versioned below. Do not let a historical or
              // future edit rewrite today's fast-path policy.
            },
          })
        : previous!
      : await tx.office.create({
          data: createData!,
        });
    let current = result;
    let policyVersion = null;
    let previousPolicyVersion = null;
    if (!id) {
      policyVersion = await tx.officePolicyVersion.create({
        data: {
          officeId: result.id,
          effectiveDate: utcDate(effectiveDate),
          timezone: result.timezone,
          weekendDays: result.weekendDays,
          createdById: actor.id,
        },
      });
    } else if (id && policyChanged) {
      const previousOffice = previous!;
      const versionDate = utcDate(effectiveDate);
      previousPolicyVersion = await tx.officePolicyVersion.findUnique({
        where: {
          officeId_effectiveDate: {
            officeId: result.id,
            effectiveDate: versionDate,
          },
        },
      });
      policyVersion = await tx.officePolicyVersion.upsert({
        where: {
          officeId_effectiveDate: {
            officeId: result.id,
            effectiveDate: versionDate,
          },
        },
        update: {
          timezone: timezone ?? previousOffice.timezone,
          weekendDays: weekendDays ?? previousOffice.weekendDays,
          createdById: actor.id,
        },
        create: {
          officeId: result.id,
          effectiveDate: versionDate,
          timezone: timezone ?? previousOffice.timezone,
          weekendDays: weekendDays ?? previousOffice.weekendDays,
          createdById: actor.id,
        },
      });
      const today = utcDate(configuredBusinessDate());
      const effective = await tx.officePolicyVersion.findFirst({
        where: { officeId: result.id, effectiveDate: { lte: today } },
        orderBy: [{ effectiveDate: "desc" }, { id: "desc" }],
      });
      if (effective)
        current = await tx.office.update({
          where: { id: result.id },
          data: {
            timezone: effective.timezone,
            weekendDays: effective.weekendDays,
          },
        });
    }
    if (previous && previous.timezone !== current.timezone)
      await tx.shift.updateMany({
        where: { officeId: current.id },
        data: { timezone: current.timezone },
      });
    await writeAudit(
      actor.id,
      id ? "OFFICE_UPDATED" : "OFFICE_CREATED",
      "Office",
      current.id,
      previous ?? undefined,
      current,
      tx,
    );
    if (
      previous &&
      [
        "requireWebAuthn",
        "requireGeofence",
        "requireOfficeNetwork",
        "requireApprovedDevice",
        "maximumGpsAccuracyMeters",
      ].some(
        (key) =>
          previous[key as keyof typeof previous] !==
          current[key as keyof typeof current],
      )
    ) {
      await writeAudit(
        actor.id,
        "ATTENDANCE_POLICY_MODIFIED",
        "Office",
        current.id,
        previous,
        current,
        tx,
      );
    }
    if (policyVersion) {
      await writeAudit(
        actor.id,
        "ATTENDANCE_POLICY_VERSIONED",
        "OfficePolicyVersion",
        policyVersion.id,
        previousPolicyVersion ?? undefined,
        policyVersion,
        tx,
      );
    }
    return current;
  });
}

function zObject(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new DomainError("INVALID_INPUT", "An object is required.");
  return raw as Record<string, unknown>;
}

export async function saveNetwork(actor: Actor, raw: unknown, id?: string) {
  authorizeRole(actor.role, "ADMIN");
  const input = id
    ? networkSchema.partial().parse(raw)
    : networkSchema.parse(raw);
  return db.$transaction(async (tx) => {
    const previous = id
      ? await tx.officeNetwork.findUnique({ where: { id } })
      : null;
    if (id && !previous) throw missing();
    if (
      input.officeId &&
      !(await tx.office.findUnique({ where: { id: input.officeId } }))
    )
      throw new DomainError("OFFICE_UNAVAILABLE", "Office not found.");
    const result = id
      ? await tx.officeNetwork.update({ where: { id }, data: input })
      : await tx.officeNetwork.create({ data: networkSchema.parse(input) });
    await writeAudit(
      actor.id,
      id ? "NETWORK_UPDATED" : "NETWORK_CREATED",
      "OfficeNetwork",
      result.id,
      previous ?? undefined,
      result,
      tx,
    );
    return result;
  });
}

export async function saveShift(actor: Actor, raw: unknown, id?: string) {
  authorizeRole(actor.role, "ADMIN");
  return db.$transaction(async (tx) => {
    const previous = id ? await tx.shift.findUnique({ where: { id } }) : null;
    if (id && !previous) throw missing();
    const fields = previous
      ? {
          name: previous.name,
          startTime: previous.startTime,
          endTime: previous.endTime,
          officeId: previous.officeId,
          unpaidBreakMinutes: previous.unpaidBreakMinutes,
          graceMinutes: previous.graceMinutes,
          halfDayThreshold: previous.halfDayThreshold,
          timezone: previous.timezone,
          active: previous.active,
        }
      : {};
    if (typeof raw !== "object" || raw === null || Array.isArray(raw))
      throw new DomainError("INVALID_INPUT", "An object is required.");
    const input = shiftSchema.parse({ ...fields, ...raw });
    if (input.officeId) {
      const office = await tx.office.findUnique({
        where: { id: input.officeId },
      });
      if (!office?.active)
        throw new DomainError("OFFICE_UNAVAILABLE", "Choose an active office.");
      // Office schedules always use that office's business timezone.
      input.timezone = office.timezone;
      if (id) {
        const incompatible = await tx.employeeShift.findFirst({
          where: {
            shiftId: id,
            employee: { officeId: { not: input.officeId } },
          },
          select: { id: true },
        });
        if (incompatible)
          throw new DomainError(
            "SHIFT_OFFICE_MISMATCH",
            "This shift is assigned to an employee in another office.",
            409,
          );
      }
    }
    const result = id
      ? await tx.shift.update({ where: { id }, data: input })
      : await tx.shift.create({ data: input });
    await writeAudit(
      actor.id,
      id ? "SHIFT_UPDATED" : "SHIFT_CREATED",
      "Shift",
      result.id,
      previous ?? undefined,
      result,
      tx,
    );
    return result;
  });
}

export async function saveAssignment(actor: Actor, raw: unknown, id?: string) {
  authorizeRole(actor.role, "ADMIN");
  const input = assignmentSchema.parse(raw);
  const startDate = utcDate(input.startDate);
  const endDate = input.endDate ? utcDate(input.endDate) : null;
  return db.$transaction(
    async (tx) => {
      const previous = id
        ? await tx.employeeShift.findUnique({ where: { id } })
        : null;
      if (id && !previous) throw missing();
      if (previous && !previous.employeeId)
        throw new DomainError(
          "EMPLOYEE_DELETED",
          "This employee was deleted. The shift assignment is retained as history.",
          409,
        );
      if (previous?.employeeId && previous.employeeId !== input.employeeId)
        throw new DomainError(
          "EMPLOYEE_ASSIGNMENT_IMMUTABLE",
          "A shift assignment cannot be moved to another employee.",
          409,
        );
      await tx.$queryRaw`SELECT id FROM "Employee" WHERE id = ${input.employeeId} FOR UPDATE`;
      const employee = await tx.employee.findUnique({
        where: { id: input.employeeId },
        include: { user: true },
      });
      const shift = await tx.shift.findUnique({ where: { id: input.shiftId } });
      if (!employee || employee.user.status !== "ACTIVE")
        throw new DomainError(
          "EMPLOYEE_UNAVAILABLE",
          "Choose an active employee.",
        );
      if (!shift?.active)
        throw new DomainError("SHIFT_UNAVAILABLE", "Choose an active shift.");
      if (shift.officeId) {
        const officeAssignments = await tx.employeeOfficeAssignment.findMany({
          where: {
            employeeId: employee.id,
            startDate: {
              lte: endDate ?? new Date("9999-12-31T00:00:00.000Z"),
            },
            OR: [{ endDate: null }, { endDate: { gte: startDate } }],
          },
          select: { officeId: true },
        });
        const officeIds = new Set(
          officeAssignments.length
            ? officeAssignments.map((assignment) => assignment.officeId)
            : [employee.officeId],
        );
        if (!officeIds.has(shift.officeId))
          throw new DomainError(
            "SHIFT_OFFICE_MISMATCH",
            "Choose a shift for the employee's office during this assignment.",
            409,
          );
      }
      const overlap = await tx.employeeShift.findFirst({
        where: {
          employeeId: input.employeeId,
          ...(id ? { id: { not: id } } : {}),
          startDate: {
            lte: endDate ?? new Date("9999-12-31T00:00:00.000Z"),
          },
          OR: [{ endDate: null }, { endDate: { gte: startDate } }],
        },
      });
      if (overlap)
        throw new DomainError(
          "OVERLAPPING_SHIFT",
          "This employee already has a shift during this date range.",
          409,
        );
      const data = {
        employeeId: input.employeeId,
        shiftId: input.shiftId,
        startDate,
        endDate,
      };
      const result = id
        ? await tx.employeeShift.update({ where: { id }, data })
        : await tx.employeeShift.create({ data });
      await writeAudit(
        actor.id,
        "SHIFT_ASSIGNED",
        "EmployeeShift",
        result.id,
        previous ?? undefined,
        result,
        tx,
      );
      return result;
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );
}

export async function saveOfficeAssignment(
  actor: Actor,
  raw: unknown,
  id?: string,
) {
  authorizeRole(actor.role, "ADMIN");
  const input = officeAssignmentSchema.parse(raw);
  const startDate = utcDate(input.startDate);
  const endDate = input.endDate ? utcDate(input.endDate) : null;
  return db.$transaction(
    async (tx) => {
      const previous = id
        ? await tx.employeeOfficeAssignment.findUnique({ where: { id } })
        : null;
      if (id && !previous) throw missing();
      if (previous && !previous.employeeId)
        throw new DomainError(
          "EMPLOYEE_DELETED",
          "This employee assignment is retained as history and cannot be moved.",
          409,
        );
      if (previous?.employeeId && previous.employeeId !== input.employeeId)
        throw new DomainError(
          "EMPLOYEE_ASSIGNMENT_IMMUTABLE",
          "An office history row cannot be moved to another employee.",
          409,
        );
      await tx.$queryRaw`SELECT id FROM "Employee" WHERE id = ${input.employeeId} FOR UPDATE`;
      const employee = await tx.employee.findUnique({
        where: { id: input.employeeId },
        include: { user: true },
      });
      const office = await tx.office.findUnique({
        where: { id: input.officeId },
      });
      if (!employee)
        throw new DomainError(
          "EMPLOYEE_UNAVAILABLE",
          "Choose an existing employee.",
        );
      if (!office)
        throw new DomainError(
          "OFFICE_UNAVAILABLE",
          "Choose an existing office.",
        );
      const today = utcDate(configuredBusinessDate());
      const coversToday = startDate <= today && (!endDate || endDate >= today);
      if (coversToday && !office.active)
        throw new DomainError(
          "OFFICE_UNAVAILABLE",
          "The current office assignment must use an active office.",
        );
      const overlap = await tx.employeeOfficeAssignment.findFirst({
        where: {
          employeeId: input.employeeId,
          ...(id ? { id: { not: id } } : {}),
          startDate: { lte: endDate ?? new Date("9999-12-31T00:00:00.000Z") },
          OR: [{ endDate: null }, { endDate: { gte: startDate } }],
        },
      });
      if (overlap)
        throw new DomainError(
          "OVERLAPPING_OFFICE_ASSIGNMENT",
          "This employee already has an office assignment during that date range.",
          409,
        );
      const data = {
        employeeId: input.employeeId,
        officeId: input.officeId,
        startDate,
        endDate,
        ...(id ? {} : { createdById: actor.id }),
      };
      const result = id
        ? await tx.employeeOfficeAssignment.update({ where: { id }, data })
        : await tx.employeeOfficeAssignment.create({ data });
      await syncCurrentEmployeeOffice(tx, input.employeeId, today);
      await writeAudit(
        actor.id,
        id ? "OFFICE_ASSIGNMENT_UPDATED" : "OFFICE_ASSIGNMENT_CREATED",
        "EmployeeOfficeAssignment",
        result.id,
        previous ?? undefined,
        result,
        tx,
      );
      return result;
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );
}

export async function saveHoliday(actor: Actor, raw: unknown, id?: string) {
  authorizeRole(actor.role, "ADMIN");
  const input = holidaySchema.parse(raw);
  const data = {
    name: input.name,
    date: utcDate(input.date),
    officeId: input.officeId || null,
  };
  return db.$transaction(
    async (tx) => {
      const previous = id
        ? await tx.holiday.findUnique({ where: { id } })
        : null;
      if (id && !previous) throw missing();
      if (
        await tx.holiday.findFirst({
          where: {
            date: data.date,
            officeId: data.officeId,
            ...(id ? { id: { not: id } } : {}),
          },
        })
      )
        throw new DomainError(
          "DUPLICATE_HOLIDAY",
          "A holiday already exists for this office and date.",
          409,
        );
      const result = id
        ? await tx.holiday.update({ where: { id }, data })
        : await tx.holiday.create({ data });
      await writeAudit(
        actor.id,
        id ? "HOLIDAY_UPDATED" : "HOLIDAY_CREATED",
        "Holiday",
        result.id,
        previous ?? undefined,
        result,
        tx,
      );
      return result;
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );
}

export async function saveDriveCost(actor: Actor, raw: unknown, id?: string) {
  authorizeRole(actor.role, "MANAGE_DRIVER");
  const input = (id ? driveCostUpdateSchema : driveCostSchema).parse(raw);
  if (input.paymentStatus !== undefined) assertSuperAdmin(actor);
  const data =
    "date" in input
      ? driveCostData(input)
      : { paymentStatus: input.paymentStatus };

  return db.$transaction(async (tx) => {
    const previous = id
      ? await tx.driveCost.findUnique({ where: { id } })
      : null;
    if (id && !previous) throw missing();
    const result = id
      ? await tx.driveCost.update({ where: { id }, data })
      : await tx.driveCost.create({
          data: {
            ...driveCostData(driveCostSchema.parse(raw)),
            createdById: actor.id,
          },
        });
    await writeAudit(
      actor.id,
      id ? "DRIVE_COST_UPDATED" : "DRIVE_COST_CREATED",
      "DriveCost",
      result.id,
      previous ?? undefined,
      result,
      tx,
    );
    return result;
  });
}

function driveCostData(input: ReturnType<typeof driveCostSchema.parse>) {
  return {
    date: utcDate(input.date),
    destinationFrom: input.destinationFrom,
    destinationTo: input.destinationTo,
    isRoundTrip: input.isRoundTrip,
    rateType: input.rateType,
    ...calculateDriveCost(
      input.kilometers,
      input.rateType,
      input.date,
      input.isRoundTrip,
    ),
    ...(input.paymentStatus !== undefined
      ? { paymentStatus: input.paymentStatus }
      : {}),
  };
}

export async function removeCatalogRecord(
  actor: Actor,
  resource: string,
  id: string,
) {
  authorizeRole(
    actor.role,
    resource === "drive-costs" ? "MANAGE_DRIVER" : "ADMIN",
  );
  return db.$transaction(async (tx) => {
    let previous: unknown;
    try {
      switch (resource) {
        case "departments":
          previous = await tx.department.delete({ where: { id } });
          break;
        case "offices":
          previous = await tx.office.delete({ where: { id } });
          break;
        case "networks":
          previous = await tx.officeNetwork.delete({ where: { id } });
          break;
        case "shifts":
          previous = await tx.shift.delete({ where: { id } });
          break;
        case "assignments":
          previous = await tx.employeeShift.delete({ where: { id } });
          break;
        case "holidays":
          previous = await tx.holiday.delete({ where: { id } });
          break;
        case "drive-costs":
          previous = await tx.driveCost.delete({ where: { id } });
          break;
        default:
          throw new DomainError(
            "METHOD_NOT_ALLOWED",
            "This record cannot be deleted.",
            405,
          );
      }
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2003"
      ) {
        const messages: Record<string, string> = {
          departments:
            "This department cannot be deleted while employees belong to it. Reassign those employees first.",
          offices:
            "This office cannot be deleted while employees, attendance, or holidays reference it. Reassign employees and remove holiday links first; offices with attendance history must be kept.",
          shifts:
            "This shift cannot be deleted while employee assignments or attendance reference it. Remove assignments first; shifts with attendance history must be kept.",
        };
        throw new DomainError(
          "REFERENCE_CONFLICT",
          messages[resource] ??
            "This record cannot be deleted because other records reference it.",
          409,
        );
      }
      throw error;
    }
    await writeAudit(
      actor.id,
      resource === "drive-costs" ? "DRIVE_COST_DELETED" : "RECORD_REMOVED",
      resource === "drive-costs" ? "DriveCost" : resource,
      id,
      previous,
      undefined,
      tx,
    );
    return { id };
  });
}

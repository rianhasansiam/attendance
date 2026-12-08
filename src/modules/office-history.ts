export type OfficePolicyShape = {
  id: string;
  name: string;
  timezone: string;
  weekendDays: number[];
};

export type OfficeAssignmentShape = {
  officeId: string;
  startDate: Date;
  endDate: Date | null;
  office?: OfficePolicyShape;
};

export type OfficePolicyVersionShape = {
  officeId: string;
  effectiveDate: Date;
  timezone: string;
  weekendDays: readonly number[];
};

export function dateKey(value: Date) {
  return value.toISOString().slice(0, 10);
}

export function isDateInRange(
  date: Date,
  startDate: Date,
  endDate: Date | null,
) {
  return (
    dateKey(startDate) <= dateKey(date) &&
    (!endDate || dateKey(endDate) >= dateKey(date))
  );
}

export function officeAssignmentAt<T extends OfficeAssignmentShape>(
  assignments: readonly T[] | undefined,
  date: Date,
) {
  return (
    assignments
      ?.filter((assignment) =>
        isDateInRange(date, assignment.startDate, assignment.endDate),
      )
      .sort(
        (left, right) => right.startDate.valueOf() - left.startDate.valueOf(),
      )[0] ?? null
  );
}

export function officePolicyAt<T extends OfficePolicyVersionShape>(
  office: OfficePolicyShape,
  versions: readonly T[] | undefined,
  date: Date,
): OfficePolicyShape {
  const version = versions
    ?.filter(
      (candidate) =>
        candidate.officeId === office.id &&
        dateKey(candidate.effectiveDate) <= dateKey(date),
    )
    .sort(
      (left, right) =>
        right.effectiveDate.valueOf() - left.effectiveDate.valueOf(),
    )[0];
  return version
    ? {
        ...office,
        timezone: version.timezone,
        weekendDays: [...version.weekendDays],
      }
    : office;
}

export function officeAt<T extends OfficeAssignmentShape>(
  currentOffice: OfficePolicyShape,
  assignments: readonly T[] | undefined,
  versions: readonly OfficePolicyVersionShape[] | undefined,
  date: Date,
): OfficePolicyShape {
  const assignment = officeAssignmentAt(assignments, date);
  const assignedOffice = assignment?.office ?? currentOffice;
  return officePolicyAt(assignedOffice, versions, date);
}

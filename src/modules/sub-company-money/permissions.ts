import { DomainError } from "@/lib/errors";

type SubCompanyMoneyAccess = {
  role: string;
  email?: string | null;
  status?: string;
};

export function canAccessSubCompanyMoney(
  actor: SubCompanyMoneyAccess,
): boolean {
  return (
    (actor.status === undefined || actor.status === "ACTIVE") &&
    (actor.role === "SUPER_ADMIN" ||
      actor.email?.trim().toLowerCase() === "sahriasayeed@gmail.com")
  );
}

export function authorizeSubCompanyMoney(
  actor: SubCompanyMoneyAccess & { id: string },
): void {
  if (!actor.id || !canAccessSubCompanyMoney(actor))
    throw new DomainError(
      "FORBIDDEN",
      "You do not have access to Sub company Money.",
      403,
    );
}

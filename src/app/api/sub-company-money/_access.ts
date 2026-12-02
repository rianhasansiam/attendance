import "server-only";
import { requireUser } from "@/lib/auth";
import { assertSameOrigin, rateLimit } from "@/lib/security";
import { authorizeSubCompanyMoney } from "@/modules/sub-company-money/permissions";

export async function requireSubCompanyMoneyActor(mutation?: Request) {
  if (mutation) assertSameOrigin(mutation);
  const actor = await requireUser();
  authorizeSubCompanyMoney(actor);
  if (mutation) await rateLimit(`sub-company-money-write:${actor.id}`, 120, 60);
  return actor;
}

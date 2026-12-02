import { api, readJson } from "@/lib/api";
import { assertSuperAdmin } from "@/modules/management/permissions";
import { idSchema } from "@/modules/management/validation";
import { subCompanyMoneyApproveSchema } from "@/modules/sub-company-money/contracts";
import { approveSubCompanyMoneyTransaction } from "@/modules/sub-company-money/service";
import { requireSubCompanyMoneyActor } from "../../_access";

type Context = { params: Promise<{ id: string }> };

export function POST(request: Request, context: Context) {
  return api(async () => {
    const actor = await requireSubCompanyMoneyActor(request);
    assertSuperAdmin(actor);
    return approveSubCompanyMoneyTransaction(
      actor,
      idSchema.parse((await context.params).id),
      await readJson(request, subCompanyMoneyApproveSchema),
    );
  });
}

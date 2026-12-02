import { api, readJson } from "@/lib/api";
import { idSchema } from "@/modules/management/validation";
import {
  subCompanyMoneyUpdateSchema,
  subCompanyMoneyDeleteSchema,
} from "@/modules/sub-company-money/contracts";
import {
  updateSubCompanyMoneyTransaction,
  deleteSubCompanyMoneyTransaction,
} from "@/modules/sub-company-money/service";
import { requireSubCompanyMoneyActor } from "../_access";

type Context = { params: Promise<{ id: string }> };

export function PATCH(request: Request, context: Context) {
  return api(async () => {
    const actor = await requireSubCompanyMoneyActor(request);
    return updateSubCompanyMoneyTransaction(
      actor,
      idSchema.parse((await context.params).id),
      await readJson(request, subCompanyMoneyUpdateSchema),
    );
  });
}

export function DELETE(request: Request, context: Context) {
  return api(async () => {
    const actor = await requireSubCompanyMoneyActor(request);
    return deleteSubCompanyMoneyTransaction(
      actor,
      idSchema.parse((await context.params).id),
      await readJson(request, subCompanyMoneyDeleteSchema),
    );
  });
}

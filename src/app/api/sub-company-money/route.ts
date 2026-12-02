import { api, readJson } from "@/lib/api";
import {
  subCompanyMoneyInputSchema,
  subCompanyMoneyListSchema,
} from "@/modules/sub-company-money/contracts";
import {
  getSubCompanyMoneyOverview,
  recordSubCompanyMoneyTransaction,
} from "@/modules/sub-company-money/service";
import { requireSubCompanyMoneyActor } from "./_access";

export function GET(request: Request) {
  return api(async () => {
    const actor = await requireSubCompanyMoneyActor();
    const query = subCompanyMoneyListSchema.parse(
      Object.fromEntries(new URL(request.url).searchParams),
    );
    return getSubCompanyMoneyOverview(actor, query);
  });
}

export function POST(request: Request) {
  return api(async () => {
    const actor = await requireSubCompanyMoneyActor(request);
    return recordSubCompanyMoneyTransaction(
      actor,
      await readJson(request, subCompanyMoneyInputSchema),
    );
  });
}

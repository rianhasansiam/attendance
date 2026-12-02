import { z } from "zod";
import { companyMoneyInputSchema } from "@/modules/company-money/contracts";

export type SubCompanyMoneyStatus = "PENDING" | "APPROVED";
export type SubCompanyMoneyPerson = {
  id?: string;
  name: string | null;
  email: string;
};
export type SubCompanyMoneyTransactionRecord = {
  id: string;
  version: number;
  amount: string;
  date: string;
  note: string | null;
  status: SubCompanyMoneyStatus;
  createdAt: string;
  updatedAt: string;
  createdBy: SubCompanyMoneyPerson | null;
  approvedAt: string | null;
  approvedBy: SubCompanyMoneyPerson | null;
  companyMoneyTransactionId: string | null;
};
export type SubCompanyMoneyOverview = {
  items: SubCompanyMoneyTransactionRecord[];
  total: number;
  page: number;
  pageSize: number;
  summary: {
    balance: string;
    totalReceived: string;
    totalTransferred: string;
    pendingCount: number;
  };
};

// Match the destination ledger's exact decimal limits before a transfer occurs.
const fields = {
  requestId: z.uuid(),
  amount: companyMoneyInputSchema.shape.amount,
  date: companyMoneyInputSchema.shape.date,
  note: z.string().trim().max(500).optional(),
};
export const subCompanyMoneyInputSchema = z.object(fields).strict();
export const subCompanyMoneyUpdateSchema = subCompanyMoneyInputSchema.extend({
  expectedVersion: z.number().int().min(1).max(2147483646),
});
export const subCompanyMoneyDeleteSchema = z
  .object({
    requestId: z.uuid(),
    expectedVersion: z.number().int().min(1).max(2147483647),
  })
  .strict();
export const subCompanyMoneyApproveSchema = z
  .object({
    requestId: z.uuid(),
    expectedVersion: z.number().int().min(1).max(2147483646),
  })
  .strict();

function pageNumber(maximum: number, fallback: number) {
  return z
    .union([
      z.number(),
      z
        .string()
        .regex(/^\d{1,6}$/)
        .transform(Number),
    ])
    .pipe(z.number().int().min(1).max(maximum))
    .default(fallback);
}
export const subCompanyMoneyListSchema = z
  .object({
    page: pageNumber(100000, 1),
    pageSize: pageNumber(100, 20),
    search: z.string().trim().max(200).optional(),
    status: z.enum(["PENDING", "APPROVED"]).optional(),
    from: companyMoneyInputSchema.shape.date.optional(),
    to: companyMoneyInputSchema.shape.date.optional(),
  })
  .strict()
  .refine((value) => !value.from || !value.to || value.from <= value.to, {
    message: "The start date must be on or before the end date.",
    path: ["to"],
  });

export type SubCompanyMoneyInput = z.input<typeof subCompanyMoneyInputSchema>;
export type SubCompanyMoneyUpdateInput = z.input<
  typeof subCompanyMoneyUpdateSchema
>;
export type SubCompanyMoneyDeleteInput = z.input<
  typeof subCompanyMoneyDeleteSchema
>;
export type SubCompanyMoneyApproveInput = z.input<
  typeof subCompanyMoneyApproveSchema
>;
export type SubCompanyMoneyListArgs = z.input<typeof subCompanyMoneyListSchema>;

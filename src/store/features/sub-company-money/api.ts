import { baseApi } from "@/store/api/base-api";
import type {
  SubCompanyMoneyApproveInput,
  SubCompanyMoneyDeleteInput,
  SubCompanyMoneyInput,
  SubCompanyMoneyListArgs,
  SubCompanyMoneyOverview,
  SubCompanyMoneyTransactionRecord,
  SubCompanyMoneyUpdateInput,
} from "@/modules/sub-company-money/contracts";

const changedTags = ["SubCompanyMoney", "CompanyMoney", "Audit"] as const;

export const subCompanyMoneyApi = baseApi.injectEndpoints({
  endpoints: (build) => ({
    subCompanyMoney: build.query<
      SubCompanyMoneyOverview,
      SubCompanyMoneyListArgs
    >({
      query: (params) => ({ url: "/api/sub-company-money", params }),
      providesTags: ["SubCompanyMoney"],
    }),
    addSubCompanyMoney: build.mutation<
      SubCompanyMoneyTransactionRecord,
      SubCompanyMoneyInput
    >({
      query: (body) => ({
        url: "/api/sub-company-money",
        method: "POST",
        body,
      }),
      invalidatesTags: (_result, error) => (error ? [] : changedTags),
    }),
    editSubCompanyMoney: build.mutation<
      SubCompanyMoneyTransactionRecord,
      { id: string; input: SubCompanyMoneyUpdateInput }
    >({
      query: ({ id, input }) => ({
        url: `/api/sub-company-money/${encodeURIComponent(id)}`,
        method: "PATCH",
        body: input,
      }),
      invalidatesTags: (_result, error) => (error ? [] : changedTags),
    }),
    deleteSubCompanyMoney: build.mutation<
      { id: string },
      { id: string; input: SubCompanyMoneyDeleteInput }
    >({
      query: ({ id, input }) => ({
        url: `/api/sub-company-money/${encodeURIComponent(id)}`,
        method: "DELETE",
        body: input,
      }),
      invalidatesTags: (_result, error) => (error ? [] : changedTags),
    }),
    approveSubCompanyMoney: build.mutation<
      SubCompanyMoneyTransactionRecord,
      { id: string; input: SubCompanyMoneyApproveInput }
    >({
      query: ({ id, input }) => ({
        url: `/api/sub-company-money/${encodeURIComponent(id)}/approve`,
        method: "POST",
        body: input,
      }),
      invalidatesTags: (_result, error) => (error ? [] : changedTags),
    }),
  }),
});

export const {
  useSubCompanyMoneyQuery,
  useAddSubCompanyMoneyMutation,
  useEditSubCompanyMoneyMutation,
  useDeleteSubCompanyMoneyMutation,
  useApproveSubCompanyMoneyMutation,
} = subCompanyMoneyApi;

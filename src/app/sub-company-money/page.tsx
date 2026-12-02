import { Suspense } from "react";
import { connection } from "next/server";
import { redirect } from "next/navigation";
import { AppShell } from "@/components/app-shell";
import { SubCompanyMoneyWorkspace } from "@/components/sub-company-money-workspace";
import WorkspaceLoading from "@/components/workspace-loading";
import { FeatureMessages } from "@/i18n/feature-messages";
import { requireUser } from "@/lib/auth";
import { DomainError } from "@/lib/errors";
import { authorizeSubCompanyMoney } from "@/modules/sub-company-money/permissions";
import { StoreProvider } from "@/store/provider";

export default function SubCompanyMoneyPage() {
  return (
    <Suspense fallback={<WorkspaceLoading />}>
      <AuthorizedSubCompanyMoney />
    </Suspense>
  );
}

async function AuthorizedSubCompanyMoney() {
  await connection();
  const user = await subCompanyMoneyUser();
  return (
    <FeatureMessages namespaces={["subCompanyMoney"]}>
      <StoreProvider
        identity={{
          id: user.id,
          role: user.role,
          sessionId: user.sessionId,
          expires: user.sessionExpires,
        }}
      >
        <AppShell
          mode={
            user.role === "SUPER_ADMIN" || user.role === "ADMIN"
              ? "admin"
              : "employee"
          }
          user={{
            id: user.id,
            profileSlug: user.profileSlug,
            name: user.name,
            email: user.email,
            role: user.role,
            image: user.image,
            hasEmployeeProfile: !!user.employee,
          }}
        >
          <SubCompanyMoneyWorkspace canApprove={user.role === "SUPER_ADMIN"} />
        </AppShell>
      </StoreProvider>
    </FeatureMessages>
  );
}

async function subCompanyMoneyUser() {
  try {
    const user = await requireUser();
    authorizeSubCompanyMoney(user);
    return user;
  } catch (error) {
    if (error instanceof DomainError)
      redirect(error.status === 401 ? "/login" : "/forbidden");
    throw error;
  }
}

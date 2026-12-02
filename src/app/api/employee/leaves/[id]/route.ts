import { api } from "@/lib/api";
import { requireEmployee } from "@/lib/auth";
import { assertSameOrigin } from "@/lib/security";
import { leaveRequestsDisabled } from "@/modules/leave/disabled";

export function DELETE(request: Request) {
  return api(async () => {
    assertSameOrigin(request);
    await requireEmployee();
    leaveRequestsDisabled();
  });
}

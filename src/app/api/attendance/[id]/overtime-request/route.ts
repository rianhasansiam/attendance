import { api, readJson } from "@/lib/api";
import { requireEmployee } from "@/lib/auth";
import { assertSameOrigin, rateLimit } from "@/lib/security";
import {
  overtimeSubmissionSchema,
  submitOvertimeRequest,
} from "@/modules/attendance/overtime-submission";

export function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  return api(async () => {
    assertSameOrigin(request);
    const actor = await requireEmployee();
    await rateLimit(`attendance-overtime-reason:${actor.id}`, 15, 60);
    return submitOvertimeRequest(
      actor,
      (await context.params).id,
      await readJson(request, overtimeSubmissionSchema),
    );
  });
}

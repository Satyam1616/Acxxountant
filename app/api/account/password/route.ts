import { requireSession } from "@/lib/auth";
import { changeOwnPassword, changePasswordSchema } from "@/lib/auth/users";
import { errorResponse, sessionResponse } from "@/lib/http";
import { enforceRateLimit } from "@/lib/rate-limit";

export const runtime = "nodejs";

export async function POST(request: Request) {
  try {
    const session = await requireSession(request);
    enforceRateLimit(`change-password:${session.email}`, 5, 15 * 60_000);
    const input = changePasswordSchema.parse(await request.json());
    return sessionResponse(
      await changeOwnPassword(session, input.currentPassword, input.newPassword),
    );
  } catch (error) {
    return errorResponse(error);
  }
}

import { setPasswordSchema, setPasswordWithToken } from "@/lib/auth/users";
import { errorResponse, sessionResponse } from "@/lib/http";
import { clientAddress, enforceRateLimit } from "@/lib/rate-limit";

export const runtime = "nodejs";

/** Public: accept an invite or reset link by choosing a password, then sign in. */
export async function POST(request: Request) {
  try {
    enforceRateLimit(`set-password:${clientAddress(request)}`, 10, 10 * 60_000);
    if (request.headers.get("sec-fetch-site") === "cross-site")
      return Response.json(
        { error: "Cross-origin requests are not allowed", code: "origin_mismatch" },
        { status: 403 },
      );
    const input = setPasswordSchema.parse(await request.json());
    return sessionResponse(await setPasswordWithToken(input.token, input.password));
  } catch (error) {
    return errorResponse(error);
  }
}

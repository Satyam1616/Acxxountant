import { authenticate, loginSchema } from "@/lib/auth";
import { errorResponse, sessionResponse } from "@/lib/http";
import { clientAddress, enforceRateLimit } from "@/lib/rate-limit";

export const runtime = "nodejs";

export async function POST(request: Request) {
  try {
    enforceRateLimit(`login:${clientAddress(request)}`, 10, 60_000);
    const input = loginSchema.parse(await request.json());
    // A second limit per account slows password guessing spread across many addresses.
    enforceRateLimit(`login-email:${input.email.trim().toLowerCase()}`, 20, 15 * 60_000);
    return sessionResponse(await authenticate(input.email, input.password));
  } catch (error) {
    return errorResponse(error);
  }
}

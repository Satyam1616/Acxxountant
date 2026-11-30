import { requireSession } from "@/lib/auth";
import { appBaseUrl, reviewAccessRequest, reviewAccessRequestSchema } from "@/lib/auth/users";
import { errorResponse } from "@/lib/http";

export const runtime = "nodejs";

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireSession(request, ["admin"]);
    const input = reviewAccessRequestSchema.parse(await request.json());
    const { id } = await context.params;
    return Response.json(await reviewAccessRequest(id, input, session, appBaseUrl(request)), {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    return errorResponse(error);
  }
}

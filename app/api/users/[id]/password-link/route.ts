import { requireSession } from "@/lib/auth";
import { appBaseUrl, createPasswordLink } from "@/lib/auth/users";
import { errorResponse } from "@/lib/http";

export const runtime = "nodejs";

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireSession(request, ["admin"]);
    const { id } = await context.params;
    return Response.json(
      { link: await createPasswordLink(id, session, appBaseUrl(request)) },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    return errorResponse(error);
  }
}

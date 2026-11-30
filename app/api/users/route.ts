import { requireSession } from "@/lib/auth";
import { appBaseUrl, inviteSchema, inviteUser, listTeam } from "@/lib/auth/users";
import { errorResponse, jsonSafe } from "@/lib/http";

export const runtime = "nodejs";

export async function GET(request: Request) {
  try {
    await requireSession(request, ["admin"]);
    return jsonSafe(await listTeam());
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const session = await requireSession(request, ["admin"]);
    const input = inviteSchema.parse(await request.json());
    return Response.json(await inviteUser(input, session, appBaseUrl(request)), {
      status: 201,
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    return errorResponse(error);
  }
}

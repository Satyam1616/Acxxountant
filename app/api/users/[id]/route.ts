import { requireSession } from "@/lib/auth";
import { updateUser, updateUserSchema } from "@/lib/auth/users";
import { errorResponse, jsonSafe } from "@/lib/http";

export const runtime = "nodejs";

export async function PATCH(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireSession(request, ["admin"]);
    const input = updateUserSchema.parse(await request.json());
    const { id } = await context.params;
    return jsonSafe({ user: await updateUser(id, input, session) });
  } catch (error) {
    return errorResponse(error);
  }
}

import { NextResponse } from "next/server";
import { authStatus, resolveSession } from "@/lib/auth";
import { errorResponse, publicSession } from "@/lib/http";

export const runtime = "nodejs";

export async function GET(request: Request) {
  try {
    const status = authStatus();
    if (!status.configured)
      return NextResponse.json({ configured: false, session: null }, { status: 503 });
    const session = await resolveSession(request);
    return NextResponse.json(
      { configured: true, session: session ? publicSession(session) : null },
      { status: session ? 200 : 401, headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    return errorResponse(error);
  }
}

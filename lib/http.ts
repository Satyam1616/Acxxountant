import { NextResponse } from "next/server";
import { ZodError } from "zod";
import { AuthError, sessionCookie, type Session } from "@/lib/auth";
import { DomainError, StorageError } from "@/lib/domain/errors";

export function jsonSafe(value: unknown): NextResponse {
  return NextResponse.json(
    JSON.parse(
      JSON.stringify(value, (_, item) => (typeof item === "bigint" ? item.toString() : item)),
    ),
  );
}

export function errorResponse(error: unknown): NextResponse {
  if (error instanceof ZodError)
    return NextResponse.json({ error: "Validation failed", issues: error.issues }, { status: 400 });
  if (error instanceof AuthError)
    return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
  if (
    error instanceof Error &&
    "status" in error &&
    (error as Error & { status?: number }).status === 429
  )
    return NextResponse.json(
      { error: error.message, code: "rate_limited" },
      { status: 429, headers: { "Retry-After": "60" } },
    );
  if (error instanceof DomainError)
    return NextResponse.json({ error: error.message, code: error.code }, { status: 400 });
  if (error instanceof StorageError)
    return NextResponse.json({ error: error.message, code: error.code }, { status: 503 });
  console.error(error);
  return NextResponse.json({ error: "Unexpected server error" }, { status: 500 });
}

/** The session fields the browser may see. */
export function publicSession(session: Session) {
  return {
    email: session.email,
    role: session.role,
    expiresAt: session.expiresAt,
    name: session.name ?? null,
    managed: Boolean(session.uid),
  };
}

/** JSON response that also signs the user in with a fresh session cookie. */
export function sessionResponse(session: Session, body: Record<string, unknown> = {}) {
  const response = NextResponse.json({ ...body, session: publicSession(session) });
  const cookie = sessionCookie(session);
  response.cookies.set(
    cookie.name,
    cookie.value,
    cookie.options as Parameters<typeof response.cookies.set>[2],
  );
  response.headers.set("Cache-Control", "no-store");
  return response;
}

import { readFile } from "node:fs/promises";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { authenticate, newSession, requireSession, sessionCookie } from "@/lib/auth";
import {
  createPasswordLink,
  inviteUser,
  listTeam,
  reviewAccessRequest,
  setPasswordWithToken,
  updateUser,
} from "@/lib/auth/users";
import { submitAccessRequest } from "@/lib/auth/access-requests";

// Run the real PostgreSQL repositories against an in-process Postgres (PGlite).
const holder = vi.hoisted(() => ({ db: undefined as PGlite | undefined }));
vi.mock("@neondatabase/serverless", () => ({
  neon: () => ({
    query: async (text: string, params: unknown[] = []) =>
      (await holder.db!.query(text, params)).rows,
  }),
}));

const admin = newSession({ email: "admin@ledgerflow.local", role: "admin" });
const base = "https://books.example.in";
const token = (url: string) => new URLSearchParams(new URL(url).hash.slice(1)).get("token")!;

function withCookie(session: Awaited<ReturnType<typeof authenticate>>) {
  const cookie = sessionCookie(session);
  return new Request("http://localhost/api/dashboard", {
    headers: { cookie: `${cookie.name}=${cookie.value}` },
  });
}

describe("user accounts on PostgreSQL", () => {
  beforeAll(async () => {
    process.env.AUTH_STORE = "postgres";
    process.env.DATABASE_URL = "postgres://pglite.invalid/test";
  });
  afterAll(async () => {
    delete process.env.AUTH_STORE;
    delete process.env.DATABASE_URL;
    await holder.db?.close();
  });
  beforeEach(async () => {
    await holder.db?.close();
    holder.db = new PGlite();
    for (const file of ["007_access_requests.sql", "008_app_users.sql"])
      await holder.db.exec(await readFile(path.join("db/migrations", file), "utf8"));
  });

  it("runs the invite, sign-in, revoke and reset lifecycle", async () => {
    const { user, link } = await inviteUser(
      { name: "Meera Nair", email: "Meera@Example.in", role: "accountant" },
      admin,
      base,
    );
    expect(link.url.startsWith(`${base}/set-password#token=`)).toBe(true);
    const { rows } = await holder.db!.query<{ token_hash: string }>(
      "SELECT token_hash FROM app_user_tokens",
    );
    expect(rows[0].token_hash).not.toBe(token(link.url));

    const session = await setPasswordWithToken(token(link.url), "correct horse battery");
    expect(session).toMatchObject({ email: "meera@example.in", role: "accountant", uid: user.id });
    await expect(setPasswordWithToken(token(link.url), "another long password")).rejects.toThrow(
      "invalid, already used, or expired",
    );

    const signedIn = await authenticate("meera@example.in", "correct horse battery");
    await expect(requireSession(withCookie(signedIn))).resolves.toMatchObject({ uid: user.id });
    expect((await listTeam()).users[0].lastLoginAt).toBeTruthy();

    await updateUser(user.id, { status: "disabled" }, admin);
    await expect(requireSession(withCookie(signedIn))).rejects.toThrow("session has ended");
    await expect(authenticate("meera@example.in", "correct horse battery")).rejects.toThrow(
      "disabled",
    );

    await updateUser(user.id, { status: "active", role: "viewer" }, admin);
    const reset = await createPasswordLink(user.id, admin, base);
    expect(reset.purpose).toBe("reset");
    const after = await setPasswordWithToken(token(reset.url), "a brand new passphrase");
    expect(after.role).toBe("viewer");
    await expect(authenticate("meera@example.in", "correct horse battery")).rejects.toThrow();
  });

  it("rejects duplicate emails regardless of case", async () => {
    await inviteUser({ name: "One", email: "same@example.in", role: "viewer" }, admin, base);
    await expect(
      inviteUser({ name: "Two", email: "SAME@example.in", role: "viewer" }, admin, base),
    ).rejects.toThrow("already exists");
  });

  it("lists and approves access requests", async () => {
    await submitAccessRequest({ name: "Kabir Shah", email: "kabir@example.in" });
    const { accessRequests } = await listTeam();
    expect(accessRequests).toHaveLength(1);
    const result = await reviewAccessRequest(
      accessRequests[0].id,
      { decision: "approve" },
      admin,
      base,
    );
    expect(result.user).toMatchObject({ email: "kabir@example.in", role: "accountant" });
    expect((await listTeam()).accessRequests).toHaveLength(0);
    const { rows } = await holder.db!.query<{ status: string; reviewed_by: string }>(
      "SELECT status, reviewed_by FROM access_requests",
    );
    expect(rows[0]).toEqual({ status: "approved", reviewed_by: "admin@ledgerflow.local" });
  });
});

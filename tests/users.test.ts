import { promises as fs } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newSession, requireSession, sessionCookie, type Role } from "@/lib/auth";
import { resetLocalUserStore } from "@/lib/auth/store";
import { getAuditEvents } from "@/lib/application";
import { clearRateLimits } from "@/lib/rate-limit";
import { GET as listUsers, POST as inviteRoute } from "@/app/api/users/route";
import { PATCH as patchUser } from "@/app/api/users/[id]/route";
import { POST as passwordLinkRoute } from "@/app/api/users/[id]/password-link/route";
import { POST as reviewRoute } from "@/app/api/access-requests/[id]/route";
import { POST as setPasswordRoute } from "@/app/api/auth/password/route";
import { POST as changePasswordRoute } from "@/app/api/account/password/route";
import { POST as loginRoute } from "@/app/api/auth/login/route";
import { GET as sessionRoute } from "@/app/api/auth/session/route";
import { POST as accessRequestRoute } from "@/app/api/auth/access-request/route";

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

function cookieFor(identity: { email: string; role: Role; uid?: string; sv?: number }): string {
  const cookie = sessionCookie(newSession(identity));
  return `${cookie.name}=${cookie.value}`;
}

const adminCookie = () => cookieFor({ email: "admin@ledgerflow.local", role: "admin" });

function call(url: string, method = "GET", body?: unknown, cookie?: string): Request {
  return new Request(`http://localhost${url}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(cookie ? { cookie } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const params = (id: string) => ({ params: Promise.resolve({ id }) });

function sessionCookieFrom(response: Response): string {
  const match = /ledgerflow_session=([^;]+)/.exec(response.headers.get("set-cookie") ?? "");
  if (!match) throw new Error("response did not set a session cookie");
  return `ledgerflow_session=${match[1]}`;
}

function tokenFrom(url: string): string {
  return new URLSearchParams(new URL(url).hash.slice(1)).get("token") ?? "";
}

async function invite(email: string, role: Role = "accountant", cookie = adminCookie()) {
  const response = await inviteRoute(
    call("/api/users", "POST", { name: "Priya Sharma", email, role }, cookie),
  );
  return { status: response.status, body: (await response.json()) as Json };
}

/** Invite someone and accept the invite. Returns their id and signed-in cookie. */
async function member(
  email: string,
  role: Role = "accountant",
  password = "correct horse battery",
) {
  const invited = await invite(email, role);
  expect(invited.status).toBe(201);
  const response = await setPasswordRoute(
    call("/api/auth/password", "POST", { token: tokenFrom(invited.body.link.url), password }),
  );
  expect(response.status).toBe(200);
  return { id: invited.body.user.id as string, cookie: sessionCookieFrom(response), password };
}

async function login(email: string, password: string) {
  return loginRoute(call("/api/auth/login", "POST", { email, password }));
}

const accessFile = path.join(tmpdir(), `ledgerflow-users-access-${randomUUID()}.json`);

describe("in-app user accounts", () => {
  beforeEach(async () => {
    process.env.ACCESS_REQUESTS_FILE = accessFile;
    clearRateLimits();
    await resetLocalUserStore();
  });
  afterEach(async () => {
    vi.useRealTimers();
    delete process.env.ACCESS_REQUESTS_FILE;
    await fs.rm(accessFile, { force: true });
    clearRateLimits();
  });

  it("invites a member who chooses a password and signs in", async () => {
    const invited = await invite("Priya@Example.com");
    expect(invited.status).toBe(201);
    expect(invited.body.user).toMatchObject({ email: "priya@example.com", status: "invited" });
    expect(invited.body.link.url).toMatch(/^http:\/\/localhost\/set-password#token=[\w-]{40,}$/);

    expect((await login("priya@example.com", "correct horse battery")).status).toBe(401);

    const token = tokenFrom(invited.body.link.url);
    const accepted = await setPasswordRoute(
      call("/api/auth/password", "POST", { token, password: "correct horse battery" }),
    );
    expect(accepted.status).toBe(200);
    expect((await accepted.json()).session).toMatchObject({ role: "accountant", managed: true });

    const reused = await setPasswordRoute(
      call("/api/auth/password", "POST", { token, password: "another long password" }),
    );
    expect(reused.status).toBe(400);

    const signedIn = await login("PRIYA@example.com", "correct horse battery");
    expect(signedIn.status).toBe(200);
    expect((await signedIn.json()).session).toMatchObject({
      email: "priya@example.com",
      name: "Priya Sharma",
      managed: true,
    });

    const listing = await listUsers(call("/api/users", "GET", undefined, adminCookie()));
    const text = await listing.text();
    expect(text).not.toMatch(/passwordHash|scrypt|tokenHash/);
    const team = JSON.parse(text) as Json;
    expect(team.users[0]).toMatchObject({ status: "active" });
    expect(team.users[0].lastLoginAt).toBeTruthy();
    expect(team.bootstrap).toEqual([{ email: "admin@ledgerflow.local", role: "admin" }]);

    const actions = (await getAuditEvents()).map((event) => event.action);
    expect(actions).toEqual(expect.arrayContaining(["user.invited", "user.activated"]));
  });

  it("keeps team management admin-only", async () => {
    expect((await listUsers(call("/api/users"))).status).toBe(401);
    const accountant = cookieFor({ email: "books@example.com", role: "accountant" });
    expect((await listUsers(call("/api/users", "GET", undefined, accountant))).status).toBe(403);
    expect((await invite("x@example.com", "viewer", accountant)).status).toBe(403);
  });

  it("rejects weak passwords and expired links", async () => {
    const invited = await invite("short@example.com");
    const token = tokenFrom(invited.body.link.url);
    const weak = await setPasswordRoute(
      call("/api/auth/password", "POST", { token, password: "too-short" }),
    );
    expect(weak.status).toBe(400);
    const sameAsEmail = await setPasswordRoute(
      call("/api/auth/password", "POST", { token, password: "short@example.com" }),
    );
    expect(sameAsEmail.status).toBe(400);

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 73 * 60 * 60 * 1000);
    const expired = await setPasswordRoute(
      call("/api/auth/password", "POST", { token, password: "correct horse battery" }),
    );
    expect(expired.status).toBe(400);
    expect((await expired.json()).code).toBe("invalid_link");
  });

  it("disabling a member ends their sessions and blocks sign-in until re-enabled", async () => {
    const priya = await member("priya@example.com");
    await expect(
      requireSession(call("/api/dashboard", "GET", undefined, priya.cookie)),
    ).resolves.toMatchObject({ email: "priya@example.com" });

    const disabled = await patchUser(
      call(`/api/users/${priya.id}`, "PATCH", { status: "disabled" }, adminCookie()),
      params(priya.id),
    );
    expect(disabled.status).toBe(200);

    await expect(
      requireSession(call("/api/dashboard", "GET", undefined, priya.cookie)),
    ).rejects.toThrow("session has ended");
    expect(
      (await sessionRoute(call("/api/auth/session", "GET", undefined, priya.cookie))).status,
    ).toBe(401);
    const blocked = await login("priya@example.com", priya.password);
    expect(blocked.status).toBe(403);
    expect((await blocked.json()).code).toBe("account_disabled");
    const link = await passwordLinkRoute(
      call(`/api/users/${priya.id}/password-link`, "POST", undefined, adminCookie()),
      params(priya.id),
    );
    expect(link.status).toBe(400);

    await patchUser(
      call(`/api/users/${priya.id}`, "PATCH", { status: "active" }, adminCookie()),
      params(priya.id),
    );
    expect((await login("priya@example.com", priya.password)).status).toBe(200);
  });

  it("applies role changes to sessions that are already signed in", async () => {
    const viewer = await member("viewer@example.com", "viewer");
    const mutation = () =>
      requireSession(call("/api/invoices", "POST", {}, viewer.cookie), ["admin", "accountant"]);
    await expect(mutation()).rejects.toThrow("Your role cannot perform this action");

    await patchUser(
      call(`/api/users/${viewer.id}`, "PATCH", { role: "accountant" }, adminCookie()),
      params(viewer.id),
    );
    await expect(mutation()).resolves.toMatchObject({ role: "accountant" });
  });

  it("reset links replace the password, invalidate older links and sign out old sessions", async () => {
    const priya = await member("priya@example.com");
    const first = await passwordLinkRoute(
      call(`/api/users/${priya.id}/password-link`, "POST", undefined, adminCookie()),
      params(priya.id),
    );
    const firstLink = (await first.json()).link;
    expect(firstLink.purpose).toBe("reset");
    const second = (
      await (
        await passwordLinkRoute(
          call(`/api/users/${priya.id}/password-link`, "POST", undefined, adminCookie()),
          params(priya.id),
        )
      ).json()
    ).link;

    const stale = await setPasswordRoute(
      call("/api/auth/password", "POST", {
        token: tokenFrom(firstLink.url),
        password: "a brand new passphrase",
      }),
    );
    expect(stale.status).toBe(400);

    const reset = await setPasswordRoute(
      call("/api/auth/password", "POST", {
        token: tokenFrom(second.url),
        password: "a brand new passphrase",
      }),
    );
    expect(reset.status).toBe(200);
    await expect(
      requireSession(call("/api/dashboard", "GET", undefined, priya.cookie)),
    ).rejects.toThrow("session has ended");
    expect((await login("priya@example.com", priya.password)).status).toBe(401);
    expect((await login("priya@example.com", "a brand new passphrase")).status).toBe(200);
  });

  it("refuses reserved or duplicate emails and changes to your own account", async () => {
    const reserved = await invite("admin@ledgerflow.local");
    expect(reserved.status).toBe(409);
    expect(reserved.body.code).toBe("email_reserved");

    await invite("dup@example.com");
    const duplicate = await invite("DUP@example.com");
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.code).toBe("email_taken");

    const owner = await member("owner@example.com", "admin");
    const self = await patchUser(
      call(`/api/users/${owner.id}`, "PATCH", { role: "viewer" }, owner.cookie),
      params(owner.id),
    );
    expect(self.status).toBe(400);
  });

  it("keeps at least one active admin when no environment admin exists", async () => {
    const previous = process.env.APP_AUTH_USERS;
    process.env.APP_AUTH_USERS = JSON.stringify([
      { email: "auditor@example.com", password: "auditor-password", role: "viewer" },
    ]);
    try {
      const operator = cookieFor({ email: "operator@example.com", role: "admin" });
      const invited = await invite("lead@example.com", "admin", operator);
      await setPasswordRoute(
        call("/api/auth/password", "POST", {
          token: tokenFrom(invited.body.link.url),
          password: "correct horse battery",
        }),
      );
      const demote = await patchUser(
        call(`/api/users/${invited.body.user.id}`, "PATCH", { role: "viewer" }, operator),
        params(invited.body.user.id),
      );
      expect(demote.status).toBe(409);
      expect((await demote.json()).code).toBe("last_admin");
    } finally {
      if (previous === undefined) delete process.env.APP_AUTH_USERS;
      else process.env.APP_AUTH_USERS = previous;
    }
  });

  it("turns approved access requests into invites and records declines", async () => {
    for (const [name, email] of [
      ["Asha Rao", "asha@example.com"],
      ["Vikram Iyer", "vikram@example.com"],
    ])
      expect(
        (await accessRequestRoute(call("/api/auth/access-request", "POST", { name, email })))
          .status,
      ).toBe(202);

    const before = (await (
      await listUsers(call("/api/users", "GET", undefined, adminCookie()))
    ).json()) as Json;
    expect(before.accessRequests.map((item: Json) => item.email)).toEqual([
      "asha@example.com",
      "vikram@example.com",
    ]);
    const [asha, vikram] = before.accessRequests;

    const approved = await reviewRoute(
      call(
        `/api/access-requests/${asha.id}`,
        "POST",
        { decision: "approve", role: "viewer" },
        adminCookie(),
      ),
      params(asha.id),
    );
    expect(approved.status).toBe(200);
    const approval = (await approved.json()) as Json;
    expect(approval.user).toMatchObject({
      email: "asha@example.com",
      role: "viewer",
      name: "Asha Rao",
    });
    expect(approval.link.url).toContain("/set-password#token=");

    const declined = await reviewRoute(
      call(`/api/access-requests/${vikram.id}`, "POST", { decision: "reject" }, adminCookie()),
      params(vikram.id),
    );
    expect((await declined.json()).decision).toBe("rejected");

    const after = (await (
      await listUsers(call("/api/users", "GET", undefined, adminCookie()))
    ).json()) as Json;
    expect(after.accessRequests).toEqual([]);
    const again = await reviewRoute(
      call(`/api/access-requests/${asha.id}`, "POST", { decision: "approve" }, adminCookie()),
      params(asha.id),
    );
    expect(again.status).toBe(404);
  });

  it("lets members change their own password and signs out other sessions", async () => {
    const priya = await member("priya@example.com");
    const wrong = await changePasswordRoute(
      call(
        "/api/account/password",
        "POST",
        { currentPassword: "not my password", newPassword: "a brand new passphrase" },
        priya.cookie,
      ),
    );
    expect(wrong.status).toBe(400);

    const changed = await changePasswordRoute(
      call(
        "/api/account/password",
        "POST",
        { currentPassword: priya.password, newPassword: "a brand new passphrase" },
        priya.cookie,
      ),
    );
    expect(changed.status).toBe(200);
    const fresh = sessionCookieFrom(changed);
    await expect(
      requireSession(call("/api/dashboard", "GET", undefined, priya.cookie)),
    ).rejects.toThrow();
    await expect(
      requireSession(call("/api/dashboard", "GET", undefined, fresh)),
    ).resolves.toMatchObject({
      email: "priya@example.com",
    });

    const bootstrap = await changePasswordRoute(
      call(
        "/api/account/password",
        "POST",
        { currentPassword: "demo", newPassword: "a brand new passphrase" },
        adminCookie(),
      ),
    );
    expect(bootstrap.status).toBe(400);
    expect((await bootstrap.json()).code).toBe("bootstrap_account");
  });
});

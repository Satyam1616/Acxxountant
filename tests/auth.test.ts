import { describe, expect, it } from "vitest";
import { authenticate, getSession, requireSession, sessionCookie } from "@/lib/auth";
import { clearRateLimits, enforceRateLimit } from "@/lib/rate-limit";

describe("workspace authentication", () => {
  it("signs and verifies an http-only session cookie", async () => {
    const session = await authenticate("admin@ledgerflow.local", "demo");
    const cookie = sessionCookie(session);
    const request = new Request("http://localhost", {
      headers: { cookie: `${cookie.name}=${cookie.value}` },
    });
    expect(getSession(request)?.email).toBe("admin@ledgerflow.local");
    expect(
      getSession(
        new Request("http://localhost", { headers: { cookie: `${cookie.name}=tampered` } }),
      ),
    ).toBeNull();
  });

  it("rejects invalid credentials", async () => {
    await expect(authenticate("admin@ledgerflow.local", "wrong-password")).rejects.toThrow(
      "Email or password",
    );
  });

  it("supports multiple configured users with independent roles", async () => {
    const previous = process.env.APP_AUTH_USERS;
    process.env.APP_AUTH_USERS = JSON.stringify([
      { email: "owner@example.com", password: "owner-password", role: "admin" },
      { email: "books@example.com", password: "books-password", role: "accountant" },
      { email: "review@example.com", password: "review-password", role: "viewer" },
    ]);
    try {
      expect((await authenticate("books@example.com", "books-password")).role).toBe("accountant");
      expect((await authenticate("review@example.com", "review-password")).role).toBe("viewer");
      await expect(authenticate("review@example.com", "books-password")).rejects.toThrow(
        "Email or password",
      );
    } finally {
      if (previous === undefined) delete process.env.APP_AUTH_USERS;
      else process.env.APP_AUTH_USERS = previous;
    }
  });

  it("enforces role boundaries before a route performs its action", async () => {
    const previous = process.env.APP_AUTH_USERS;
    process.env.APP_AUTH_USERS = JSON.stringify([
      { email: "review@example.com", password: "review-password", role: "viewer" },
    ]);
    try {
      const cookie = sessionCookie(await authenticate("review@example.com", "review-password"));
      const request = new Request("http://localhost/api/settings", {
        method: "PUT",
        headers: { cookie: `${cookie.name}=${cookie.value}` },
      });
      await expect(requireSession(request, ["admin"])).rejects.toThrow(
        "Your role cannot perform this action",
      );
      expect((await requireSession(request)).role).toBe("viewer");
    } finally {
      if (previous === undefined) delete process.env.APP_AUTH_USERS;
      else process.env.APP_AUTH_USERS = previous;
    }
  });

  it("limits repeated mutation attempts", async () => {
    clearRateLimits();
    for (let attempt = 0; attempt < 2; attempt += 1) enforceRateLimit("test", 2, 60_000);
    expect(() => enforceRateLimit("test", 2, 60_000)).toThrow("Too many requests");
    clearRateLimits();
  });
});

describe("hashed passwords and CSRF", () => {
  it("authenticates against a scrypt hash and rejects wrong passwords", async () => {
    const { hashPassword } = await import("@/lib/auth");
    const previous = process.env.APP_AUTH_USERS;
    process.env.APP_AUTH_USERS = JSON.stringify([
      {
        email: "hash@example.com",
        password: hashPassword("correct horse battery"),
        role: "viewer",
      },
    ]);
    try {
      expect((await authenticate("Hash@Example.com", "correct horse battery")).role).toBe("viewer");
      await expect(authenticate("hash@example.com", "wrong password!!")).rejects.toThrow();
      await expect(authenticate("nobody@example.com", "correct horse battery")).rejects.toThrow();
    } finally {
      if (previous === undefined) delete process.env.APP_AUTH_USERS;
      else process.env.APP_AUTH_USERS = previous;
    }
  });

  it("rejects cross-site mutations flagged by Sec-Fetch-Site", async () => {
    const cookie = sessionCookie(await authenticate("admin@ledgerflow.local", "demo"));
    const request = new Request("http://localhost/api/invoices", {
      method: "POST",
      headers: { cookie: `${cookie.name}=${cookie.value}`, "sec-fetch-site": "cross-site" },
    });
    await expect(requireSession(request)).rejects.toThrow(/Cross-origin/);
  });
});

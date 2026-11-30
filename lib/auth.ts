import { createHmac } from "node:crypto";
import { z } from "zod";
import { dummyHash, hashPassword, isHashed, safeEqual, verifyPassword } from "@/lib/auth/passwords";
import { userRepository } from "@/lib/auth/store";

export { hashPassword };

export type Role = "admin" | "accountant" | "viewer";
export type Session = {
  email: string;
  role: Role;
  issuedAt: number;
  expiresAt: number;
  /** Present for in-app accounts; absent for bootstrap accounts from the environment. */
  uid?: string;
  /** Session version; bumping it on the stored user signs out every existing session. */
  sv?: number;
  name?: string;
};

export class AuthError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 401) {
    super(message);
    this.name = "AuthError";
    this.code = code;
    this.status = status;
  }
}

export const loginSchema = z
  .object({
    email: z.string().trim().email().max(254),
    password: z.string().min(1).max(512),
  })
  .strict();

const cookieName = "ledgerflow_session";
const sessionLifetimeMs = 8 * 60 * 60 * 1000;

function configuredSecret(): string {
  const secret = process.env.AUTH_SECRET;
  if (secret && (process.env.NODE_ENV !== "production" || secret.length >= 32)) return secret;
  if (process.env.NODE_ENV !== "production") return "local-development-secret-change-me";
  throw new AuthError(
    "auth_not_configured",
    "AUTH_SECRET is required before production access is enabled",
    503,
  );
}

type ConfiguredUser = { email: string; password: string; role: Role };

export const roleSchema = z.enum(["admin", "accountant", "viewer"]);

let warnedPlaintext = false;

function validateConfiguredUsers(users: ConfiguredUser[]): ConfiguredUser[] {
  if (!users.length)
    throw new AuthError("auth_not_configured", "At least one application user is required", 503);
  for (const user of users) {
    if (
      !user.email ||
      !user.password ||
      (process.env.NODE_ENV === "production" &&
        !isHashed(user.password) &&
        user.password.length < 12)
    )
      throw new AuthError(
        "auth_not_configured",
        "Every production user needs an email and a password of at least 12 characters",
        503,
      );
  }
  if (
    process.env.NODE_ENV === "production" &&
    !warnedPlaintext &&
    users.some((user) => !isHashed(user.password))
  ) {
    warnedPlaintext = true;
    console.warn(
      "[auth] Plaintext passwords are configured. Run `npm run auth:hash-password` and store the scrypt hash instead.",
    );
  }
  return users;
}

function configuredUsers(): ConfiguredUser[] {
  const configuredList = process.env.APP_AUTH_USERS?.trim();
  if (configuredList) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(configuredList);
    } catch {
      throw new AuthError("auth_not_configured", "APP_AUTH_USERS must be valid JSON", 503);
    }
    const result = z
      .array(
        z
          .object({
            email: z.string().trim().email().max(254),
            password: z.string().min(1).max(512),
            role: roleSchema,
          })
          .strict(),
      )
      .safeParse(parsed);
    if (!result.success)
      throw new AuthError(
        "auth_not_configured",
        "APP_AUTH_USERS contains an invalid user definition",
        503,
      );
    return validateConfiguredUsers(
      result.data.map((user) => ({ ...user, email: user.email.toLowerCase() })),
    );
  }

  const password =
    process.env.APP_AUTH_PASSWORD ?? (process.env.NODE_ENV !== "production" ? "demo" : "");
  const email = (process.env.APP_AUTH_EMAIL ?? "admin@ledgerflow.local").trim().toLowerCase();
  const roleValue = process.env.APP_AUTH_ROLE ?? "admin";
  if (process.env.NODE_ENV === "production" && !process.env.APP_AUTH_EMAIL)
    throw new AuthError(
      "auth_not_configured",
      "APP_AUTH_EMAIL is required before production access is enabled",
      503,
    );
  const role = roleSchema.safeParse(roleValue);
  if (!role.success) throw new AuthError("auth_not_configured", "APP_AUTH_ROLE is invalid", 503);
  return validateConfiguredUsers([{ email, password, role: role.data }]);
}

/** Bootstrap accounts from the environment, without their passwords. */
export function bootstrapAccounts(): Array<{ email: string; role: Role }> {
  return configuredUsers().map(({ email, role }) => ({ email, role }));
}

function encode(value: string): string {
  return Buffer.from(value, "utf8").toString("base64url");
}

function decode(value: string): string {
  return Buffer.from(value, "base64url").toString("utf8");
}

function signature(value: string): string {
  return createHmac("sha256", configuredSecret()).update(value).digest("base64url");
}

function tokenFor(session: Session): string {
  const payload = encode(JSON.stringify(session));
  return `${payload}.${signature(payload)}`;
}

function sessionFromToken(token: string | undefined): Session | null {
  if (!token) return null;
  const [payload, providedSignature] = token.split(".");
  if (!payload || !providedSignature || !safeEqual(signature(payload), providedSignature))
    return null;
  try {
    const session = JSON.parse(decode(payload)) as Session;
    if (!session.email || !session.expiresAt || session.expiresAt <= Date.now()) return null;
    if (!["admin", "accountant", "viewer"].includes(session.role)) return null;
    return session;
  } catch {
    return null;
  }
}

function cookieValue(request: Request): string | undefined {
  const cookieHeader = request.headers.get("cookie") ?? "";
  const cookie = cookieHeader
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${cookieName}=`));
  return cookie?.slice(cookieName.length + 1);
}

export function newSession(
  identity: Pick<Session, "email" | "role" | "uid" | "sv" | "name">,
): Session {
  const issuedAt = Date.now();
  return { ...identity, issuedAt, expiresAt: issuedAt + sessionLifetimeMs };
}

const invalidCredentials = () =>
  new AuthError("invalid_credentials", "Email or password is incorrect");

export async function authenticate(email: string, password: string): Promise<Session> {
  const credentials = configuredUsers();
  const normalizedEmail = email.trim().toLowerCase();
  const bootstrap = credentials.find((item) => item.email === normalizedEmail);
  const stored = bootstrap ? undefined : await userRepository().byEmail(normalizedEmail);
  // Always verify something so unknown emails take comparable time to wrong passwords.
  const valid = verifyPassword(
    password,
    bootstrap?.password ?? stored?.passwordHash ?? dummyHash(),
  );
  if (!valid) throw invalidCredentials();
  if (bootstrap) return newSession({ email: bootstrap.email, role: bootstrap.role });
  if (!stored || !stored.passwordHash) throw invalidCredentials();
  if (stored.status === "disabled")
    throw new AuthError("account_disabled", "This account has been disabled", 403);
  if (stored.status !== "active") throw invalidCredentials();
  await userRepository().recordLogin(stored.id, new Date().toISOString());
  return newSession({
    email: stored.email,
    role: stored.role,
    uid: stored.id,
    sv: stored.sessionVersion,
    name: stored.name,
  });
}

export function sessionCookie(session: Session): {
  name: string;
  value: string;
  options: Record<string, unknown>;
} {
  return {
    name: cookieName,
    value: tokenFor(session),
    options: {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      path: "/",
      maxAge: Math.floor(sessionLifetimeMs / 1000),
    },
  };
}

export function clearSessionCookie() {
  return {
    name: cookieName,
    value: "",
    options: {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax" as const,
      path: "/",
      maxAge: 0,
    },
  };
}

/** Verifies the cookie signature and expiry only. Use resolveSession for authorization. */
export function getSession(request: Request): Session | null {
  return sessionFromToken(cookieValue(request));
}

/**
 * Verifies the cookie and, for in-app accounts, that the account is still active and the
 * session has not been revoked. The returned role is the account's current role.
 */
export async function resolveSession(request: Request): Promise<Session | null> {
  const session = getSession(request);
  if (!session?.uid) return session;
  const user = await userRepository().byId(session.uid);
  if (!user || user.status !== "active" || user.sessionVersion !== session.sv) return null;
  return { ...session, email: user.email, role: user.role, name: user.name };
}

export async function requireSession(
  request: Request,
  allowedRoles: Role[] = ["admin", "accountant", "viewer"],
): Promise<Session> {
  configuredUsers();
  if (!["GET", "HEAD", "OPTIONS"].includes(request.method)) {
    if (request.headers.get("sec-fetch-site") === "cross-site")
      throw new AuthError("origin_mismatch", "Cross-origin mutations are not allowed", 403);
    const origin = request.headers.get("origin");
    if (origin && origin !== new URL(request.url).origin && origin !== process.env.APP_URL)
      throw new AuthError("origin_mismatch", "Cross-origin mutations are not allowed", 403);
  }
  const signed = getSession(request);
  if (!signed) throw new AuthError("authentication_required", "Sign in to continue");
  const session = await resolveSession(request);
  if (!session)
    throw new AuthError("session_revoked", "Your session has ended. Please sign in again.");
  if (!allowedRoles.includes(session.role))
    throw new AuthError("forbidden", "Your role cannot perform this action", 403);
  return session;
}

export function authStatus(): { configured: boolean; developmentFallback: boolean } {
  try {
    configuredSecret();
    configuredUsers();
    return {
      configured: true,
      developmentFallback:
        process.env.NODE_ENV !== "production" &&
        !process.env.APP_AUTH_PASSWORD &&
        !process.env.APP_AUTH_USERS,
    };
  } catch {
    return { configured: false, developmentFallback: false };
  }
}

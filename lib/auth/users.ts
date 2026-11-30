import { createHash, randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import { AuthError, bootstrapAccounts, newSession, roleSchema, type Session } from "@/lib/auth";
import { hashPassword, passwordSchema, verifyPassword } from "@/lib/auth/passwords";
import {
  userRepository,
  type StoredToken,
  type StoredUser,
  type TokenPurpose,
} from "@/lib/auth/store";
import {
  getPendingAccessRequest,
  listPendingAccessRequests,
  markAccessRequestReviewed,
  type StoredAccessRequest,
} from "@/lib/auth/access-requests";
import { recordAuditEvent } from "@/lib/application";

const linkLifetimeMs: Record<TokenPurpose, number> = {
  invite: 72 * 60 * 60 * 1000,
  reset: 24 * 60 * 60 * 1000,
};

export type PublicUser = {
  id: string;
  email: string;
  name: string;
  role: StoredUser["role"];
  status: StoredUser["status"];
  createdBy: string;
  createdAt: string;
  lastLoginAt: string | null;
};

export type PasswordLink = { url: string; purpose: TokenPurpose; expiresAt: string };

export const inviteSchema = z
  .object({
    name: z.string().trim().min(2).max(120),
    email: z.string().trim().email().max(254),
    role: roleSchema,
  })
  .strict();

export const updateUserSchema = z
  .object({
    role: roleSchema.optional(),
    status: z.enum(["active", "disabled"]).optional(),
  })
  .strict()
  .refine((value) => value.role || value.status, { message: "Nothing to change" });

export const setPasswordSchema = z
  .object({ token: z.string().min(20).max(200), password: passwordSchema })
  .strict();

export const changePasswordSchema = z
  .object({ currentPassword: z.string().min(1).max(512), newPassword: passwordSchema })
  .strict();

export const reviewAccessRequestSchema = z
  .object({ decision: z.enum(["approve", "reject"]), role: roleSchema.optional() })
  .strict();

function toPublic(user: StoredUser): PublicUser {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    status: user.status,
    createdBy: user.createdBy,
    createdAt: user.createdAt,
    lastLoginAt: user.lastLoginAt,
  };
}

function digest(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** Base URL for links: APP_URL when configured, otherwise the request's own origin. */
export function appBaseUrl(request: Request): string {
  return (process.env.APP_URL || new URL(request.url).origin).replace(/\/+$/, "");
}

async function audit(action: string, user: StoredUser, detail: string, actor: string) {
  try {
    await recordAuditEvent(action, "user", user.id, detail, actor);
  } catch (error) {
    // The account change already happened; never report it as failed because of the trail.
    console.error("[users] audit event could not be recorded", action, error);
  }
}

async function requireUser(id: string): Promise<StoredUser> {
  const user = await userRepository().byId(id);
  if (!user) throw new AuthError("user_not_found", "That team member no longer exists", 404);
  return user;
}

async function issueLink(
  user: StoredUser,
  purpose: TokenPurpose,
  actor: string,
  baseUrl: string,
): Promise<PasswordLink> {
  const raw = randomBytes(32).toString("base64url");
  const createdAt = new Date();
  const token: StoredToken = {
    id: `token_${randomUUID()}`,
    userId: user.id,
    purpose,
    tokenHash: digest(raw),
    expiresAt: new Date(createdAt.getTime() + linkLifetimeMs[purpose]).toISOString(),
    usedAt: null,
    createdBy: actor,
    createdAt: createdAt.toISOString(),
  };
  // Only the newest link for a person works.
  await userRepository().revokeTokens(user.id);
  await userRepository().insertToken(token);
  // The token travels in the URL fragment so it never reaches server or proxy logs.
  return { url: `${baseUrl}/set-password#token=${raw}`, purpose, expiresAt: token.expiresAt };
}

async function assertAnAdminRemains(change: { id: string; role: string; status: string }) {
  const bootstrapAdmins = bootstrapAccounts().filter((account) => account.role === "admin");
  if (bootstrapAdmins.length) return;
  const admins = (await userRepository().list()).filter((user) => {
    const role = user.id === change.id ? change.role : user.role;
    const status = user.id === change.id ? change.status : user.status;
    return role === "admin" && status === "active";
  });
  if (!admins.length)
    throw new AuthError("last_admin", "At least one active admin must remain", 409);
}

export async function listTeam(): Promise<{
  users: PublicUser[];
  bootstrap: Array<{ email: string; role: StoredUser["role"] }>;
  accessRequests: StoredAccessRequest[];
}> {
  const [users, accessRequests] = await Promise.all([
    userRepository().list(),
    listPendingAccessRequests(),
  ]);
  return { users: users.map(toPublic), bootstrap: bootstrapAccounts(), accessRequests };
}

export async function inviteUser(
  input: z.infer<typeof inviteSchema>,
  actor: Session,
  baseUrl: string,
): Promise<{ user: PublicUser; link: PasswordLink }> {
  const email = input.email.trim().toLowerCase();
  if (bootstrapAccounts().some((account) => account.email === email))
    throw new AuthError(
      "email_reserved",
      "That email belongs to an environment account and is managed in deployment settings",
      409,
    );
  const now = new Date().toISOString();
  const user: StoredUser = {
    id: `user_${randomUUID()}`,
    email,
    name: input.name.trim(),
    role: input.role,
    passwordHash: null,
    status: "invited",
    sessionVersion: 1,
    createdBy: actor.email,
    createdAt: now,
    updatedAt: now,
    lastLoginAt: null,
  };
  if (!(await userRepository().insert(user)))
    throw new AuthError("email_taken", "A team member with that email already exists", 409);
  const link = await issueLink(user, "invite", actor.email, baseUrl);
  await audit("user.invited", user, `Invited ${user.email} as ${user.role}`, actor.email);
  return { user: toPublic(user), link };
}

export async function updateUser(
  id: string,
  input: z.infer<typeof updateUserSchema>,
  actor: Session,
): Promise<PublicUser> {
  if (actor.uid === id)
    throw new AuthError("self_change_forbidden", "You can't change your own role or access", 400);
  const user = await requireUser(id);
  const updated: StoredUser = { ...user, updatedAt: new Date().toISOString() };
  const events: Array<[string, string]> = [];

  if (input.role && input.role !== user.role) {
    updated.role = input.role;
    events.push(["user.role_changed", `Changed ${user.email} from ${user.role} to ${input.role}`]);
  }
  if (input.status === "disabled" && user.status !== "disabled") {
    updated.status = "disabled";
    updated.sessionVersion = user.sessionVersion + 1;
    events.push(["user.disabled", `Disabled ${user.email} and signed out their sessions`]);
  }
  if (input.status === "active" && user.status === "disabled") {
    // An invited person who never set a password goes back to "invited".
    updated.status = user.passwordHash ? "active" : "invited";
    events.push(["user.enabled", `Re-enabled ${user.email}`]);
  }
  if (!events.length) return toPublic(user);

  await assertAnAdminRemains(updated);
  await userRepository().update(updated);
  if (updated.status === "disabled") await userRepository().revokeTokens(user.id);
  for (const [action, detail] of events) await audit(action, updated, detail, actor.email);
  return toPublic(updated);
}

export async function createPasswordLink(
  id: string,
  actor: Session,
  baseUrl: string,
): Promise<PasswordLink> {
  const user = await requireUser(id);
  if (user.status === "disabled")
    throw new AuthError("user_disabled", "Re-enable this account before sending a link", 400);
  const purpose: TokenPurpose = user.passwordHash ? "reset" : "invite";
  const link = await issueLink(user, purpose, actor.email, baseUrl);
  await audit(
    purpose === "reset" ? "user.reset_link_created" : "user.invite_link_created",
    user,
    `Created a ${purpose === "reset" ? "password reset" : "new invite"} link for ${user.email}`,
    actor.email,
  );
  return link;
}

function assertPasswordAllowed(password: string, email: string) {
  if (password.trim().toLowerCase() === email.toLowerCase())
    throw new AuthError("weak_password", "Choose a password that isn't your email address", 400);
}

const invalidLink = () =>
  new AuthError("invalid_link", "This link is invalid, already used, or expired", 400);

export async function setPasswordWithToken(rawToken: string, password: string): Promise<Session> {
  const repository = userRepository();
  const token = await repository.tokenByHash(digest(rawToken));
  if (!token || token.usedAt || Date.parse(token.expiresAt) <= Date.now()) throw invalidLink();
  const user = await repository.byId(token.userId);
  if (!user || user.status === "disabled") throw invalidLink();
  assertPasswordAllowed(password, user.email);
  if (!(await repository.claimToken(token.id))) throw invalidLink();

  const updated: StoredUser = {
    ...user,
    passwordHash: hashPassword(password),
    status: "active",
    sessionVersion: user.sessionVersion + 1,
    updatedAt: new Date().toISOString(),
    lastLoginAt: new Date().toISOString(),
  };
  await repository.update(updated);
  await repository.revokeTokens(user.id);
  await audit(
    token.purpose === "invite" ? "user.activated" : "user.password_reset",
    updated,
    token.purpose === "invite"
      ? `${user.email} accepted their invite`
      : `${user.email} reset their password`,
    user.email,
  );
  return newSession({
    email: updated.email,
    role: updated.role,
    uid: updated.id,
    sv: updated.sessionVersion,
    name: updated.name,
  });
}

export async function changeOwnPassword(
  session: Session,
  currentPassword: string,
  newPassword: string,
): Promise<Session> {
  if (!session.uid)
    throw new AuthError(
      "bootstrap_account",
      "This account's password is set in the deployment environment",
      400,
    );
  const user = await requireUser(session.uid);
  if (!user.passwordHash || !verifyPassword(currentPassword, user.passwordHash))
    throw new AuthError("invalid_password", "Your current password is incorrect", 400);
  assertPasswordAllowed(newPassword, user.email);
  const updated: StoredUser = {
    ...user,
    passwordHash: hashPassword(newPassword),
    sessionVersion: user.sessionVersion + 1,
    updatedAt: new Date().toISOString(),
  };
  await userRepository().update(updated);
  await userRepository().revokeTokens(user.id);
  await audit(
    "user.password_changed",
    updated,
    `${user.email} changed their password and signed out other sessions`,
    user.email,
  );
  return newSession({
    email: updated.email,
    role: updated.role,
    uid: updated.id,
    sv: updated.sessionVersion,
    name: updated.name,
  });
}

export async function reviewAccessRequest(
  id: string,
  input: z.infer<typeof reviewAccessRequestSchema>,
  actor: Session,
  baseUrl: string,
): Promise<{ decision: "approved" | "rejected"; user?: PublicUser; link?: PasswordLink }> {
  const request = await getPendingAccessRequest(id);
  if (!request)
    throw new AuthError("request_not_found", "That request was already handled or removed", 404);
  if (input.decision === "reject") {
    if (!(await markAccessRequestReviewed(id, "rejected", actor.email)))
      throw new AuthError("request_not_found", "That request was already handled", 409);
    try {
      await recordAuditEvent(
        "access_request.rejected",
        "access_request",
        id,
        `Declined access for ${request.email}`,
        actor.email,
      );
    } catch (error) {
      console.error("[users] audit event could not be recorded", error);
    }
    return { decision: "rejected" };
  }
  const invited = await inviteUser(
    { name: request.name, email: request.email, role: input.role ?? "accountant" },
    actor,
    baseUrl,
  );
  await markAccessRequestReviewed(id, "approved", actor.email);
  return { decision: "approved", ...invited };
}

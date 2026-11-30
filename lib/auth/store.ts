import { promises as fs } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { neon } from "@neondatabase/serverless";
import { Agent } from "undici";
import { StorageError } from "@/lib/domain/errors";
import type { Role } from "@/lib/auth";

export type UserStatus = "invited" | "active" | "disabled";

export type StoredUser = {
  id: string;
  email: string;
  name: string;
  role: Role;
  passwordHash: string | null;
  status: UserStatus;
  sessionVersion: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  lastLoginAt: string | null;
};

export type TokenPurpose = "invite" | "reset";

export type StoredToken = {
  id: string;
  userId: string;
  purpose: TokenPurpose;
  tokenHash: string;
  expiresAt: string;
  usedAt: string | null;
  createdBy: string;
  createdAt: string;
};

export interface UserRepository {
  list(): Promise<StoredUser[]>;
  byId(id: string): Promise<StoredUser | undefined>;
  byEmail(email: string): Promise<StoredUser | undefined>;
  /** Returns false when the email is already taken. */
  insert(user: StoredUser): Promise<boolean>;
  update(user: StoredUser): Promise<void>;
  recordLogin(id: string, at: string): Promise<void>;
  insertToken(token: StoredToken): Promise<void>;
  tokenByHash(tokenHash: string): Promise<StoredToken | undefined>;
  /** Marks a token used only if it is still unused; returns whether this call won. */
  claimToken(id: string): Promise<boolean>;
  revokeTokens(userId: string): Promise<void>;
}

export type AuthStoreBackend = "json" | "postgres";

export function authStoreBackend(): AuthStoreBackend {
  const forced = process.env.AUTH_STORE;
  if (forced === "json" || forced === "postgres") return forced;
  return process.env.NODE_ENV === "test" || !process.env.DATABASE_URL ? "json" : "postgres";
}

// Same transport choice as lib/store/postgres.ts: HTTPS SQL, IPv4 outside Vercel.
const httpDispatcher =
  process.env.VERCEL === "1" ? undefined : new Agent({ connect: { family: 4, port: 443 } });

export function authSql() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString)
    throw new StorageError(
      "database_not_configured",
      "DATABASE_URL is required for PostgreSQL storage",
    );
  return httpDispatcher
    ? neon(connectionString, { fetchOptions: { dispatcher: httpDispatcher } })
    : neon(connectionString);
}

function iso(value: unknown): string {
  return value instanceof Date ? value.toISOString() : new Date(String(value)).toISOString();
}

function isoOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : iso(value);
}

// ---------------------------------------------------------------- JSON file

type UserFile = { users: StoredUser[]; tokens: StoredToken[] };

export function userFilePath(): string {
  if (process.env.USERS_FILE) return process.env.USERS_FILE;
  if (process.env.NODE_ENV === "test")
    return path.join(
      tmpdir(),
      `ledgerflow-users-${process.pid}-${process.env.VITEST_POOL_ID ?? "0"}.json`,
    );
  return process.env.VERCEL
    ? path.join("/tmp", "ledgerflow-users.json")
    : path.join(process.cwd(), "data", "users.json");
}

let writeQueue: Promise<void> = Promise.resolve();

async function readUserFile(): Promise<UserFile> {
  try {
    const parsed = JSON.parse(
      await fs.readFile(/*turbopackIgnore: true*/ userFilePath(), "utf8"),
    ) as UserFile;
    if (!Array.isArray(parsed.users) || !Array.isArray(parsed.tokens))
      throw new Error("invalid shape");
    return parsed;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { users: [], tokens: [] };
    throw new StorageError("user_storage_invalid", "User accounts could not be read");
  }
}

async function mutateUserFile<T>(mutator: (file: UserFile) => T): Promise<T> {
  let result!: T;
  const operation = writeQueue.then(async () => {
    const file = await readUserFile();
    result = mutator(file);
    const filename = userFilePath();
    await fs.mkdir(path.dirname(filename), { recursive: true });
    const temporary = `${filename}.${process.pid}.${randomUUID()}.tmp`;
    await fs.writeFile(temporary, JSON.stringify(file, null, 2), {
      encoding: "utf8",
      mode: 0o600,
    });
    await fs.rename(temporary, filename);
  });
  writeQueue = operation.then(
    () => undefined,
    () => undefined,
  );
  await operation;
  return result;
}

const jsonRepository: UserRepository = {
  async list() {
    return (await readUserFile()).users;
  },
  async byId(id) {
    return (await readUserFile()).users.find((user) => user.id === id);
  },
  async byEmail(email) {
    const normalized = email.toLowerCase();
    return (await readUserFile()).users.find((user) => user.email === normalized);
  },
  async insert(user) {
    return mutateUserFile((file) => {
      if (file.users.some((item) => item.email === user.email)) return false;
      file.users.push(user);
      return true;
    });
  },
  async update(user) {
    await mutateUserFile((file) => {
      const index = file.users.findIndex((item) => item.id === user.id);
      if (index === -1) throw new StorageError("user_missing", "User account no longer exists");
      file.users[index] = user;
    });
  },
  async recordLogin(id, at) {
    await mutateUserFile((file) => {
      const user = file.users.find((item) => item.id === id);
      if (user) user.lastLoginAt = at;
    });
  },
  async insertToken(token) {
    await mutateUserFile((file) => {
      const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
      file.tokens = file.tokens.filter((item) => Date.parse(item.expiresAt) > cutoff);
      file.tokens.push(token);
    });
  },
  async tokenByHash(tokenHash) {
    return (await readUserFile()).tokens.find((token) => token.tokenHash === tokenHash);
  },
  async claimToken(id) {
    return mutateUserFile((file) => {
      const token = file.tokens.find((item) => item.id === id);
      if (!token || token.usedAt) return false;
      token.usedAt = new Date().toISOString();
      return true;
    });
  },
  async revokeTokens(userId) {
    await mutateUserFile((file) => {
      const usedAt = new Date().toISOString();
      for (const token of file.tokens)
        if (token.userId === userId && !token.usedAt) token.usedAt = usedAt;
    });
  },
};

// ---------------------------------------------------------------- PostgreSQL

type UserRow = {
  id: string;
  email: string;
  display_name: string;
  role: Role;
  password_hash: string | null;
  status: UserStatus;
  session_version: number;
  created_by: string;
  created_at: unknown;
  updated_at: unknown;
  last_login_at: unknown;
};

type TokenRow = {
  id: string;
  user_id: string;
  purpose: TokenPurpose;
  token_hash: string;
  expires_at: unknown;
  used_at: unknown;
  created_by: string;
  created_at: unknown;
};

function userFromRow(row: UserRow): StoredUser {
  return {
    id: row.id,
    email: row.email,
    name: row.display_name,
    role: row.role,
    passwordHash: row.password_hash,
    status: row.status,
    sessionVersion: Number(row.session_version),
    createdBy: row.created_by,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    lastLoginAt: isoOrNull(row.last_login_at),
  };
}

function tokenFromRow(row: TokenRow): StoredToken {
  return {
    id: row.id,
    userId: row.user_id,
    purpose: row.purpose,
    tokenHash: row.token_hash,
    expiresAt: iso(row.expires_at),
    usedAt: isoOrNull(row.used_at),
    createdBy: row.created_by,
    createdAt: iso(row.created_at),
  };
}

async function pg<T>(text: string, params: unknown[] = []): Promise<T[]> {
  try {
    return (await authSql().query(text, params)) as T[];
  } catch (error) {
    if (error instanceof StorageError) throw error;
    throw new StorageError("user_storage_unavailable", "User accounts are unavailable");
  }
}

const userColumns =
  "id, email, display_name, role, password_hash, status, session_version, created_by, created_at, updated_at, last_login_at";

const postgresRepository: UserRepository = {
  async list() {
    return (
      await pg<UserRow>(`SELECT ${userColumns} FROM app_users ORDER BY created_at, email`)
    ).map(userFromRow);
  },
  async byId(id) {
    const [row] = await pg<UserRow>(`SELECT ${userColumns} FROM app_users WHERE id = $1`, [id]);
    return row ? userFromRow(row) : undefined;
  },
  async byEmail(email) {
    const [row] = await pg<UserRow>(
      `SELECT ${userColumns} FROM app_users WHERE LOWER(email) = LOWER($1)`,
      [email],
    );
    return row ? userFromRow(row) : undefined;
  },
  async insert(user) {
    const rows = await pg<{ id: string }>(
      `INSERT INTO app_users (id, email, display_name, role, password_hash, status, session_version, created_by, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT DO NOTHING
       RETURNING id`,
      [
        user.id,
        user.email,
        user.name,
        user.role,
        user.passwordHash,
        user.status,
        user.sessionVersion,
        user.createdBy,
        user.createdAt,
        user.updatedAt,
      ],
    );
    return rows.length === 1;
  },
  async update(user) {
    await pg(
      `UPDATE app_users
       SET display_name = $2, role = $3, password_hash = $4, status = $5,
           session_version = $6, updated_at = $7, last_login_at = $8
       WHERE id = $1`,
      [
        user.id,
        user.name,
        user.role,
        user.passwordHash,
        user.status,
        user.sessionVersion,
        user.updatedAt,
        user.lastLoginAt,
      ],
    );
  },
  async recordLogin(id, at) {
    await pg(`UPDATE app_users SET last_login_at = $2 WHERE id = $1`, [id, at]);
  },
  async insertToken(token) {
    await pg(
      `INSERT INTO app_user_tokens (id, user_id, purpose, token_hash, expires_at, created_by, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        token.id,
        token.userId,
        token.purpose,
        token.tokenHash,
        token.expiresAt,
        token.createdBy,
        token.createdAt,
      ],
    );
  },
  async tokenByHash(tokenHash) {
    const [row] = await pg<TokenRow>(
      `SELECT id, user_id, purpose, token_hash, expires_at, used_at, created_by, created_at
       FROM app_user_tokens WHERE token_hash = $1`,
      [tokenHash],
    );
    return row ? tokenFromRow(row) : undefined;
  },
  async claimToken(id) {
    const rows = await pg<{ id: string }>(
      `UPDATE app_user_tokens SET used_at = NOW() WHERE id = $1 AND used_at IS NULL RETURNING id`,
      [id],
    );
    return rows.length === 1;
  },
  async revokeTokens(userId) {
    await pg(`UPDATE app_user_tokens SET used_at = NOW() WHERE user_id = $1 AND used_at IS NULL`, [
      userId,
    ]);
  },
};

export function userRepository(): UserRepository {
  return authStoreBackend() === "postgres" ? postgresRepository : jsonRepository;
}

/** Test helper: forget every stored user and token in the local JSON store. */
export async function resetLocalUserStore(): Promise<void> {
  if (process.env.NODE_ENV === "production")
    throw new StorageError("reset_forbidden", "Resetting users is disabled in production");
  await writeQueue;
  await fs.rm(userFilePath(), { force: true });
}

import { promises as fs } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { StorageError } from "@/lib/domain/errors";
import { authSql, authStoreBackend } from "@/lib/auth/store";

export const accessRequestSchema = z
  .object({
    name: z.string().trim().min(2).max(120),
    email: z.string().trim().email().max(254),
    message: z.string().trim().max(500).optional(),
  })
  .strict();

export type AccessRequestInput = z.infer<typeof accessRequestSchema>;
export type AccessRequestStatus = "pending" | "approved" | "rejected";
export type StoredAccessRequest = AccessRequestInput & {
  id: string;
  requestedRole: "accountant";
  status: AccessRequestStatus;
  createdAt: string;
  reviewedAt?: string;
  reviewedBy?: string;
};

let localWriteQueue: Promise<void> = Promise.resolve();

function localPath(): string {
  return (
    process.env.ACCESS_REQUESTS_FILE ??
    (process.env.NODE_ENV === "test"
      ? path.join("/tmp", `ledgerflow-access-requests-${process.pid}.json`)
      : path.join(process.cwd(), "data", "access-requests.json"))
  );
}

function normalize(input: AccessRequestInput): StoredAccessRequest {
  return {
    id: `access_${randomUUID()}`,
    name: input.name.trim(),
    email: input.email.trim().toLowerCase(),
    message: input.message?.trim() || undefined,
    requestedRole: "accountant",
    status: "pending",
    createdAt: new Date().toISOString(),
  };
}

async function readLocal(): Promise<StoredAccessRequest[]> {
  try {
    const requests = JSON.parse(
      await fs.readFile(/*turbopackIgnore: true*/ localPath(), "utf8"),
    ) as StoredAccessRequest[];
    if (!Array.isArray(requests)) throw new Error("not an array");
    return requests;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new StorageError("access_request_storage_invalid", "Access requests could not be read");
  }
}

async function mutateLocal<T>(mutator: (requests: StoredAccessRequest[]) => T): Promise<T> {
  let result!: T;
  const operation = localWriteQueue.then(async () => {
    const filename = localPath();
    await fs.mkdir(path.dirname(filename), { recursive: true });
    const requests = await readLocal();
    result = mutator(requests);
    const temporary = `${filename}.${process.pid}.${randomUUID()}.tmp`;
    await fs.writeFile(temporary, JSON.stringify(requests, null, 2), {
      encoding: "utf8",
      mode: 0o600,
    });
    await fs.rename(temporary, filename);
  });
  localWriteQueue = operation.then(
    () => undefined,
    () => undefined,
  );
  await operation;
  return result;
}

async function query<T>(text: string, params: unknown[], code: string, message: string) {
  try {
    return (await authSql().query(text, params)) as T[];
  } catch (error) {
    if (error instanceof StorageError && error.code === "database_not_configured")
      throw new StorageError(
        "access_request_storage_unavailable",
        "Access requests require durable storage in production",
      );
    throw new StorageError(code, message);
  }
}

export async function submitAccessRequest(input: unknown): Promise<{ status: "received" }> {
  const request = normalize(accessRequestSchema.parse(input));
  if (authStoreBackend() === "json") {
    await mutateLocal((requests) => {
      if (!requests.some((item) => item.email === request.email && item.status === "pending"))
        requests.push(request);
    });
  } else {
    await query(
      `INSERT INTO access_requests (id, email, display_name, requested_role, message)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT DO NOTHING`,
      [request.id, request.email, request.name, request.requestedRole, request.message ?? null],
      "access_request_storage_unavailable",
      "Access request could not be saved",
    );
  }
  return { status: "received" };
}

type AccessRequestRow = {
  id: string;
  email: string;
  display_name: string;
  message: string | null;
  status: AccessRequestStatus;
  created_at: unknown;
};

export async function listPendingAccessRequests(): Promise<StoredAccessRequest[]> {
  if (authStoreBackend() === "json")
    return (await readLocal())
      .filter((item) => item.status === "pending")
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const rows = await query<AccessRequestRow>(
    `SELECT id, email, display_name, message, status, created_at
     FROM access_requests WHERE status = 'pending' ORDER BY created_at`,
    [],
    "access_request_storage_unavailable",
    "Access requests could not be loaded",
  );
  return rows.map((row) => ({
    id: row.id,
    email: row.email,
    name: row.display_name,
    message: row.message ?? undefined,
    requestedRole: "accountant",
    status: row.status,
    createdAt:
      row.created_at instanceof Date
        ? row.created_at.toISOString()
        : new Date(String(row.created_at)).toISOString(),
  }));
}

export async function getPendingAccessRequest(
  id: string,
): Promise<StoredAccessRequest | undefined> {
  return (await listPendingAccessRequests()).find((item) => item.id === id);
}

/** Moves a pending request to approved/rejected. Returns false if it was no longer pending. */
export async function markAccessRequestReviewed(
  id: string,
  status: "approved" | "rejected",
  reviewer: string,
): Promise<boolean> {
  const reviewedAt = new Date().toISOString();
  if (authStoreBackend() === "json")
    return mutateLocal((requests) => {
      const request = requests.find((item) => item.id === id && item.status === "pending");
      if (!request) return false;
      Object.assign(request, { status, reviewedAt, reviewedBy: reviewer });
      return true;
    });
  const rows = await query<{ id: string }>(
    `UPDATE access_requests SET status = $2, reviewed_at = $3, reviewed_by = $4
     WHERE id = $1 AND status = 'pending' RETURNING id`,
    [id, status, reviewedAt, reviewer],
    "access_request_storage_unavailable",
    "Access request could not be updated",
  );
  return rows.length === 1;
}

"use client";

import { useCallback, useEffect, useState } from "react";
import { Icon, ModalFrame } from "@/components/ui";

type Role = "admin" | "accountant" | "viewer";
type Member = {
  id: string;
  email: string;
  name: string;
  role: Role;
  status: "invited" | "active" | "disabled";
  createdBy: string;
  createdAt: string;
  lastLoginAt: string | null;
};
type AccessRequest = {
  id: string;
  name: string;
  email: string;
  message?: string;
  createdAt: string;
};
type Team = {
  users: Member[];
  bootstrap: Array<{ email: string; role: Role }>;
  accessRequests: AccessRequest[];
};
type PasswordLink = { url: string; purpose: "invite" | "reset"; expiresAt: string };
type SharedLink = PasswordLink & { email: string };

const roleHelp: Record<Role, string> = {
  admin: "Everything, including team, settings and integrations",
  accountant: "Import, reconcile, issue invoices and add customers",
  viewer: "Read-only access to books and reports",
};

async function call<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    ...init,
    headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const issue = (payload.issues as Array<{ message?: string }> | undefined)?.[0]?.message;
    const error = new Error(issue ?? payload.error ?? "Request failed") as Error & {
      status?: number;
    };
    error.status = response.status;
    throw error;
  }
  return payload as T;
}

function when(value: string | null): string {
  if (!value) return "Never";
  return new Intl.DateTimeFormat("en-IN", { dateStyle: "medium", timeStyle: "short" }).format(
    new Date(value),
  );
}

function errorText(reason: unknown, fallback: string): string {
  return reason instanceof Error ? reason.message : fallback;
}

export default function TeamPanel({
  currentEmail,
  onToast,
  onSignedOut,
}: {
  currentEmail: string;
  onToast: (message: string) => void;
  onSignedOut: () => void;
}) {
  const [team, setTeam] = useState<Team | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [inviting, setInviting] = useState(false);
  const [shared, setShared] = useState<SharedLink | null>(null);
  const [approveRoles, setApproveRoles] = useState<Record<string, Role>>({});

  const load = useCallback(async () => {
    try {
      setTeam(await call<Team>("/api/users"));
      setError("");
    } catch (reason) {
      if ((reason as { status?: number }).status === 401) onSignedOut();
      setError(errorText(reason, "Team members could not be loaded"));
    }
  }, [onSignedOut]);

  useEffect(() => {
    void load();
  }, [load]);

  const run = async (key: string, work: () => Promise<void>) => {
    setBusy(key);
    setError("");
    try {
      await work();
      await load();
    } catch (reason) {
      if ((reason as { status?: number }).status === 401) onSignedOut();
      setError(errorText(reason, "That change could not be saved"));
    } finally {
      setBusy(null);
    }
  };

  const changeRole = (member: Member, role: Role) =>
    run(`role:${member.id}`, async () => {
      await call(`/api/users/${member.id}`, {
        method: "PATCH",
        body: JSON.stringify({ role }),
      });
      onToast(`${member.name} is now ${role === "admin" ? "an" : "a"} ${role}`);
    });

  const toggleAccess = (member: Member) => {
    const disabling = member.status !== "disabled";
    if (
      disabling &&
      !window.confirm(
        `Disable ${member.name}? They will be signed out everywhere and can't sign in until re-enabled.`,
      )
    )
      return;
    void run(`status:${member.id}`, async () => {
      await call(`/api/users/${member.id}`, {
        method: "PATCH",
        body: JSON.stringify({ status: disabling ? "disabled" : "active" }),
      });
      onToast(disabling ? `${member.name} was disabled` : `${member.name} was re-enabled`);
    });
  };

  const createLink = (member: Member) =>
    run(`link:${member.id}`, async () => {
      const { link } = await call<{ link: PasswordLink }>(`/api/users/${member.id}/password-link`, {
        method: "POST",
      });
      setShared({ ...link, email: member.email });
    });

  const review = (request: AccessRequest, decision: "approve" | "reject") =>
    run(`review:${request.id}`, async () => {
      const result = await call<{ link?: PasswordLink }>(`/api/access-requests/${request.id}`, {
        method: "POST",
        body: JSON.stringify(
          decision === "approve"
            ? { decision, role: approveRoles[request.id] ?? "accountant" }
            : { decision },
        ),
      });
      if (result.link) setShared({ ...result.link, email: request.email });
      else onToast(`Declined ${request.email}`);
    });

  const pendingInvites = team?.users.filter((member) => member.status === "invited").length ?? 0;

  return (
    <>
      <div className="page-heading">
        <div>
          <div className="eyebrow">Workspace administration</div>
          <h1>Team</h1>
          <p>Invite people, choose what they can do, and remove access when they leave.</p>
        </div>
        <button className="button primary" onClick={() => setInviting(true)}>
          <Icon name="plus" size={16} /> Invite member
        </button>
      </div>

      {error && (
        <div className="form-error team-error" role="alert">
          {error}
        </div>
      )}

      {!team && !error && <p className="team-loading">Loading team…</p>}

      {team && team.accessRequests.length > 0 && (
        <section className="card team-card">
          <div className="table-toolbar">
            <div>
              <h2 className="toolbar-title">Access requests</h2>
              <span className="toolbar-subtitle">
                {team.accessRequests.length} waiting for review
              </span>
            </div>
          </div>
          <ul className="team-requests">
            {team.accessRequests.map((request) => (
              <li key={request.id}>
                <div className="team-person">
                  <strong>{request.name}</strong>
                  <span>{request.email}</span>
                  {request.message && <q>{request.message}</q>}
                  <small>Requested {when(request.createdAt)}</small>
                </div>
                <div className="team-request-actions">
                  <label>
                    <span className="sr-only">Role for {request.name}</span>
                    <select
                      value={approveRoles[request.id] ?? "accountant"}
                      onChange={(event) =>
                        setApproveRoles((current) => ({
                          ...current,
                          [request.id]: event.target.value as Role,
                        }))
                      }
                    >
                      <option value="accountant">Accountant</option>
                      <option value="viewer">Viewer</option>
                      <option value="admin">Admin</option>
                    </select>
                  </label>
                  <button
                    className="button primary small"
                    disabled={busy !== null}
                    onClick={() => void review(request, "approve")}
                  >
                    Approve
                  </button>
                  <button
                    className="button quiet small"
                    disabled={busy !== null}
                    onClick={() => void review(request, "reject")}
                  >
                    Decline
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}

      {team && (
        <section className="card table-card team-card">
          <div className="table-toolbar">
            <div>
              <h2 className="toolbar-title">Members</h2>
              <span className="toolbar-subtitle">
                {team.users.length + team.bootstrap.length} people
                {pendingInvites ? ` · ${pendingInvites} invite pending` : ""}
              </span>
            </div>
          </div>
          <div className="team-table-wrap">
            <table className="team-table">
              <thead>
                <tr>
                  <th>Member</th>
                  <th>Role</th>
                  <th>Status</th>
                  <th>Last sign-in</th>
                  <th aria-label="Actions" />
                </tr>
              </thead>
              <tbody>
                {team.bootstrap.map((account) => (
                  <tr key={`bootstrap:${account.email}`}>
                    <td>
                      <div className="team-person">
                        <strong>
                          {account.email}
                          {account.email === currentEmail && <em> (you)</em>}
                        </strong>
                        <span>Owner account from deployment settings</span>
                      </div>
                    </td>
                    <td className="team-role-text">{account.role}</td>
                    <td>
                      <span className="status-pill bootstrap">Built-in</span>
                    </td>
                    <td>—</td>
                    <td className="team-actions">
                      <span className="team-note">Managed in environment</span>
                    </td>
                  </tr>
                ))}
                {team.users.map((member) => {
                  const self = member.email === currentEmail;
                  return (
                    <tr key={member.id} className={member.status === "disabled" ? "muted-row" : ""}>
                      <td>
                        <div className="team-person">
                          <strong>
                            {member.name}
                            {self && <em> (you)</em>}
                          </strong>
                          <span>{member.email}</span>
                        </div>
                      </td>
                      <td>
                        <select
                          aria-label={`Role for ${member.name}`}
                          value={member.role}
                          disabled={self || busy !== null || member.status === "disabled"}
                          onChange={(event) => void changeRole(member, event.target.value as Role)}
                          title={roleHelp[member.role]}
                        >
                          <option value="admin">Admin</option>
                          <option value="accountant">Accountant</option>
                          <option value="viewer">Viewer</option>
                        </select>
                      </td>
                      <td>
                        <span className={`status-pill ${member.status}`}>
                          {member.status === "invited"
                            ? "Invite pending"
                            : member.status === "active"
                              ? "Active"
                              : "Disabled"}
                        </span>
                      </td>
                      <td>{when(member.lastLoginAt)}</td>
                      <td className="team-actions">
                        {!self && member.status !== "disabled" && (
                          <button
                            className="button secondary small"
                            disabled={busy !== null}
                            onClick={() => void createLink(member)}
                          >
                            <Icon name="key" size={14} />
                            {member.status === "invited" ? "New invite link" : "Reset link"}
                          </button>
                        )}
                        {!self && (
                          <button
                            className="button quiet small"
                            disabled={busy !== null}
                            onClick={() => toggleAccess(member)}
                          >
                            {member.status === "disabled" ? "Re-enable" : "Disable"}
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {!team.users.length && (
            <p className="team-empty">
              Nobody has been invited yet. Invite your accountant or a reviewer to get started.
            </p>
          )}
        </section>
      )}

      <section className="team-roles" aria-label="What each role can do">
        {(Object.keys(roleHelp) as Role[]).map((role) => (
          <div key={role}>
            <strong>{role}</strong>
            <span>{roleHelp[role]}</span>
          </div>
        ))}
      </section>

      {inviting && (
        <InviteModal
          onClose={() => setInviting(false)}
          onInvited={(link, email) => {
            setInviting(false);
            setShared({ ...link, email });
            void load();
          }}
        />
      )}
      {shared && <LinkModal link={shared} onClose={() => setShared(null)} />}
    </>
  );
}

function InviteModal({
  onClose,
  onInvited,
}: {
  onClose: () => void;
  onInvited: (link: PasswordLink, email: string) => void;
}) {
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<Role>("accountant");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setSaving(true);
    setError("");
    try {
      const result = await call<{ link: PasswordLink; user: Member }>("/api/users", {
        method: "POST",
        body: JSON.stringify({ name, email, role }),
      });
      onInvited(result.link, result.user.email);
    } catch (reason) {
      setError(errorText(reason, "The invite could not be created"));
    } finally {
      setSaving(false);
    }
  };
  return (
    <ModalFrame title="Invite a team member" eyebrow="Team" onClose={onClose}>
      <form className="modal-form" onSubmit={submit}>
        {error && <div className="form-error">{error}</div>}
        <label>
          Full name
          <input
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="Priya Sharma"
            autoComplete="off"
            required
            minLength={2}
          />
        </label>
        <label>
          Work email
          <input
            type="email"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            placeholder="priya@yourfirm.in"
            autoComplete="off"
            required
          />
        </label>
        <label>
          Role
          <select value={role} onChange={(event) => setRole(event.target.value as Role)}>
            <option value="accountant">Accountant</option>
            <option value="viewer">Viewer</option>
            <option value="admin">Admin</option>
          </select>
          <small>{roleHelp[role]}</small>
        </label>
        <div className="modal-summary">
          <span>What happens next</span>
          <strong>You get a one-time invite link to share with them.</strong>
          <small>
            They open it, choose a password, and they’re in. The link expires in 3 days.
          </small>
        </div>
        <div className="modal-actions">
          <button type="button" className="button quiet" onClick={onClose}>
            Cancel
          </button>
          <button className="button primary" disabled={saving}>
            {saving ? "Creating…" : "Create invite"} <Icon name="arrow" size={15} />
          </button>
        </div>
      </form>
    </ModalFrame>
  );
}

function LinkModal({ link, onClose }: { link: SharedLink; onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(link.url);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };
  return (
    <ModalFrame
      title={link.purpose === "invite" ? "Share this invite link" : "Share this reset link"}
      eyebrow={link.email}
      onClose={onClose}
    >
      <div className="modal-form">
        <p className="team-link-copy">
          Send this link to <strong>{link.email}</strong> privately (for example, over WhatsApp or
          email). It works once and expires {when(link.expiresAt)}. Any earlier link for this person
          has stopped working.
        </p>
        <div className="team-link-row">
          <input
            readOnly
            value={link.url}
            aria-label="One-time link"
            onFocus={(event) => event.target.select()}
          />
          <button type="button" className="button primary" onClick={() => void copy()}>
            <Icon name={copied ? "check" : "copy"} size={15} /> {copied ? "Copied" : "Copy"}
          </button>
        </div>
        <small className="team-note">
          This link is shown only now. If it gets lost, create a new one from the Team page.
        </small>
        <div className="modal-actions">
          <button type="button" className="button primary" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </ModalFrame>
  );
}

export function ChangePasswordModal({
  onClose,
  onChanged,
}: {
  onClose: () => void;
  onChanged: () => void;
}) {
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (newPassword !== confirm) {
      setError("The new passwords don't match");
      return;
    }
    setSaving(true);
    setError("");
    try {
      await call("/api/account/password", {
        method: "POST",
        body: JSON.stringify({ currentPassword, newPassword }),
      });
      onChanged();
    } catch (reason) {
      setError(errorText(reason, "Your password could not be changed"));
    } finally {
      setSaving(false);
    }
  };
  return (
    <ModalFrame title="Change your password" eyebrow="Account security" onClose={onClose}>
      <form className="modal-form" onSubmit={submit}>
        {error && <div className="form-error">{error}</div>}
        <label>
          Current password
          <input
            type="password"
            value={currentPassword}
            onChange={(event) => setCurrentPassword(event.target.value)}
            autoComplete="current-password"
            required
          />
        </label>
        <label>
          New password
          <input
            type="password"
            value={newPassword}
            onChange={(event) => setNewPassword(event.target.value)}
            autoComplete="new-password"
            minLength={12}
            required
          />
          <small>At least 12 characters. A short phrase is easier to remember.</small>
        </label>
        <label>
          Confirm new password
          <input
            type="password"
            value={confirm}
            onChange={(event) => setConfirm(event.target.value)}
            autoComplete="new-password"
            minLength={12}
            required
          />
        </label>
        <div className="modal-summary">
          <span>Other devices</span>
          <small>Changing your password signs you out everywhere else.</small>
        </div>
        <div className="modal-actions">
          <button type="button" className="button quiet" onClick={onClose}>
            Cancel
          </button>
          <button className="button primary" disabled={saving}>
            {saving ? "Saving…" : "Change password"}
          </button>
        </div>
      </form>
    </ModalFrame>
  );
}

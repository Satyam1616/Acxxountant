"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { Icon } from "@/components/ui";

export default function SetPasswordScreen() {
  const [token, setToken] = useState<string | null | undefined>(undefined);
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState("");
  const [working, setWorking] = useState(false);

  useEffect(() => {
    // The token lives in the URL fragment, which browsers never send to the server.
    const value = new URLSearchParams(window.location.hash.slice(1)).get("token");
    // Remove it from the address bar and history right away.
    if (value) window.history.replaceState(null, "", window.location.pathname);
    // Effects can run twice (React Strict Mode); keep the token from the first read.
    setToken((current) => current || value);
  }, []);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (password !== confirm) {
      setError("The passwords don't match");
      return;
    }
    setWorking(true);
    setError("");
    try {
      const response = await fetch("/api/auth/password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token, password }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok)
        throw new Error(
          (payload.issues as Array<{ message?: string }> | undefined)?.[0]?.message ??
            payload.error ??
            "Your password could not be saved",
        );
      window.location.replace("/");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Your password could not be saved");
      setWorking(false);
    }
  };

  return (
    <main className="auth-screen">
      <div className="auth-card">
        <div className="brand auth-brand">
          <div className="brand-mark">LF</div>
          <div>
            <strong>ledgerflow</strong>
            <span>finance workspace</span>
          </div>
        </div>
        <div className="auth-heading">
          <span className="eyebrow">Account setup</span>
          <h1>Choose your password</h1>
          <p>You’ll use it with your work email to sign in to LedgerFlow.</p>
        </div>
        {token === undefined ? null : !token ? (
          <div className="form-error">
            This page needs the full link you were sent. Ask your workspace admin for a new invite
            or reset link.
          </div>
        ) : (
          <form className="modal-form" onSubmit={submit}>
            {error && <div className="form-error">{error}</div>}
            <label>
              New password
              <input
                type="password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                autoComplete="new-password"
                minLength={12}
                maxLength={128}
                required
                autoFocus
              />
              <small>At least 12 characters. A short phrase is easier to remember.</small>
            </label>
            <label>
              Confirm password
              <input
                type="password"
                value={confirm}
                onChange={(event) => setConfirm(event.target.value)}
                autoComplete="new-password"
                minLength={12}
                maxLength={128}
                required
              />
            </label>
            <button className="button primary full" disabled={working}>
              {working ? "Saving…" : "Save and sign in"} <Icon name="arrow" size={15} />
            </button>
          </form>
        )}
        <div className="auth-switch">
          Already have a password? <Link href="/">Sign in</Link>
        </div>
        <div className="auth-foot">
          <Icon name="check" size={14} /> This link works once and then expires.
        </div>
      </div>
    </main>
  );
}

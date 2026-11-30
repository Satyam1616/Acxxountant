# LedgerFlow

LedgerFlow is a full-stack, local-first accounts-receivable workspace. It imports bank activity, proposes invoice matches with a deterministic rules engine, lets a finance user approve or reject the suggestion, and posts balanced double-entry journal entries. The application is intentionally designed so that an AI provider can suggest decisions without ever writing accounting lines.

## What is included

- **Overview** with receivables KPIs, aging visualization, attention queue, and recent activity.
- **Reconcile** queue with confidence scores, split-payment suggestions, category suggestions, CSV import, approval, exclusion, and undo/reversal.
- **Invoices** with an issue flow that writes an AR/revenue journal entry.
- **Customers** directory with customer creation and outstanding balances.
- **Ledger** with immutable journal entries and a visible balance invariant.
- **Reports** for A/R aging, trial balance, profit and loss, and balance sheet.
- **Settings** for auto-apply confidence and provider selection.
- **Audit events** for every financial mutation.
- **Public landing screen** with a secure sign-in entry point and a compact first-login workspace guide.
- **Deterministic domain engine** using `bigint` minor-unit money, exact matching, categorization rules, journal validation, and reversal entries.
- **Storage**: an atomic JSON adapter (`data/ledgerflow.json`) for offline development, and a PostgreSQL adapter (`STORAGE_ADAPTER=postgres` + `DATABASE_URL`) for production.

## Requirements

- Node.js `22.23.3` (see `.nvmrc`)
- npm 10+

No database, API key, or network connection is required for the local demo. The default rules provider is free and deterministic.

## Setup

```bash
npm ci
cp .env.example .env.local
npm run dev
```

Open [http://localhost:3000](http://localhost:3000). The first request creates a seeded workspace with customers, invoices, bank transactions, proposed matches, and a balanced ledger in `data/ledgerflow.json`.

In development, sign in with `admin@ledgerflow.local` and password `demo` when no auth variables are configured. Never use those fallback credentials in a deployed environment.

### India localization

Fresh local workspaces use Indian defaults: INR as the base currency and `Asia/Kolkata` as the workspace timezone. INR is stored as integer paise, displays with the `₹` symbol and Indian lakh/crore grouping (for example, `₹1,23,456.78`), and accepts comma-grouped rupee values during CSV import. The currency selector continues to support USD, EUR, GBP, CAD, JPY, KRW, BHD, and KWD.

Existing workspaces are not silently converted from USD or another currency. Change a base currency only before financial activity exists, or add an explicit conversion workflow first. GST, GSTIN/PAN, HSN/SAC, and statutory Indian tax reports are intentionally outside this localization step.

For the disposable `org_demo` showcase workspace only, an explicit reset replaces the stored demo data with the INR seed (including ₹1,25,000.00 and ₹48,000.00 invoices) and rebuilds its normalized records. This is **replacement, not currency conversion**. It is destructive: run it only for demo data you have agreed to discard. Close editing sessions/stop workers and take a database snapshot first. Migration `006` must already be applied; do not edit or rerun applied migrations by hand.

Preview first (read-only; no confirmation required):

```bash
set -a
. ./.env.local
set +a
npm run db:reset-demo-inr
```

Then explicitly apply:

```bash
RESET_DEMO_CONFIRM=RESET_ORG_DEMO npm run db:reset-demo-inr -- --apply
```

The backup, scoped deletions, rebuild, snapshot replacement, and accounting verification run in **one transaction**. A failure rolls everything back. The reset requires `org_demo` / `entity_demo`, locks the current snapshot, and rejects a version change or mixed-tenant snapshot. It refuses to reset when provider connections, jobs, pending OAuth, or extended accounting records exist, rather than deleting records outside the legacy demo scope. Users, memberships, authentication configuration, other tenants, and relational audit history remain untouched.

On success, the output includes a `backupId`: the old JSON snapshot is retained in the same database's `ledgerflow_state` table under that ID. Do not commit/export that payload. Restoration requires an operator-controlled restore of the snapshot and corresponding relational records together, or restoring the pre-reset database snapshot; do not simply relabel currencies. A second reset is rejected with `demo_already_reset` so new INR work is not erased accidentally.

After deploying the code, reload the browser and confirm **Workspace · INR**, issue a test invoice with paise, import its INR payment, approve it, and inspect Ledger/Reports. Settings locks base currency after invoices, transactions, journal entries or matches exist. Saving unrelated settings still works; a direct forbidden currency change returns HTTP `400`, not a misleading storage `503`. `/api/auth/session` returning `401` while logged out is expected.

## Checks

Run the same checks used by CI/build environments:

```bash
npm test                 # domain + application tests, offline
npm run lint             # ESLint with Next.js and TypeScript rules
npm run typecheck        # strict TypeScript check
npm run build            # production Next.js build
npm run smoke            # approve a payment and verify ledger/report invariants
npm run db:migrate       # apply the shared PostgreSQL table (requires DATABASE_URL)
npm run db:backfill      # copy the legacy JSON workspace into normalized tables (after migration)
npm run vercel:deploy    # deploy a production build after Vercel authentication
```

The required checks are intentionally local and do not need provider credentials or a running database. Tests and smoke checks use isolated temporary JSON files and never reset `data/ledgerflow.json` or PostgreSQL.

`npm test` also runs the reset SQL against PGlite (PostgreSQL compiled to WASM, pinned as a development-only dependency). These offline tests apply the real migrations and verify rollback, row-level tenant isolation, backups, and preservation of memberships/audit history. No PostgreSQL system installation is needed.

## Vercel deployment

Authenticate the local CLI without placing a token in the repository:

```bash
npx vercel login
npm run vercel:deploy
```

For CI, provide `VERCEL_TOKEN` through the CI secret store and run `npx vercel --prod --token "$VERCEL_TOKEN"`. Configure any production secrets from `.env.example` in the Vercel project settings. The JSON adapter is suitable for a single persistent instance only; use a shared database adapter before scaling to multiple serverless instances.

## CSV import format

The importer accepts common bank exports with automatic header detection. The minimum required columns are `Date` and either `Amount` or separate `Debit`/`Credit` columns. It also understands `Description`, `Memo`, `Reference`, `Counterparty`, parentheses, `DR`/`CR`, and BOMs. For INR, slash/dash dates are **day-first** (`20/10/2026`); other currencies retain month-first parsing. ISO `YYYY-MM-DD` is unambiguous for every currency. Quote comma-grouped amounts. Wrong currency symbols, excess decimals, conflicting debit/credit indicators, and mismatched explicit `Currency` columns are rejected per row. An on-screen sample is illustrative only; select a CSV to import actual records.

Example:

```csv
Date,Amount,Description,Reference,Counterparty
2026-10-20,"₹1,25,000.00",Acme payment,INV-1048,Acme Industries
2026-10-21,-42.50,AWS cloud hosting,AWS-OCT,Amazon Web Services
```

Re-importing the same external reference is safe: duplicate rows are skipped.

## Accounting safety model

1. Money is parsed as integer minor units and represented by `bigint` in the domain. No floating-point arithmetic is used for decisions or postings.
2. A journal entry must have at least two positive lines and exact debit/credit equality.
3. Invoice payments cannot apply more than the invoice's open balance. Excess cash is posted to unapplied customer cash.
4. Split payments use a bounded deterministic subset search. Ambiguous combinations stay in the review queue.
5. Posted entries are never edited. Undo creates a reversing journal entry and updates the reconciliation status.
6. A transaction can only be posted once, and the local write adapter serializes updates to prevent lost writes.
7. Reports are calculated from journal lines and historical approved allocations, not from display-only status fields.

## Project structure

```text
app/                         Next.js App Router pages and API routes
components/Workspace.tsx     Responsive finance workspace UI
lib/domain/                  Pure money, matching, categorization, ledger, import, report logic
lib/application.ts           Application use cases and audit mutations
lib/store/                   Seed data, JSON persistence, wire serialization
tests/                       Offline unit and workflow tests
scripts/smoke.ts             End-to-end local invariant check
Dockerfile                   Reproducible production container
```

## Deployment path

The included Dockerfile builds a standalone Next.js image:

```bash
docker run --rm -p 3000:3000 -v ledgerflow-data:/app/data ledgerflow
```

For a single-instance development deployment, persist `/app/data`. Production now supports a shared Neon/PostgreSQL state adapter over Neon's HTTPS SQL endpoint. Set `STORAGE_ADAPTER=postgres`, `DATABASE_URL`, `AUTH_SECRET`, `APP_AUTH_EMAIL`, and a strong `APP_AUTH_PASSWORD`. The application fails closed in production when durable storage or authentication is not configured. `ALLOW_EPHEMERAL_STORAGE=true` is available only for an explicitly disposable demo and should never be used for financial records.

Before the first production request, export the production `DATABASE_URL` and run `npm run db:migrate` against the production database. The migration runner uses Neon's HTTPS transaction API, takes a transaction-scoped advisory lock before applying migration guards, verifies checksums, and commits the complete release atomically. This avoids requiring a WebSocket connection from restricted WSL or CI networks. The adapter also creates the legacy table defensively, but migrations should be applied explicitly as part of release automation.

After the migrations succeed, run `npm run db:backfill` once to copy the legacy `ledgerflow_state` demo into the normalized tenant, accounting, document, bank, match, and audit tables. If the fresh database has no legacy snapshot yet, the backfill creates the local seed first. The HTTPS transaction sets the tenant context, inserts journal entries before documents, is idempotent, and never deletes the legacy snapshot. Readiness remains `503` until both migration and backfill are complete.

Generate a strong application secret with `openssl rand -base64 32`, set it as `AUTH_SECRET`, and configure `APP_AUTH_PASSWORD` with at least 12 characters. In Vercel, add these values under **Project Settings → Environment Variables** for Production and redeploy. Do not commit `.env.local` or provider tokens.

### Roles, team members, and access requests

The API enforces three roles: `admin`, `accountant`, and `viewer`. Admins can manage the team, workspace settings and integrations; accountants can import, reconcile, issue invoices, and manage customers; viewers have read-only access. The UI hides controls the current role cannot use, while the API remains the final authorization boundary.

**Owner (bootstrap) accounts** come from the environment: `APP_AUTH_EMAIL` / `APP_AUTH_PASSWORD` / `APP_AUTH_ROLE`, or `APP_AUTH_USERS` as a JSON array of `{ "email", "password", "role" }`. At least one is required, so an admin can never be locked out. Store their passwords as scrypt hashes (`npm run auth:hash-password`).

**Team members** are managed in the app on the **Team** page (admins only):

- **Invite** someone by name, email and role. LedgerFlow creates a one-time link (`/set-password#token=…`) that the admin shares privately; the person opens it, chooses a password (12+ characters), and is signed in. Invite links expire after 3 days, reset links after 24 hours, and creating a new link cancels the previous one. The token sits in the URL fragment, so it never reaches server or proxy logs, and only its SHA-256 digest is stored.
- **Change roles** at any time; the change applies to sessions that are already signed in.
- **Disable** someone to sign them out everywhere immediately and block sign-in; re-enable to restore access.
- **Reset link** for someone who forgot their password. Members can also change their own password from the key icon in the sidebar, which signs out their other sessions.
- Admins can't change their own role or disable themselves, and the last active admin can't be removed when no owner account is an admin.

**Sign up / request access** on the public pages creates a pending request (name, email, optional message, never a password). Requests are rate-limited and de-duplicated by email. They appear at the top of the Team page, where an admin approves them with a role (which creates an invite link) or declines them. Every team change is recorded in the audit trail.

Accounts are stored in PostgreSQL (`app_users`, `app_user_tokens`) when `DATABASE_URL` is set, otherwise in the ignored `data/users.json`. Migration `008_app_users.sql` must be applied before production use; `/api/health/ready` reports it as pending until then. Emails are not sent automatically yet, so admins share links themselves.

### Integrations

The server now includes credential-free provider ports plus real HTTP flows for Plaid Link/token exchange and QuickBooks/Xero OAuth. Configure the provider variables from `.env.example`, then use these server endpoints from an authenticated admin UI:

```text
POST /api/integrations/plaid/link-token
POST /api/integrations/plaid/exchange
GET  /api/integrations/quickbooks/start
GET  /api/integrations/quickbooks/callback
POST /api/integrations/quickbooks/select
GET  /api/integrations/xero/start
GET  /api/integrations/xero/callback
POST /api/integrations/xero/select
```

Provider tokens are encrypted with `ENCRYPTION_KEY`; OAuth state is one-time, tenant-bound, user-bound, PKCE-protected, and expires after ten minutes. If an accounting provider returns multiple companies, the callback stores a short-lived encrypted pending token and the authenticated client completes selection with the provider's `/select` endpoint. Provider network calls are deliberately kept outside journal posting logic. Configure a durable worker to run `lib/jobs/repository.ts` jobs for initial/incremental syncs.

Health probes are separated into `/api/health/live` and `/api/health/ready`. The latter reports a non-sensitive stable error code when PostgreSQL or durable storage is unavailable.

### Production hardening roadmap

- Add Clerk/Auth.js session validation and enforce organization/entity scope in every application command.
- Replace the JSON adapter with PostgreSQL/Drizzle migrations, row-level tenant scoping, and transaction locks.
- Encrypt integration credentials using `ENCRYPTION_KEY`; never log provider tokens.
- Add Plaid, QuickBooks, and Xero adapters behind ports in `lib/integrations/`.
- Move imports and provider calls to a durable background job/outbox worker.
- Add rate limiting, structured logs, error tracking, backups, retention policies, and Playwright browser tests.
- Add fiscal periods, tax/VAT rules, credit notes, payable invoices, FX, and configurable account mappings before using the system as a statutory ledger.

## License

Private product workspace. Add the license appropriate for your organization before distribution.

## Production checklist

1. `STORAGE_ADAPTER=postgres`, `DATABASE_URL` set, then `npm run db:migrate`.
2. `AUTH_SECRET` of at least 32 random characters (`openssl rand -base64 48`).
3. Store owner-account passwords as scrypt hashes, not plaintext (team members set their own on the Team page invite flow):
   `npm run auth:hash-password -- "<password>"` and put the output in `APP_AUTH_PASSWORD` or the `password` field of `APP_AUTH_USERS`.
4. `APP_URL` set to the public origin (used for the cross-origin mutation check).
5. Run behind HTTPS. `GET /api/health/ready` must return `200` before routing traffic; the Docker image includes a liveness `HEALTHCHECK`.
6. The login/access-request rate limiter is in-memory per instance and trusts `X-Forwarded-For`. Deploy behind a proxy that overwrites that header, and add an edge/WAF rate limit if you run multiple instances.

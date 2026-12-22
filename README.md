# Solvit SMS Sender and Call Tracker V2

React/Express administration portal and ingestion API for the Solvit Android call and SMS tracker.

## Production architecture

- Node.js/Express API and React frontend
- PostgreSQL 18 as the only production database
- One canonical schema in `migrations/`
- Explicit, versioned migrations; application startup never creates or alters tables
- Fail-fast startup when `DATABASE_URL` is absent, PostgreSQL is unavailable, or migrations are behind
- Optional PHP API uses the same PostgreSQL schema and `working_hours_schedule` field

SQLite and automatic database fallback are not supported.

## Local setup

Requirements: Node.js 20 or newer and PostgreSQL.

```bash
npm install
cp .env.example .env
npm run db:migrate
npm run dev
```

Required environment variables:

```env
DATABASE_URL=postgresql://user:password@host:5432/solvit_db
DB_SSL=false
ADMIN_USERNAME=admin
ADMIN_PASSWORD=replace-this
```

Use `DB_SSL=true` for Render. Never commit the real database URL.

## Production deployment on Render

Link the `sms-sender` service to the `solvit-db` PostgreSQL database so Render supplies `DATABASE_URL`.

- Build command: `npm install && npm run build`
- Pre-deploy command: `npm run db:migrate`
- Start command: `npm start`
- Environment: `DB_SSL=true`, plus secure admin credentials

Migrations acquire a PostgreSQL transaction and record each applied file in `schema_migrations`. The first migration creates the canonical tables and preserves a legacy `working_hours_json` value by renaming it to `working_hours_schedule` when encountered.

### Calls Not Returned (Call Activity homepage)

The top of the Call Activity homepage is a worklist of customers whose inbound call Solvit missed and has not yet returned. Each customer belongs to the agent whose phone recorded their most recent missed call, and to a period: **Yesterday** (the calls to return today; on a Monday it covers the weekend back to the last working day, using the working-hours schedule), **Today**, **Earlier** (up to the stale limit) and **Stale** (counted, not listed, and included in the Excel download). Administrators see every agent with their counts, expandable to the customers; an agent login sees only its own linked agent.

A customer is cleared by a later call that reaches them: an outgoing call that connects, or their own inbound call being answered, lasting at least the configured length. Call length is only known for phones running app build 3 or later; a connected call of unknown length counts as a return. Numbers are matched on their last nine digits, repeat callers are grouped into one row, the panel ignores the dashboard filters, and the Exclusions list applies.

Master Settings: "Calls Not Returned: Minimum Return Call Length" (default 30 seconds, 0 to 600; separate from "Minimum Connected Call Duration" so compliance figures are unchanged), "Stale after" (default 14 days) and "Latest agent app build" (default 3). Each agent also shows whether their phone reports the latest app build; phones on builds that predate version reporting show as "Old app, no version reported". The Android changes (real call length, version reporting, retry when offline) are in `android-app/solvit-app-1.2.patch`; see `android-app/PATCH-README.md`. Run migrations through `20261222T1100_agent_app_version_and_unreturned_periods.sql` before using these settings; the Render pre-deploy command does this.

### CS Email SLA pilot

The Email SLA tab uses the nine-mailbox Exchange application RBAC scope and the matching `MICROSOFT_MONITORED_MAILBOXES` allowlist. Do not add `jmining@solvit.co.ke`. Before enabling Email SLA, run migrations through version 015 using the Render pre-deploy command. Migration 014 recalculates existing Email SLA deadlines and breach flags using Monday-Friday 8 AM-5 PM Nairobi time, preserving prior values and cleared stale alerts in `email_sla_recalculation_audit`. Migration 015 adds CS routing reasons, Outlook links, and approved greeting names. Set `EMAIL_SLA_ENABLED=true`, `EMAIL_SLA_START_AT`, the Microsoft tenant/client/secret values, `MICROSOFT_CS_GROUP_ADDRESS`, `MICROSOFT_CS_DEFAULT_OWNER=cmbugua@solvit.co.ke`, and the explicit monitored mailbox list. For CS staff sign-in, also set `SESSION_SECRET` to a random value of at least 32 characters and `MICROSOFT_REDIRECT_URI` to the exact Web redirect registered in the Entra application, for example `https://sms-sender-7pbe.onrender.com/api/email-auth/callback`.

Callback workflow migrations 024 and 025 add multi-number matching, agent aliases/review, call-plus-SMS closure thresholds, unmatched-activity diagnostics, and the optional daily communication summary. Automatic maximum-attempt closure counts only distinct Android `CALL/OUTGOING` activity and requires both the configured call and SMS minimums. On the first start of the final callback build, the idempotent `closure_rule_reopen_v1` job audits records closed under the former rule, reopens only non-compliant records, and preserves snapshots for the downloadable audit report. Daily summaries are disabled by default; when enabled in Master Settings they run at 08:00 Africa/Nairobi and require `GMAIL_USER` and `GMAIL_APP_PASSWORD` in the Render environment.

Admins continue using the SMS Sender password. CS staff use Microsoft sign-in on the same portal; their Email SLA API access is restricted to their own approved mailbox. New CS messages are assigned in this order: a monitored member explicitly in To, one unambiguous approved name/address in the first 300 characters of Graph's body preview, a configured rule, then Caroline Mbugua as the generic default. CC-only membership does not establish ownership. Complete bodies and body previews are not stored. Each new assignment records its reason and the queue links directly to the Graph-provided Outlook message. Admins can reassign and adjust availability/rotation in Email SLA settings. Staff see their own awaiting-response queue and in-app notices for new or reassigned messages; they reply in Outlook. Once a synced reply moves a message to In progress, its assigned member can open that queue and mark it resolved through a confirmation dialog. The resolution timestamp, member account, and optional note are recorded. Admins can resolve any open message as an override; a shared admin login identifies the admin account, not the individual person. Notices are visible only while the portal is open and are not email, SMS, or Teams push notifications.

Email SLA time is Monday-Friday, 8 AM-5 PM Africa/Nairobi. The clock pauses overnight and on weekends. Admins must enter Kenyan public holiday dates in Email SLA settings; an empty list does **not** exclude holidays. Migration 014 uses each existing email's settings snapshot where available, and current settings for older rows without one; subsequent settings edits do not rewrite recorded deadlines. Validate one member's sign-in, assignment notice, Outlook reply sync, and another member's denied access before widening the pilot.

### Pending Approval

Pending Approval (after Pending Submissions in the navigation) clears jobs that are valued and submitted but cannot be approved because documents are missing. It was specified by the section's manager as the "Pending Approvals Desk" and is built into this portal on PostgreSQL. Migrations `20261123T1000_pending_approval.sql` (schema) and `20261123T1001_pending_approval_seed.sql` (the November sample jobs, 111 solver contacts and the AM/valuation team addresses) must be applied with the usual pre-deploy command.

- **Access:** the same structure as the other sections. Administrators always; agents whose agent tag equals the approvals team tag (default `Approvals Team`, changed by an administrator in Pending Approval, Import & Settings). Only the team tag and the sender mailboxes are administrator-only; the weekly upload, team emails, solver contacts and report target are open to the section's members.
- **Jobs** arrive only by uploading the weekly pending-jobs Excel export (Import & Settings). Open jobs missing from a new upload are shown and only closed, as approved, after the user confirms (the latest upload only, once).
- **Routing:** Solver and Broker jobs are phoned; Ref Agent jobs are emailed to the AM team member who initiated them; Channel Partner and Not recorded jobs are emailed to the insurer; Not found is inferred or set by hand. An email covering more than one job always carries an Excel list. Document received closes the job and emails the allocated valuer and the solver. A job with 3 or more follow-ups and no approval is non-actionable.
- **Concurrency:** follow-ups are append-only rows and closing is guarded, so two people working the same job never overwrite each other.
- **KPI Dashboard:** conversion against an adjustable target (default 99%), by period, reason, source and insurer, Segment 1 and Segment 2, team activity, with an Excel download.
- **Email** goes through Microsoft Graph with the existing `MICROSOFT_TENANT_ID`, `MICROSOFT_CLIENT_ID` and `MICROSOFT_CLIENT_SECRET`, and needs the **application** permission `Mail.Send`. Until it is granted the section works fully except sending, and shows "Email is not configured". `Mail.Send` as an application permission can send as any mailbox, so restrict it to the mailboxes the section uses with an Exchange Online Application Access Policy (`New-ApplicationAccessPolicy`) or RBAC for Applications before enabling it. Each login sends from the mailbox an administrator lists for it, otherwise from the default sender mailbox (or `PENDING_APPROVAL_MAIL_FROM`).
  **Setting it up and proving it works:** an administrator opens Pending Approval, Import & Settings, "Access and email sending". It shows step-by-step instructions, the real status, and a **Check connection and send test email** button. The check confirms the credentials, that Microsoft signs the app in, whether `Mail.Send` is on the app, that a sender mailbox is set, and then sends a real test email as that mailbox. Only an accepted test email marks a mailbox **Verified** (stored per mailbox in `pending_approval_mail_checks`); the credentials merely being present does not. While the logged-in person's sender mailbox is unverified, the section shows a warning and the email dialogs say sending may fail. A failed real send explains what to fix (permission, access policy, or mailbox not found). `PENDING_APPROVAL_ALLOWED_RECIPIENT_DOMAINS` optionally limits recipient domains (blank allows any, as insurers are external).

## Commands

```bash
npm run db:migrate  # apply pending database migrations
npm run db:import-sqlite # one-time, idempotent legacy import from /data/solvit.db
npm run lint        # TypeScript validation
npm run build       # production build
npm start           # start built server
```

## PHP deployment

The optional PHP backend requires PHP with PDO PostgreSQL. Set the same `DATABASE_URL` and run migrations through the Node migration command before serving PHP. `php/schema.sql` is intentionally only a pointer to the canonical migration directory.

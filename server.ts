import { handoverReport, changeHandover } from "./callbackHandover";
import express from "express";
import { createServer as createViteServer } from "vite";
import path from "path";
import { initDatabase, getDb, getPostgresPool } from "./db";
import { getSystemSettings, updateSystemSettings, getSettingsChangeLogs, updateDailySummaryLastSentDate } from "./settingsManager";
import { generateAndSendDailySummary, getNairobiDate } from './dailySummaryEmail';
import { evaluateCompliance, RawEvent, RawAgent } from "./complianceEngine";
import { computeUnreturnedCalls, forDisplay, PERIOD_ORDER, UnreturnedCallsResult } from "./unreturnedCalls";
import { appStatus, parseOccurredAt, parseReportedVersionCode, parseReportedVersionName } from "./agentAppStatus";
import { attachAuth, authContext, clearAdminSession, requireAdmin, requireAuth, requireSection, setUserSession } from './server/auth/adminSession';
import { loadAuthContext } from './server/auth/accountLoader';
import { createUserAccount, listAgentOptions, listUserAccounts, updateUserAccount } from './server/auth/userAccounts';
import { clearEmailMemberSession, emailMember } from './server/auth/emailMemberSession';
import { beginMicrosoftEmailLogin, completeMicrosoftEmailLogin, microsoftEmailLoginAvailable } from './server/auth/microsoftEmailLogin';
import { createEmailRouter } from './server/email/emailRoutes';
import { configuredEmailRuntime, startEmailPolling } from './server/email/emailSyncService';
import {
  getCallbackSettings,
  updateCallbackSettings,
  importCallbackJobs,
  getCallbackJobs,
  updateCallbackJobStatus,
  logCallbackOutcome,
  getCallbackJobLogs,
  closeMaturedCallbackJobs,
  getMaxAttemptsReport,
  getChannelPartnerAllocations,
  setChannelPartnerAllocation,
  backfillAdditionalImportPhones,
  assignCallbackJob,
  assignCallbackJobsBulk,
  addPhoneToCallbackJob,
  getUnmatchedActivity,
  runOneTimeClosureReopen,
  CLOSURE_REOPEN_JOB_KEY,
  normalizeCommunicationType,
  normalizeCommunicationStatus,
} from "./insuranceCallbacks";
import * as XLSX from "xlsx";
import { seedDefaultAdmin, hashPassword, verifyPassword } from "./auth";
import {
  getPendingSubmissionSettings,
  updatePendingSubmissionSettings,
  getValidSubmissionAgents,
  importPendingSubmissions,
  getPendingSubmissionJobs,
  logPendingSubmissionOutcome,
  getPendingSubmissionLogs,
  closeMaturedPendingSubmissions,
  getPendingSubmissionMaxAttemptsReport,
  getPendingSubmissionJobById,
  getPendingSubmissionTeam,
  reassignOpenSubmissions,
  syncPendingSubmissionAssignments,
  ensureSubmissionsAssigned,
} from "./pendingSubmissions";
import { sendError, HttpError } from "./httpError";
import {
  getApprovalSettings, updateApprovalWorkingSettings, updateApprovalAdminSettings, listApprovalSenders, senderMailboxFor, getApprovalDirectory,
  saveApprovalDirectory, upsertApprovalSolvers, setApprovalSolverContact, getApprovalState, getApprovalRevision, listApprovalEmails, listApprovalJobs,
  listApprovalSolvers, logApprovalAttempt, setApprovalRoute, reactivateApprovalJob, setApprovalNoFollowUpReason, closeApprovalJobs, recordApprovalEmail,
  recordSentFollowUp, importApprovalExport, closeMissingFromImport, recordApprovalMailCheck, listApprovalMailChecks, getApprovalMailCheck,
} from "./pendingApprovals";
import { ApprovalMailer, approvalMailConfigFromEnv, NOT_CONFIGURED } from "./pendingApprovalMail";
import { buildReceived, buildSolver, groupBy as approvalGroupBy, type ApprovalContext, type SolverMap } from "./shared/pendingApproval";
import { getPendingSubmissionAgentKpis, getCallbackAgentKpis } from "./agentKpiService";
import { notifySolver } from "./solverNotifications";
import { INTEGRATIONS, getIntegrationPublicView, updateIntegrationSettings, getHostPinnacleConfig } from "./integrationSettings";
import { sendSms, toInternationalMobile } from "./hostPinnacle";
import { createRateLimiter } from "./rateLimit";
import { createSharedCache } from "./server/sharedCache";
import { logSlowRequests, startBusyMonitor } from "./server/monitoring";
import { outcomesFor, parseJobTypeParam } from "./pendingSubmissionOutcomes";
import { callbackCommentProblem } from "./src/lib/callbackComment";
import { getDataResetPreview, buildDataBackup, deleteAllRecords, undoLastUpload, verifyBackupAccess } from "./dataReset";
import { claimOutcomeReceipt, releaseOutcomeReceipt } from "./outcomeReceipts";
import { isSolverSmsEnabled } from "./solverSmsSwitch";
import { getPendingMaxAttemptsTimeline, filterMaxAttemptsGroups, filterMaxAttemptsGroupsByDate, buildPendingMaxAttemptsWorkbook } from "./pendingMaxAttemptsReport";
import { parseDateRangeParams } from "./shared/pendingPerformance";
import { createAgent } from "./agentManagement";

// SSE Clients for real-time agent name push
const agentClients = new Map<number, any>();

async function startServer() {
  const app = express();
  app.set("trust proxy", 1);
  // Browser access is same-origin by default. Native Android requests are not
  // affected by CORS, which is a browser policy.
  const allowedOrigins = new Set((process.env.CORS_ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean));
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && allowedOrigins.has(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
      if (req.method === 'OPTIONS') return res.sendStatus(204);
    }
    next();
  });
  // Pending-submission workbooks are converted to JSON in the browser before
  // upload. A few hundred rows legitimately exceed Express's 100 KB default,
  // so allow a bounded payload large enough for the operational exports.
  app.use(express.json({ limit: process.env.JSON_BODY_LIMIT || "2mb" }));

  const PORT = Number(process.env.PORT || 3000);

  // PostgreSQL only. Schema changes are applied by `npm run db:migrate`.
  const db = await initDatabase();
  console.log(`[DB] Engine active: ${db.type.toUpperCase()} - ${db.statusMessage}`);

  // Ensure default system settings exist
  await getSystemSettings(db);

  if (!process.env.SESSION_SECRET || process.env.SESSION_SECRET.trim().length < 32) {
    console.warn("[AUTH] SESSION_SECRET is not set (or shorter than 32 characters). Every restart or deploy will sign everybody out, and outcomes will not save until they sign in again. Set it on the host.");
  }

  // Who is behind each API request, and which sections they may open, is read from the database every time, so a
  // demoted, deactivated, archived or re-tagged account is affected at once. Must come before every guarded route.
  app.use('/api', attachAuth((userId) => loadAuthContext(db, userId)));

  // Slow-request and busy-server warnings in the host's logs.
  app.use('/api', logSlowRequests);
  startBusyMonitor();

  // The 15-second refreshes (KPI panels and the pending list) are the same for everyone watching, so they are
  // calculated at most once per short window and shared. Any change made through the API clears them, so a saved
  // outcome appears on the next refresh. Call and SMS events from the phones are picked up within the window.
  const refreshCache = createSharedCache(Number(process.env.REFRESH_CACHE_MS || 10_000));
  app.use('/api', (req, res, next) => {
    const fromPhones = /^\/(log-event|log-agent)\b/.test(req.path);
    if (req.method !== 'GET' && !fromPhones) {
      refreshCache.clear();
      res.on('finish', () => refreshCache.clear());
    }
    next();
  });

  // An agent login always logs work under its own agent name, so nobody can record an outcome as a colleague.
  // Administrators may still name the person they are logging for.
  const loggedByFor = (req: express.Request, requested: unknown): unknown => {
    const account = authContext(req);
    if (account && account.role === 'agent') return account.agentName || account.displayName;
    return requested;
  };

  // Channel partner allocations are managed only in Team Settings. They are no longer re-seeded from a fixed list
  // at startup, which overwrote and deleted the team's choices on every deploy or restart.
  await backfillAdditionalImportPhones(db);

  // Seed the initial admin user (from ADMIN_USERNAME/ADMIN_PASSWORD) if none exists
  await seedDefaultAdmin(db);

  const emailRuntime = configuredEmailRuntime();
  if (emailRuntime) {
    const migration = await db.queryOne('SELECT version FROM schema_migrations WHERE version = 18');
    if (!migration) throw new Error('Email SLA requires database migration 018 before it can be enabled');
    startEmailPolling(emailRuntime);
  }
  app.use('/api/email', createEmailRouter(emailRuntime));
  app.get('/api/email-auth/start', (req, res) => {
    if (!emailRuntime) return res.status(503).send('Email SLA is not enabled');
    beginMicrosoftEmailLogin(req, res);
  });
  app.get('/api/email-auth/callback', (req, res) => {
    if (!emailRuntime) return res.redirect('/?emailAuthError=disabled');
    void completeMicrosoftEmailLogin(req, res);
  });

  // --- API Routes ---

  // Database Status & Diagnostics Endpoint
  app.get("/api/db-status", (req, res) => {
    res.json({
      type: db.type,
      isMysqlConnected: false,
      isConnected: db.isConnected,
      statusMessage: db.statusMessage,
      database: "PostgreSQL",
    });
  });

  app.post('/api/daily-summary/send-test', requireAdmin, async (req, res) => {
    try {
      const recipients = Array.isArray(req.body?.recipients)
        ? req.body.recipients.map((value: unknown) => String(value).trim()).filter(Boolean)
        : undefined;
      res.json(await generateAndSendDailySummary(db, { recipientsOverride: recipients }));
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  const loginAttempts = new Map<string, { count: number; resetAt: number }>();

  // Admin Login — validates against the users table, then sets the admin session
  // cookie (unchanged session mechanism, so Email SLA / cs_member auth is untouched).
  app.post("/api/login", async (req, res) => {
    const key = req.ip || 'unknown';
    const now = Date.now();
    const current = loginAttempts.get(key);
    const attempt = current && current.resetAt > now ? current : { count: 0, resetAt: now + 15 * 60_000 };
    if (attempt.count >= 30) return res.status(429).json({ error: 'Too many login attempts' });

    try {
      const { username, password } = req.body || {};
      const submittedUser = (username || "").trim();
      const submittedPass = (password || "").trim();
      if (!submittedUser || !submittedPass) {
        return res.status(400).json({ error: "Username and password are required" });
      }

      const user = await db.queryOne<{ id: number; username: string; password_hash: string; display_name: string; active: any; role: string }>(
        `SELECT id, username, password_hash, display_name, active, role FROM users WHERE LOWER(username) = LOWER(?)`,
        [submittedUser]
      );
      const isActive = user && (user.active === true || user.active === 1);
      // An account whose agent record is archived, or that has no section to open, cannot sign in.
      const context = isActive ? await loadAuthContext(db, Number(user!.id)) : null;
      const isValid = context ? await verifyPassword(submittedPass, user!.password_hash) : false;

      if (!isValid) {
        attempt.count++;
        loginAttempts.set(key, attempt);
        return res.status(401).json({ error: "Invalid credentials or inactive account" });
      }

      loginAttempts.delete(key);
      setUserSession(req, res, Number(user!.id));
      res.json({ success: true, role: context!.role, sections: context!.sections, display_name: user!.display_name, agent_name: context!.agentName });
    } catch (err) {
      console.error("[AUTH] Login error:", err);
      res.status(500).json({ error: "Authentication failed" });
    }
  });

  app.get('/api/session', async (req, res) => {
    const account = authContext(req);
    if (account) {
      return res.json({
        authenticated: true,
        role: account.role,
        sections: account.sections,
        display_name: account.displayName,
        agent_name: account.agentName,
        emailLoginAvailable: Boolean(emailRuntime) && microsoftEmailLoginAvailable(),
      });
    }
    const email = emailMember(req);
    if (emailRuntime && email && emailRuntime.mailboxes.includes(email)) {
      try {
        const member = await getPostgresPool().query('SELECT 1 FROM email_team_members WHERE email=$1 AND is_monitored=true', [email]);
        if (member.rowCount) return res.json({ authenticated: true, role: 'cs_member', email, emailLoginAvailable: true });
      } catch (error) {
        console.error('[EMAIL] Could not verify CS member session:', (error as Error).message);
        return res.status(503).json({ error: 'Session verification unavailable' });
      }
    }
    res.json({ authenticated: false, role: null, emailLoginAvailable: Boolean(emailRuntime) && microsoftEmailLoginAvailable() });
  });
  app.post('/api/logout', (req, res) => { clearAdminSession(req, res); clearEmailMemberSession(req, res); res.json({ success: true }); });

  // GET /api/users - returns all accounts omitting password_hash, with the agent each one is linked to
  app.get("/api/users", requireAdmin, async (_req, res) => {
    try {
      res.json(await listUserAccounts(db));
    } catch (err) {
      sendError(res, err, "Failed to fetch users");
    }
  });

  // GET /api/users/agent-options - active agents a login can be linked to (and which already have a login)
  app.get("/api/users/agent-options", requireAdmin, async (_req, res) => {
    try {
      res.json(await listAgentOptions(db));
    } catch (err) {
      sendError(res, err, "Failed to fetch agents");
    }
  });

  // POST /api/users - creates an account (role admin or agent, optionally linked to an agent)
  app.post("/api/users", requireAdmin, async (req, res) => {
    try {
      res.status(201).json(await createUserAccount(db, req.body || {}));
    } catch (err) {
      sendError(res, err, "Failed to create user");
    }
  });

  // PATCH /api/users/:id - updates display name, active flag, role and/or the linked agent
  app.patch("/api/users/:id", requireAdmin, async (req, res) => {
    try {
      res.json(await updateUserAccount(db, parseInt(req.params.id, 10), req.body || {}));
    } catch (err) {
      sendError(res, err, "Failed to update user");
    }
  });

  // POST /api/users/:id/reset-password - sets a new password
  app.post("/api/users/:id/reset-password", requireAdmin, async (req, res) => {
    try {
      const id = parseInt(req.params.id, 10);
      const { new_password } = req.body || {};
      const cleanPass = (new_password || "").trim();

      if (!cleanPass) {
        return res.status(400).json({ error: "New password is required" });
      }

      const user = await db.queryOne<{ id: number }>(`SELECT id FROM users WHERE id = ?`, [id]);
      if (!user) return res.status(404).json({ error: "User not found" });

      const passwordHash = await hashPassword(cleanPass);
      await db.execute(
        `UPDATE users SET password_hash = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
        [passwordHash, id]
      );

      res.json({ success: true, message: "Password updated successfully" });
    } catch (err) {
      console.error("[API] Error resetting password:", err);
      res.status(500).json({ error: "Failed to reset password" });
    }
  });

  // Log Installation / Heartbeat
  app.post("/api/log-agent", async (req, res) => {
    const { name, agentName, agent_name, phone_number } = req.body;
    const finalName = (name || agentName || agent_name || "").trim();

    if (!finalName) return res.status(400).json({ error: "Name is required" });
    const reportedCode = parseReportedVersionCode(req.body.app_version_code);
    const reportedName = parseReportedVersionName(req.body.app_version_name);

    try {
      await db.execute(
          `INSERT INTO agents (name, phone_number, last_active_at)
           VALUES (?, ?, CURRENT_TIMESTAMP)
           ON CONFLICT(name) DO UPDATE SET
             phone_number = COALESCE(excluded.phone_number, agents.phone_number),
             last_active_at = CURRENT_TIMESTAMP`,
          [finalName, phone_number || null]
        );
      if (reportedCode !== null && finalName.toLowerCase() !== "unknown agent") {
        await db.execute(
          `UPDATE agents SET app_version_code = ?, app_version_name = ?, app_version_seen_at = CURRENT_TIMESTAMP WHERE name = ?`,
          [reportedCode, reportedName, finalName]
        );
      }

      const agent = await db.queryOne("SELECT * FROM agents WHERE name = ?", [finalName]);
      res.json({ success: true, agent_id: agent?.id });
    } catch (err) {
      console.error("[API] Error in log-agent:", err);
      res.status(500).json({ error: "Database error" });
    }
  });

  // Log Call/SMS Event
  app.post("/api/log-event", async (req, res) => {
    const {
      agent_name,
      agentName,
      agent_id,
      agentId,
      type,
      target_phone,
      targetPhone,
      phoneNumber,
      phone_number,
      status,
      duration,
      reg_no,
      regNo,
    } = req.body;

    let name = (agent_name || agentName || "Unknown Agent").trim();
    if (!name || name.toLowerCase() === "agent") name = "Unknown Agent";

    const eventType = normalizeCommunicationType(type);
    const eventStatus = normalizeCommunicationStatus(status);
    if (!eventType) {
      return res.status(400).json({ error: "Event type must be a call or SMS" });
    }

    const rawTargetPhone = String(target_phone || targetPhone || phoneNumber || phone_number || "Unknown").trim();
    const finalTargetPhone = rawTargetPhone.replace(/[^\d+]/g, "");
    const finalRegNo = (reg_no || regNo || "").trim();
    const finalDuration = typeof duration === "number" ? Math.max(0, Math.floor(duration)) : 0;
    // Builds from 1.2 report their own version, and the time of the call when an event is retried after being offline.
    const reportedCode = parseReportedVersionCode(req.body.app_version_code);
    const reportedName = parseReportedVersionName(req.body.app_version_name);
    const occurredAt = parseOccurredAt(req.body.occurred_at);

    console.log(`[API] Event received: ${eventType} from "${name}" to ${finalTargetPhone} (${eventStatus}, dur=${finalDuration}s)`);

    try {
      // Check if target phone is an internal contact
      const isInternal = await db.queryOne("SELECT 1 FROM internal_contacts WHERE phone_number = ?", [
        finalTargetPhone,
      ]);
      if (isInternal) {
        console.log(`[API] Skipping event for internal contact: ${finalTargetPhone}`);
        return res.json({ success: true, skipped: true });
      }

      // 1. Ensure "Unknown Agent" exists
      try {
        await db.execute("INSERT INTO agents (name) VALUES ('Unknown Agent') ON CONFLICT (name) DO NOTHING");
      } catch (e) {
        // Ignore if exists
      }

      // 2. Prefer the stable ID supplied by configured Android devices. Name lookup
      // remains supported for older app versions during the transition.
      const requestedAgentId = Number(agent_id || agentId || 0);
      let agent = Number.isInteger(requestedAgentId) && requestedAgentId > 0
        ? await db.queryOne("SELECT id, archived_at FROM agents WHERE id = ?", [requestedAgentId])
        : null;

      if (!agent) {
        agent = await db.queryOne("SELECT id, archived_at FROM agents WHERE name = ?", [name]);
      }

      // Archived agents retain their history but must not create future activity.
      if (agent?.archived_at) {
        console.log(`[API] Skipping event for archived agent: ${name} (${agent.id})`);
        return res.json({ success: true, skipped: true, reason: "agent_archived" });
      }

      // Resolve historical spelling variations through the alias table.
      if (!agent && name !== "Unknown Agent") {
        const normalisedName = name.replace(/\s+/g, " ").toLowerCase();
        agent = await db.queryOne(
          `SELECT a.id, a.archived_at FROM agent_aliases al
           JOIN agents a ON a.id = al.agent_id
           WHERE al.alias_normalised = ?`,
          [normalisedName]
        );
      }

      // Older handset builds sometimes send only a first name (for example
      // "Mary" instead of the configured "Mary Muriuki"). Resolve that name
      // to an existing configured agent when the match is unique, and retain
      // it as an alias so later events use the same identity. This prevents
      // call/SMS history from being split across duplicate agent rows.
      if (!agent && name !== "Unknown Agent") {
        const normalisedName = name.replace(/\s+/g, " ").trim().toLowerCase();
        const configuredAgents = await db.queryAll<{ id: number; name: string; archived_at: unknown }>(
          `SELECT id, name, archived_at
           FROM agents
           WHERE archived_at IS NULL
             AND COALESCE(needs_review, FALSE) = FALSE
             AND name <> 'Unknown Agent'`
        );
        const matches = configuredAgents.filter((candidate) => {
          const candidateName = String(candidate.name || "").replace(/\s+/g, " ").trim().toLowerCase();
          return candidateName === normalisedName
            || candidateName.startsWith(`${normalisedName} `)
            || normalisedName.startsWith(`${candidateName} `);
        });
        if (matches.length === 1) {
          agent = matches[0];
          await db.execute(
            `INSERT INTO agent_aliases (alias_normalised, agent_id) VALUES (?, ?)
             ON CONFLICT (alias_normalised) DO UPDATE SET agent_id = EXCLUDED.agent_id`,
            [normalisedName, agent.id]
          );
          console.log(`[API] Resolved handset identity "${name}" to configured agent ${agent.id}`);
        }
      }

      // 3. Auto-create unknown device names, but flag them for administrator
      // review so spelling changes cannot silently split one person's history.
      if (!agent && name !== "Unknown Agent") {
        console.log(`[API] Agent "${name}" not found. Auto-creating for review...`);
        try {
          const result = await db.execute("INSERT INTO agents (name, needs_review) VALUES (?, TRUE)", [name]);
          agent = { id: result.lastInsertId };
        } catch (insertErr) {
          agent = await db.queryOne("SELECT id FROM agents WHERE name = ?", [name]);
        }
      }

      // 4. Fallback to Unknown Agent
      if (!agent) {
        agent = await db.queryOne("SELECT id FROM agents WHERE name = 'Unknown Agent'");
      }

      const resolvedAgentId = agent?.id || null;

      const result = await db.execute(
        `INSERT INTO events (agent_id, type, target_phone, status, duration, reg_no, timestamp)
         VALUES (?, ?, ?, ?, ?, ?, COALESCE(?::timestamptz, CURRENT_TIMESTAMP))`,
        [resolvedAgentId, eventType, finalTargetPhone, eventStatus, finalDuration, finalRegNo, occurredAt ? occurredAt.toISOString() : null]
      );

      // Update agent heartbeat, and the app build the phone is running when it says so.
      if (resolvedAgentId) {
        if (reportedCode !== null && name !== "Unknown Agent") {
          await db.execute(
            "UPDATE agents SET last_active_at = CURRENT_TIMESTAMP, app_version_code = ?, app_version_name = ?, app_version_seen_at = CURRENT_TIMESTAMP WHERE id = ?",
            [reportedCode, reportedName, resolvedAgentId]
          );
        } else {
          await db.execute("UPDATE agents SET last_active_at = CURRENT_TIMESTAMP WHERE id = ?", [resolvedAgentId]);
        }
      }

      res.json({ success: true, id: result.lastInsertId });
    } catch (err) {
      console.error("[API] Database error in log-event:", err);
      res.status(500).json({ error: "Database error" });
    }
  });

  app.get("/api/agents/needs-review", requireAdmin, async (_req, res) => {
    try {
      const agents = await db.queryAll(
        `SELECT a.id, a.name, a.tag, a.needs_review, a.last_active_at,
                COUNT(e.id)::int AS event_count
         FROM agents a LEFT JOIN events e ON e.agent_id = a.id
         WHERE a.needs_review = TRUE
         GROUP BY a.id ORDER BY a.id DESC`
      );
      res.json(agents);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // Keep pending-submission ownership aligned whenever the callback team changes.
  const syncPendingAssignments = async (reason: string) => {
    try {
      const result = await syncPendingSubmissionAssignments(db);
      if (result.assigned > 0 || result.rebalanced > 0) {
        console.log(`[PENDING] Assignment sync (${reason}): assigned ${result.assigned}, rebalanced ${result.rebalanced}.`);
      }
    } catch (error) {
      console.error(`[PENDING] Assignment sync (${reason}) failed:`, error);
    }
  };

  app.post("/api/agents/:id/keep-separate", requireAdmin, async (req, res) => {
    const id = Number(req.params.id);
    const tag = String(req.body?.tag || "Callback Team").trim() || "Callback Team";
    if (!id) return res.status(400).json({ error: "Valid agent ID is required" });
    await db.execute("UPDATE agents SET tag = ?, needs_review = FALSE WHERE id = ?", [tag, id]);
    await syncPendingAssignments("agent kept separate");
    res.json({ success: true, tag });
  });

  app.post("/api/agents/:id/merge-into/:targetId", requireAdmin, async (req, res) => {
    const sourceId = Number(req.params.id);
    const targetId = Number(req.params.targetId);
    if (!sourceId || !targetId || sourceId === targetId) {
      return res.status(400).json({ error: "Different valid source and target agents are required" });
    }
    const source = await db.queryOne<{ id: number; name: string }>("SELECT id, name FROM agents WHERE id = ?", [sourceId]);
    const target = await db.queryOne<{ id: number; name: string }>("SELECT id, name FROM agents WHERE id = ?", [targetId]);
    if (!source || !target) return res.status(404).json({ error: "Agent not found" });
    if (source.name === "Unknown Agent" || target.name === "Unknown Agent") {
      return res.status(400).json({ error: "Unknown Agent cannot be merged" });
    }
    const client = await getPostgresPool().connect();
    try {
      await client.query('BEGIN');
      await client.query("UPDATE events SET agent_id = $1 WHERE agent_id = $2", [targetId, sourceId]);
      await client.query("UPDATE callback_jobs SET assigned_agent_id = $1 WHERE assigned_agent_id = $2", [targetId, sourceId]);
      await client.query("UPDATE agent_aliases SET agent_id = $1 WHERE agent_id = $2", [targetId, sourceId]);
      await client.query(
        `INSERT INTO agent_aliases (alias_normalised, agent_id) VALUES ($1, $2)
         ON CONFLICT (alias_normalised) DO UPDATE SET agent_id = EXCLUDED.agent_id`,
        [source.name.trim().replace(/\s+/g, " ").toLowerCase(), targetId]
      );
      await client.query("DELETE FROM agents WHERE id = $1", [sourceId]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    agentClients.delete(sourceId);
    await syncPendingAssignments("agent merge");
    res.json({ success: true, source_id: sourceId, target_id: targetId });
  });

  // Update Agent Tag
  app.post("/api/update-agent-tag", requireAdmin, async (req, res) => {
    const { id, tag } = req.body;
    if (!id || tag === undefined) return res.status(400).json({ error: "ID and Tag are required" });

    try {
      await db.execute("UPDATE agents SET tag = ?, needs_review = FALSE WHERE id = ?", [tag, id]);
      await syncPendingAssignments("agent tag change");
      res.json({ success: true });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: "Database error" });
    }
  });

  // Update Agent Name (and push to device)
  app.post("/api/update-agent-name", requireAdmin, async (req, res) => {
    const { id, name } = req.body;
    const finalName = (name || "").trim();
    if (!id || !finalName) return res.status(400).json({ error: "ID and Name are required" });

    try {
      await db.execute("UPDATE agents SET name = ? WHERE id = ?", [finalName, id]);

      // Notify client via SSE if connected
      const client = agentClients.get(Number(id));
      if (client) {
        client.write(`data: ${JSON.stringify({ type: "name_update", name: finalName })}\n\n`);
      }

      res.json({ success: true });
    } catch (err) {
      console.error(err);
      if ((err as any)?.code === "23505") {
        return res.status(409).json({ error: "Another agent already uses that name" });
      }
      res.status(500).json({ error: "Database error" });
    }
  });

  // Archive/reactivate agents without deleting their events or SLA history.
  app.post("/api/agents/:id/archive", requireAdmin, async (req, res) => {
    const reason = String(req.body?.reason || "").trim();
    if (!reason) return res.status(400).json({ error: "Archive reason is required" });
    if (reason.length > 500) return res.status(400).json({ error: "Archive reason must be 500 characters or fewer" });
    try {
      const result = await db.execute(
        "UPDATE agents SET archived_at = CURRENT_TIMESTAMP, archive_reason = ? WHERE id = ? AND name != 'Unknown Agent' AND archived_at IS NULL",
        [reason, req.params.id]
      );
      if (!result.affectedRows) return res.status(404).json({ error: "Active agent not found" });
      await syncPendingAssignments("agent archived");
      res.json({ success: true });
    } catch (err) {
      console.error("[API] Unable to archive agent:", err);
      res.status(500).json({ error: "Database error" });
    }
  });

  app.post("/api/agents/:id/reactivate", requireAdmin, async (req, res) => {
    try {
      const result = await db.execute(
        "UPDATE agents SET archived_at = NULL, last_active_at = CURRENT_TIMESTAMP WHERE id = ? AND name != 'Unknown Agent' AND archived_at IS NOT NULL",
        [req.params.id]
      );
      if (!result.affectedRows) return res.status(404).json({ error: "Archived agent not found" });
      await syncPendingAssignments("agent reactivated");
      res.json({ success: true });
    } catch (err) {
      console.error("[API] Unable to reactivate agent:", err);
      res.status(500).json({ error: "Database error" });
    }
  });

  // Creates an agent and, when `login` is supplied, a linked login for them in the same step.
  app.post("/api/agents", requireAdmin, async (req, res) => {
    try {
      const login = req.body?.login;
      if (login !== undefined && login !== null) {
        const username = String(login.username ?? "").trim();
        if (!username || !String(login.password ?? "").trim()) throw new HttpError(400, "A username and a temporary password are required to create the login.");
        const clash = await db.queryOne<{ id: number }>("SELECT id FROM users WHERE LOWER(username) = LOWER(?)", [username]);
        if (clash) throw new HttpError(409, `Username "${username}" already exists`);
      }
      const agent = await createAgent(db, req.body || {});
      let account = null;
      if (login !== undefined && login !== null) {
        try {
          account = await createUserAccount(db, {
            username: login.username,
            password: login.password,
            display_name: login.display_name || agent.name,
            role: "agent",
            agent_id: agent.id,
          });
        } catch (loginError) {
          // Do not leave an agent behind that the administrator believes was not created.
          await db.execute("DELETE FROM agents WHERE id = ?", [agent.id]).catch(() => undefined);
          throw loginError;
        }
      }
      await syncPendingAssignments("agent created");
      res.status(201).json({ success: true, agent, account });
    } catch (err) {
      sendError(res, err, "Unable to create agent");
    }
  });

  app.delete("/api/agents/:id", requireAdmin, async (req, res) => {
    try {
      // FKs on events / callback_jobs / channel_partner_allocations are ON DELETE SET NULL,
      // so removing the agent detaches history rather than cascading deletes.
      const result = await db.execute(
        "DELETE FROM agents WHERE id = ? AND name != 'Unknown Agent'",
        [req.params.id]
      );
      if (!result.affectedRows) return res.status(404).json({ error: "Agent not found" });
      await syncPendingAssignments("agent deleted");
      res.json({ success: true });
    } catch (err) {
      console.error("[API] Unable to delete agent:", err);
      res.status(500).json({ error: "Database error" });
    }
  });

  app.get("/api/archived-agents", requireAdmin, async (_req, res) => {
    try {
      const agents = await db.queryAll(
        `SELECT a.id, a.name, a.phone_number, a.tag, a.archived_at, a.archive_reason, COUNT(e.id)::int AS event_count
         FROM agents a
         LEFT JOIN events e ON e.agent_id = a.id
         WHERE a.archived_at IS NOT NULL
         GROUP BY a.id, a.name, a.phone_number, a.tag, a.archived_at, a.archive_reason
         ORDER BY a.archived_at DESC`
      );
      res.json(agents);
    } catch (err) {
      console.error("[API] Unable to list archived agents:", err);
      res.status(500).json({ error: "Database error" });
    }
  });

  // SSE Endpoint for Agent Updates
  app.get("/api/agent-updates/:id", (req, res) => {
    const id = Number(req.params.id);

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders();

    agentClients.set(id, res);
    console.log(`[SSE] Agent ${id} connected`);

    res.write(`data: ${JSON.stringify({ type: "connected" })}\n\n`);

    req.on("close", () => {
      agentClients.delete(id);
      console.log(`[SSE] Agent ${id} disconnected`);
    });
  });

  // Device configuration: the app uses this instead of local hardcoded names/templates.
  app.get("/api/app-config/:id", async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: "A valid agent ID is required" });
    }

    try {
      const agent = await db.queryOne("SELECT id, name FROM agents WHERE id = ?", [id]);
      if (!agent) return res.status(404).json({ error: "Agent not found" });

      const settings = await getSystemSettings(db);
      res.json({
        agent_id: agent.id,
        agent_name: agent.name,
        sms_template: settings.sms_template,
        sms_followup_enabled: settings.sms_followup_enabled,
      });
    } catch (err) {
      console.error("[API] Error fetching app configuration:", err);
      res.status(500).json({ error: "Failed to fetch app configuration" });
    }
  });

  // Master System Settings API
  app.get("/api/settings", requireAdmin, async (req, res) => {
    try {
      const settings = await getSystemSettings(db);
      const changeLogs = await getSettingsChangeLogs(db);
      res.json({ settings, change_logs: changeLogs });
    } catch (err) {
      console.error("[API] Error fetching settings:", err);
      res.status(500).json({ error: "Failed to fetch settings" });
    }
  });

  app.post("/api/settings", requireAdmin, async (req, res) => {
    const { settings, changed_by } = req.body || {};
    if (!settings || typeof settings !== "object") {
      return res.status(400).json({ error: "Settings object is required" });
    }
    if (settings.sms_followup_enabled && !String(settings.sms_template || "").trim()) {
      return res.status(400).json({ error: "SMS template is required when SMS follow-up is enabled" });
    }
    if (settings.sms_template !== undefined && String(settings.sms_template).length > 1000) {
      return res.status(400).json({ error: "SMS template must be 1000 characters or fewer" });
    }

    try {
      const result = await updateSystemSettings(db, settings, changed_by || "Admin");
      const changeLogs = await getSettingsChangeLogs(db);
      res.json({ success: true, settings: result.settings, change_logs: changeLogs });
    } catch (err) {
      console.error("[API] Error updating settings:", err);
      res.status(500).json({ error: "Failed to update settings" });
    }
  });

// Helper function to reliably aggregate activity stats from events
function computeActivitySummary(events: any[], totalAgents: number = 0) {
  let total_sms = 0;
  let total_calls_made = 0;
  let total_calls_incoming = 0;
  let total_calls_incoming_connected = 0;
  let total_calls_missed = 0;

  const outgoingByPhone = new Map<string, number[]>(); // timestamps of OUTGOING events, unmatched so far
  const connectedByPhone = new Map<string, number[]>(); // timestamps of CONNECTED events, unmatched so far

  for (const e of events) {
    const type = (e.type || "").toUpperCase();
    const status = (e.status || "").toUpperCase();
    const phone = e.target_phone;
    const ts = new Date(e.timestamp).getTime();

    if (type === "SMS") {
      total_sms += 1;
      continue;
    }
    if (type !== "CALL") continue;

    if (status === "MISSED") {
      total_calls_missed += 1;
      total_calls_incoming += 1;
    } else if (status === "INCOMING") {
      total_calls_incoming += 1;
      total_calls_incoming_connected += 1; // INCOMING already means answered, no correlation needed
    } else if (status === "OUTGOING") {
      total_calls_made += 1; // one dial attempt, counted exactly once, regardless of outcome
      const list = outgoingByPhone.get(phone) || [];
      list.push(ts);
      outgoingByPhone.set(phone, list);
    } else if (status === "CONNECTED") {
      const list = connectedByPhone.get(phone) || [];
      list.push(ts);
      connectedByPhone.set(phone, list);
    } else if (["NOT_PICKED", "FAILED", "BUSY", "NO_ANSWER"].includes(status)) {
      total_calls_made += 1;
    }
  }

  // Match each outgoing attempt to its own CONNECTED companion, fired back-to-back
  // on the device, not thirty minutes later, so a short window is what's correct here.
  const SHORT_WINDOW_MS = 5 * 60 * 1000;
  let total_calls_outgoing_connected = 0;

  for (const [phone, outTimestamps] of outgoingByPhone) {
    const connTimestamps = [...(connectedByPhone.get(phone) || [])];
    for (const outTs of outTimestamps) {
      const matchIdx = connTimestamps.findIndex(
        (cTs) => cTs >= outTs && cTs - outTs <= SHORT_WINDOW_MS
      );
      if (matchIdx !== -1) {
        total_calls_outgoing_connected += 1;
        connTimestamps.splice(matchIdx, 1);
      }
    }
  }

  const total_calls_not_picked = total_calls_made - total_calls_outgoing_connected;
  const total_calls_connected = total_calls_incoming_connected + total_calls_outgoing_connected;

  return {
    total_agents: totalAgents,
    total_sms,
    total_calls_made,
    total_calls_incoming,
    total_calls_connected,
    total_calls_outgoing_connected,
    total_calls_incoming_connected,
    total_calls_not_picked,
    total_calls_missed,
  };
}

  // Global Activity Summary Stats & Legacy Endpoint
  app.get("/api/stats", requireSection('call_activity'), async (req, res) => {
    const { startDate, endDate, agentId, tag } = req.query;
    const now = new Date();
    const nairobiOffset = 3 * 60 * 60 * 1000;
    const nairobiDate = new Date(now.getTime() + nairobiOffset).toISOString().split("T")[0];

    const start = (startDate as string) || nairobiDate;
    const end = (endDate as string) || start;
    const filterAgentId = agentId ? Number(agentId) : null;
    const filterTag = tag as string;

    try {
      let eventsQuery = `
        SELECT e.id, e.agent_id, e.type, e.target_phone, e.status, COALESCE(e.duration, 0) as duration, e.reg_no,
               e.timestamp, datetime(e.timestamp, '+3 hours') as local_timestamp,
               COALESCE(a.name, 'Unknown Agent') as agent_name
        FROM events e
        LEFT JOIN agents a ON e.agent_id = a.id
        WHERE date(e.timestamp, '+3 hours') BETWEEN ? AND ?
        AND NOT EXISTS (SELECT 1 FROM internal_contacts ic WHERE ic.phone_number = e.target_phone)
      `;
      const eventsParams: any[] = [start, end];

      if (filterAgentId) {
        eventsQuery += " AND e.agent_id = ?";
        eventsParams.push(filterAgentId);
      }
      if (filterTag) {
        eventsQuery += " AND a.tag = ?";
        eventsParams.push(filterTag);
      }
      eventsQuery += " ORDER BY e.timestamp ASC";

      const events = await db.queryAll(eventsQuery, eventsParams);
      const allAgentsList = await db.queryAll(
        `SELECT id, name, tag, archived_at FROM agents
         WHERE name != 'Unknown Agent'
         AND (archived_at IS NULL OR EXISTS (
           SELECT 1 FROM events historical_event
           WHERE historical_event.agent_id = agents.id
           AND date(historical_event.timestamp, '+3 hours') BETWEEN ? AND ?
         ))
         ORDER BY name ASC`,
        [start, end]
      );
      const summary = computeActivitySummary(events, allAgentsList.length);

      res.json({
        summary,
        raw_summary: summary,
        allAgents: allAgentsList,
        db_type: db.type,
      });
    } catch (err) {
      console.error("[API] stats error:", err);
      res.status(500).json({ error: "Failed to fetch stats" });
    }
  });

  // Comprehensive Compliance Stats Endpoint
  app.get("/api/compliance-stats", requireSection('call_activity'), async (req, res) => {
    const { startDate, endDate, agentId, tag } = req.query;

    const now = new Date();
    const nairobiOffset = 3 * 60 * 60 * 1000;
    const nairobiDate = new Date(now.getTime() + nairobiOffset).toISOString().split("T")[0];

    const start = (startDate as string) || nairobiDate;
    const end = (endDate as string) || start;
    const filterAgentId = agentId ? Number(agentId) : null;
    const filterTag = tag as string;

    try {
      // 1. Fetch live system settings
      const settings = await getSystemSettings(db);

      // 2. Fetch all agents
      let agentsQuery = `SELECT id, name, phone_number, tag, installed_at, last_active_at, archived_at
        FROM agents
        WHERE name != 'Unknown Agent'
        AND (archived_at IS NULL OR EXISTS (
          SELECT 1 FROM events historical_event
          WHERE historical_event.agent_id = agents.id
          AND date(historical_event.timestamp, '+3 hours') BETWEEN ? AND ?
        ))`;
      const agentsParams: any[] = [start, end];
      if (filterAgentId) {
        agentsQuery += " AND id = ?";
        agentsParams.push(filterAgentId);
      }
      if (filterTag) {
        agentsQuery += " AND tag = ?";
        agentsParams.push(filterTag);
      }
      agentsQuery += " ORDER BY name ASC";
      const agents: RawAgent[] = await db.queryAll(agentsQuery, agentsParams);

      // 3. Fetch events in date range (excluding internal contacts)
      let eventsQuery = `
        SELECT e.id, e.agent_id, e.type, e.target_phone, e.status, COALESCE(e.duration, 0) as duration, e.reg_no,
               e.timestamp, datetime(e.timestamp, '+3 hours') as local_timestamp,
               COALESCE(a.name, 'Unknown Agent') as agent_name
        FROM events e
        LEFT JOIN agents a ON e.agent_id = a.id
        WHERE date(e.timestamp, '+3 hours') BETWEEN ? AND ?
        AND e.target_phone NOT IN (SELECT phone_number FROM internal_contacts)
      `;
      const eventsParams: any[] = [start, end];

      if (filterAgentId) {
        eventsQuery += " AND e.agent_id = ?";
        eventsParams.push(filterAgentId);
      }
      if (filterTag) {
        eventsQuery += " AND a.tag = ?";
        eventsParams.push(filterTag);
      }
      eventsQuery += " ORDER BY e.timestamp ASC";

      const events: RawEvent[] = await db.queryAll(eventsQuery, eventsParams);

      // 4. Run Compliance Engine
      const complianceResult = evaluateCompliance(events, agents, settings, new Date());

      // 5. Activity Summary
      const allAgentsList = await db.queryAll(
        `SELECT id, name, tag, archived_at FROM agents
         WHERE name != 'Unknown Agent'
         AND (archived_at IS NULL OR EXISTS (
           SELECT 1 FROM events historical_event
           WHERE historical_event.agent_id = agents.id
           AND date(historical_event.timestamp, '+3 hours') BETWEEN ? AND ?
         ))
         ORDER BY name ASC`,
        [start, end]
      );
      const summary = computeActivitySummary(events, allAgentsList.length);

      // 6. Recent events with compliance labels (last 100)
      const recentEvents = [...events].reverse().slice(0, 100).map((ev) => {
        const label = complianceResult.complianceLabels.get(ev.id);
        return {
          ...ev,
          compliance_effect: label?.effect || null,
          compliance_note: label?.note || null,
        };
      });

      // Populate raw activity stats in agent summaries
      Object.values(complianceResult.agentSummaries).forEach((agentSum) => {
        const agentEvents = events.filter((e) => e.agent_id === agentSum.agent_id);
        const aStats = computeActivitySummary(agentEvents, 1);
        agentSum.calls_made = aStats.total_calls_made;
        agentSum.calls_incoming = aStats.total_calls_incoming;
        agentSum.calls_connected = aStats.total_calls_connected;
        agentSum.calls_outgoing_connected = aStats.total_calls_outgoing_connected;
        agentSum.calls_incoming_connected = aStats.total_calls_incoming_connected;
        agentSum.calls_not_picked = aStats.total_calls_not_picked;
        agentSum.calls_missed = aStats.total_calls_missed;
        agentSum.sms_count = aStats.total_sms;
      });

      res.json({
        summary,
        raw_summary: summary,
        headline_stats: complianceResult.headlineStats,
        agents: Object.values(complianceResult.agentSummaries),
        agent_summaries: Object.values(complianceResult.agentSummaries),
        tag_groups: Object.values(complianceResult.tagSummaries),
        tag_summaries: complianceResult.tagSummaries,
        turnaround_report: complianceResult.turnaroundReport,
        open_obligations: complianceResult.actionableCallbackList,
        actionable_callback_list: complianceResult.actionableCallbackList,
        all_obligations: complianceResult.allObligations,
        all_events: events,
        recent_events: recentEvents,
        settings,
        startDate: start,
        endDate: end,
        allAgents: allAgentsList,
        db_type: db.type,
      });
    } catch (err) {
      console.error("[API] compliance-stats error:", err);
      res.status(500).json({ error: "Failed to compute compliance stats" });
    }
  });

  // Calls Not Returned: missed inbound calls with no successful return yet, per agent and per period. Deliberately
  // ignores the dashboard's date, agent and tag filters so an unreturned customer never drops out of view.
  const loadUnreturnedCalls = async (settings: Awaited<ReturnType<typeof getSystemSettings>>): Promise<UnreturnedCallsResult> => {
    const excludeInternal = "AND e.target_phone NOT IN (SELECT phone_number FROM internal_contacts)";
    const options = {
      minReturnSeconds: settings.unreturned_call_min_duration,
      staleAfterDays: settings.unreturned_stale_after_days,
      schedule: settings.working_hours_schedule,
      now: new Date(),
    };

    const missed = await db.queryAll<any>(
      `SELECT e.id, e.agent_id, e.target_phone, e.timestamp, COALESCE(a.name, 'Unknown Agent') AS agent_name
       FROM events e
       LEFT JOIN agents a ON e.agent_id = a.id
       WHERE e.type = 'CALL' AND e.status IN ('MISSED', 'INCOMING_NOT_PICKED')
       ${excludeInternal}
       ORDER BY e.timestamp ASC`
    );
    if (missed.length === 0) return computeUnreturnedCalls([], [], [], options);

    // Only calls after the earliest missed call can return it, so nothing older needs to be read. A call reaches the
    // customer when an outgoing call CONNECTED or an inbound call was answered (INCOMING).
    const since = new Date(missed[0].timestamp).toISOString();
    const reached = await db.queryAll<any>(
      `SELECT e.target_phone, e.timestamp, COALESCE(e.duration, 0) AS duration
       FROM events e
       WHERE e.type = 'CALL' AND e.status IN ('CONNECTED', 'INCOMING') AND e.timestamp >= ?
       ${excludeInternal}`,
      [since]
    );
    const attempts = await db.queryAll<any>(
      `SELECT e.target_phone, e.timestamp
       FROM events e
       WHERE e.type = 'CALL' AND e.status IN ('OUTGOING', 'NOT_PICKED', 'FAILED', 'BUSY', 'NO_ANSWER') AND e.timestamp >= ?
       ${excludeInternal}`,
      [since]
    );
    return computeUnreturnedCalls(missed, reached, attempts, options);
  };

  // Administrators see every agent. An agent login sees only the customers that belong to its own linked agent.
  const unreturnedScope = (req: express.Request): { all: boolean; agentId: number | null } => {
    const account = authContext(req);
    return account?.role === "admin" ? { all: true, agentId: null } : { all: false, agentId: account?.agentId ?? null };
  };

  app.get("/api/unreturned-calls", requireSection('call_activity'), async (req, res) => {
    try {
      const settings = await getSystemSettings(db);
      const scope = unreturnedScope(req);
      const full = await loadUnreturnedCalls(settings);
      const shown = forDisplay(full);

      const roster = await db.queryAll<any>(
        `SELECT id, name, archived_at, last_active_at, app_version_code, app_version_name, app_version_seen_at, needs_review
         FROM agents WHERE name <> 'Unknown Agent' ORDER BY name ASC`
      );
      const rosterById = new Map<number, any>(roster.map((row) => [Number(row.id), row]));
      const withApp = (agentId: number | null) => {
        const row = agentId === null ? null : rosterById.get(agentId);
        return {
          archived: Boolean(row?.archived_at),
          last_active_at: row?.last_active_at ? new Date(row.last_active_at).toISOString() : null,
          app: {
            status: appStatus(row?.app_version_code, settings.latest_app_version_code),
            version_code: row?.app_version_code ?? null,
            version_name: row?.app_version_name ?? null,
            seen_at: row?.app_version_seen_at ? new Date(row.app_version_seen_at).toISOString() : null,
          },
        };
      };

      // Every active agent appears, even with nothing waiting, so their app status is always visible.
      const listed = new Map<number, (typeof shown.result.agents)[number]>();
      for (const agent of shown.result.agents) if (agent.agent_id !== null) listed.set(agent.agent_id, agent);
      const agents = shown.result.agents.map((agent) => ({ ...agent, ...withApp(agent.agent_id) }));
      for (const row of roster) {
        const id = Number(row.id);
        if (listed.has(id) || row.archived_at || row.needs_review) continue;
        agents.push({
          agent_id: id,
          agent_name: row.name,
          counts: { today: 0, yesterday: 0, recent: 0, older: 0, stale: 0, total: 0 },
          items: [],
          ...withApp(id),
        });
      }

      const visible = scope.all ? agents : agents.filter((agent) => agent.agent_id !== null && agent.agent_id === scope.agentId);
      const totals = scope.all
        ? shown.result.totals
        : visible.reduce(
            (sum, agent) => {
              for (const key of PERIOD_ORDER) sum[key] += agent.counts[key];
              sum.total += agent.counts.total;
              return sum;
            },
            { today: 0, yesterday: 0, recent: 0, older: 0, stale: 0, total: 0 }
          );

      res.json({
        scope: scope.all ? "all" : "own",
        agents: visible,
        totals,
        periods: shown.result.periods,
        min_return_seconds: shown.result.min_return_seconds,
        latest_app_version_code: settings.latest_app_version_code,
        truncated: scope.all ? shown.truncated : 0,
        generated_at: shown.result.generated_at,
      });
    } catch (err) {
      console.error("[API] unreturned-calls error:", err);
      res.status(500).json({ error: "Failed to compute unreturned calls" });
    }
  });

  // The full list, stale customers included, as a spreadsheet.
  app.get("/api/unreturned-calls/export", requireSection('call_activity'), async (req, res) => {
    try {
      const settings = await getSystemSettings(db);
      const scope = unreturnedScope(req);
      const full = await loadUnreturnedCalls(settings);
      const periodNames: Record<string, string> = {
        yesterday: full.periods.yesterday_label,
        today: "Today",
        recent: "Last 7 days",
        older: `8 to ${full.periods.stale_after_days} days`,
        stale: `Stale (over ${full.periods.stale_after_days} days)`,
      };
      const nairobi = (iso: string) =>
        new Date(iso).toLocaleString("en-GB", { timeZone: "Africa/Nairobi", hour12: false });
      const rows = full.agents
        .filter((agent) => scope.all || (agent.agent_id !== null && agent.agent_id === scope.agentId))
        .flatMap((agent) =>
          agent.items.map((item) => ({
            Agent: item.agent_name,
            Period: periodNames[item.period],
            "Customer number": item.phone,
            "Missed calls": item.missed_attempts,
            "First missed (Nairobi)": nairobi(item.first_missed_at),
            "Latest missed (Nairobi)": nairobi(item.last_missed_at),
            "Waiting (days)": Math.round((item.waiting_minutes / 1440) * 10) / 10,
            "Our callback attempts": item.callback_attempts_since,
            "Connected but too short": item.too_short_returns,
          }))
        );
      const workbook = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(workbook, XLSX.utils.json_to_sheet(rows), "Calls Not Returned");
      const buffer = XLSX.write(workbook, { type: "buffer", bookType: "xlsx" });
      res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
      res.setHeader("Content-Disposition", `attachment; filename="calls-not-returned-${new Date().toISOString().slice(0, 10)}.xlsx"`);
      res.send(buffer);
    } catch (err) {
      console.error("[API] unreturned-calls export error:", err);
      res.status(500).json({ error: "Failed to export unreturned calls" });
    }
  });

  // Search Contacts (Flexibly matching phone numbers)
  app.get("/api/search-contacts", requireSection('call_activity'), async (req, res) => {
    const { query } = req.query;
    if (!query || typeof query !== "string") {
      return res.json([]);
    }

    const cleanQuery = query.replace(/[^\d+]/g, "").trim();
    if (!cleanQuery) return res.json([]);

    try {
      const results = await db.queryAll(
        `SELECT e.target_phone,
                COUNT(*) as event_count,
                MAX(e.timestamp) as last_event_at,
                datetime(MAX(e.timestamp), '+3 hours') as last_event_local,
                (SELECT a.name FROM events e2 LEFT JOIN agents a ON e2.agent_id = a.id WHERE e2.target_phone = e.target_phone ORDER BY e2.timestamp DESC LIMIT 1) as last_agent_name
         FROM events e
         WHERE (e.target_phone LIKE ? OR e.target_phone LIKE ?)
         AND e.target_phone NOT IN (SELECT phone_number FROM internal_contacts)
         GROUP BY e.target_phone
         ORDER BY last_event_at DESC
         LIMIT 20`,
        [`%${cleanQuery}%`, `%${cleanQuery.replace(/^\+/, "")}%`]
      );
      res.json(results);
    } catch (err) {
      console.error("[API] search-contacts error:", err);
      res.status(500).json({ error: "Failed to search contacts" });
    }
  });

  // Get Contact History & Thread Compliance Verdicts
  app.get("/api/contact-history", requireSection('call_activity'), async (req, res) => {
    const { phone } = req.query;
    if (!phone || typeof phone !== "string") {
      return res.status(400).json({ error: "Phone number is required" });
    }

    const cleanPhone = phone.replace(/[^\d+]/g, "").trim();
    const withoutPlus = cleanPhone.replace(/^\+/, "");
    const localFormat = withoutPlus.startsWith("254") ? "0" + withoutPlus.substring(3) : withoutPlus;

    try {
      const settings = await getSystemSettings(db);

      // Fetch all events matching variations of this phone number
      const historyEvents: RawEvent[] = await db.queryAll(
        `SELECT e.id, e.agent_id, e.type, e.target_phone, e.status, COALESCE(e.duration, 0) as duration, e.reg_no,
                e.timestamp, datetime(e.timestamp, '+3 hours') as local_timestamp,
                COALESCE(a.name, 'Unknown Agent') as agent_name,
                COALESCE(a.tag, 'Uncategorised') as agent_tag
         FROM events e
         LEFT JOIN agents a ON e.agent_id = a.id
         WHERE e.target_phone IN (?, ?, ?, ?)
         ORDER BY e.timestamp ASC`,
        [cleanPhone, withoutPlus, `+${withoutPlus}`, localFormat]
      );

      const allAgents: RawAgent[] = await db.queryAll("SELECT id, name, tag FROM agents");

      // Run compliance evaluation on this number's history
      const complianceResult = evaluateCompliance(historyEvents, allAgents, settings, new Date());

      // Chronological timeline (oldest to newest) with compliance tagging
      const timeline = historyEvents.map((ev) => {
        const label = complianceResult.complianceLabels.get(ev.id);
        return {
          ...ev,
          compliance_effect: label?.effect || null,
          compliance_note: label?.note || null,
        };
      });

      // Filter obligations generated by this contact thread
      const obligationsSummary = complianceResult.allObligations.filter((obl) => {
        const norm = obl.target_phone.replace(/[^\d]/g, "");
        const targetNorm = cleanPhone.replace(/[^\d]/g, "");
        return norm.includes(targetNorm) || targetNorm.includes(norm);
      });

      res.json({
        phone: cleanPhone,
        total_events: historyEvents.length,
        timeline,
        obligations_summary: obligationsSummary,
        settings,
      });
    } catch (err) {
      console.error("[API] contact-history error:", err);
      res.status(500).json({ error: (err as Error).message });
    }
  });





  // Events Detail
  app.get("/api/events-detail", requireAdmin, async (req, res) => {
    const { agent_id, type, status, startDate, endDate } = req.query;
    const start = (startDate as string) || new Date().toISOString().split("T")[0];
    const end = (endDate as string) || start;

    try {
      let query = `
        SELECT e.*, a.name as agent_name, datetime(e.timestamp, '+3 hours') as local_timestamp
        FROM events e
        LEFT JOIN agents a ON e.agent_id = a.id
        WHERE date(e.timestamp, '+3 hours') BETWEEN ? AND ?
      `;
      const params: any[] = [start, end];

      if (agent_id) {
        query += ` AND e.agent_id = ?`;
        params.push(agent_id);
      }
      if (type) {
        query += ` AND e.type = ?`;
        params.push(type);
      }
      if (status) {
        if (status === "FAILED_ALL") {
          query += ` AND e.status IN ('FAILED', 'BUSY', 'NO_ANSWER')`;
        } else if (status === "OUTGOING_CONNECTED") {
          query += ` AND e.status = 'CONNECTED' AND EXISTS (
            SELECT 1 FROM events e2 
            WHERE e2.agent_id = e.agent_id 
            AND e2.type = 'CALL' 
            AND e2.status IN ('OUTGOING', 'FAILED', 'BUSY', 'NO_ANSWER')
            AND e2.target_phone = e.target_phone 
            AND ABS(strftime('%s', e2.timestamp) - strftime('%s', e.timestamp)) < 120
          )`;
        } else if (status === "INCOMING_CONNECTED") {
          query += ` AND e.status = 'CONNECTED' AND EXISTS (
            SELECT 1 FROM events e2 
            WHERE e2.agent_id = e.agent_id 
            AND e2.type = 'CALL' 
            AND e2.status = 'INCOMING' 
            AND e2.target_phone = e.target_phone 
            AND ABS(strftime('%s', e2.timestamp) - strftime('%s', e.timestamp)) < 120
          )`;
        } else if (status === "NOT_PICKED") {
          query += ` AND e.status = 'OUTGOING' AND NOT EXISTS (
            SELECT 1 FROM events e2 
            WHERE e2.agent_id = e.agent_id 
            AND e2.type = 'CALL' 
            AND e2.status = 'CONNECTED' 
            AND e2.target_phone = e.target_phone
            AND ABS(strftime('%s', e2.timestamp) - strftime('%s', e.timestamp)) < 60
          )`;
        } else if (status === "MISSED") {
          query += ` AND e.status = 'MISSED' AND NOT EXISTS (
            SELECT 1 FROM events e2 
            WHERE e2.agent_id = e.agent_id 
            AND e2.type = 'CALL' 
            AND e2.status = 'OUTGOING' 
            AND e2.target_phone = e.target_phone
            AND e2.timestamp > e.timestamp
          )`;
        } else {
          query += ` AND e.status = ?`;
          params.push(status);
        }
      }

      query += ` ORDER BY e.timestamp DESC`;
      const events = await db.queryAll(query, params);
      res.json(events);
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: "Database error" });
    }
  });

  // Internal Contacts API
  app.get("/api/internal-contacts", requireAdmin, async (req, res) => {
    try {
      const contacts = await db.queryAll("SELECT * FROM internal_contacts ORDER BY created_at DESC");
      res.json(contacts);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post("/api/internal-contacts", requireAdmin, async (req, res) => {
    const { phone_number, label } = req.body;
    if (!phone_number) return res.status(400).json({ error: "Phone number is required" });
    const normalizedPhone = phone_number.replace(/[^\d+]/g, "");
    try {
      await db.execute("INSERT INTO internal_contacts (phone_number, label) VALUES (?, ?)", [
        normalizedPhone,
        label || "",
      ]);
      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.delete("/api/internal-contacts/:id", requireAdmin, async (req, res) => {
    try {
      await db.execute("DELETE FROM internal_contacts WHERE id = ?", [req.params.id]);
      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // Export Full Data
  app.get("/api/export-full-data", requireAdmin, async (req, res) => {
    const { startDate, endDate, agentId, tag } = req.query;
    const start = startDate as string;
    const end = endDate as string;
    const filterAgentId = agentId ? Number(agentId) : null;
    const filterTag = tag as string;

    try {
      let query = `
        SELECT e.*, COALESCE(a.name, 'Unknown Agent') as agent_name, datetime(e.timestamp, '+3 hours') as local_timestamp
        FROM events e
        LEFT JOIN agents a ON e.agent_id = a.id
        WHERE date(e.timestamp, '+3 hours') BETWEEN ? AND ?
        AND e.target_phone NOT IN (SELECT phone_number FROM internal_contacts)
      `;
      const params: any[] = [start, end];

      if (filterAgentId) {
        query += ` AND e.agent_id = ?`;
        params.push(filterAgentId);
      }
      if (filterTag) {
        query += ` AND a.tag = ?`;
        params.push(filterTag);
      }

      query += ` ORDER BY e.timestamp DESC`;

      const events = await db.queryAll(query, params);
      res.json(events);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // ==========================================
  // CALLBACKS EXTENSION ENDPOINTS
  // ==========================================

  // GET /api/channel-partner-allocations
  app.get("/api/channel-partner-allocations", requireSection('callbacks'), async (req, res) => {
    try {
      const data = await getChannelPartnerAllocations(db);
      const unallocatedList = (data.unallocated_partners || []).map((p) => ({
        channel_partner: p,
        assigned_agent_id: null,
        assigned_agent_name: null,
        updated_at: null,
      }));
      const all = [...(data.allocations || []), ...unallocatedList].sort((a, b) =>
        a.channel_partner.localeCompare(b.channel_partner)
      );
      res.json(all);
    } catch (err) {
      console.error("[API] Error fetching channel partner allocations:", err);
      res.status(500).json({ error: "Failed to fetch channel partner allocations" });
    }
  });

  // POST /api/channel-partner-allocations
  app.post("/api/channel-partner-allocations", requireAdmin, async (req, res) => {
    try {
      const { channel_partner, assigned_agent_id } = req.body || {};
      if (!channel_partner || !String(channel_partner).trim()) {
        return res.status(400).json({ error: "channel_partner is required" });
      }
      const agentId = assigned_agent_id === null || assigned_agent_id === undefined || assigned_agent_id === "" 
        ? null 
        : Number(assigned_agent_id);
      await setChannelPartnerAllocation(db, String(channel_partner).trim(), agentId);
      res.json({ success: true, channel_partner, assigned_agent_id: agentId });
    } catch (err) {
      console.error("[API] Error setting channel partner allocation:", err);
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // GET /api/callback-settings
  app.get("/api/callback-settings", requireSection('callbacks'), async (req, res) => {
    try {
      const settings = await getCallbackSettings(db);
      res.json(settings);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // POST /api/callback-settings
  app.post("/api/callback-settings", requireAdmin, async (req, res) => {
    try {
      const updated = await updateCallbackSettings(db, req.body);
      res.json(updated);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.get("/api/callback-handover", requireAdmin, async (_req,res) => {
    try { res.json(await handoverReport(db)); }
    catch (err) { console.error(err); res.status(500).json({error:"Unable to load handover records."}); }
  });
  app.post("/api/callback-handover", requireAdmin, async (req,res) => {
    try { res.json(await changeHandover(db,req.body,authContext(req)?.username || "Admin")); }
    catch (err) { res.status(409).json({error:(err as Error).message}); }
  });

  // POST /api/callback-jobs/import
  app.post("/api/callback-jobs/import", requireAdmin, async (req, res) => {
    try {
      const { file_name, imported_by, rows, confirmed } = req.body;
      if (!Array.isArray(rows)) {
        return res.status(400).json({ error: "Invalid rows payload. Expected an array of rows." });
      }
      const summary = await importCallbackJobs(db, {
        file_name: file_name || "import.xlsx",
        imported_by: imported_by || "Admin",
        rows,
        confirmed: confirmed === true, requirePreview: true, previewKey: req.body.previewKey,
      });
      res.json(summary);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // GET /api/callback-jobs
  app.get("/api/callback-jobs", requireSection('callbacks'), async (req, res) => {
    try {
      const { status, channel_partner, assigned_agent_id, search } = req.query;
      const jobs = await getCallbackJobs(db, {
        status: status as string,
        channel_partner: channel_partner as string,
        assigned_agent_id: assigned_agent_id as string,
        search: search as string,
      });
      res.json(jobs);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.patch("/api/callback-jobs/:id/assign", requireAdmin, async (req, res) => {
    try {
      const id = Number(req.params.id);
      const targetAgentId = req.body?.agent_id == null ? null : Number(req.body.agent_id);
      res.json(await assignCallbackJob(db, id, targetAgentId, req.body?.apply_to_client !== false));
    } catch (err: any) {
      res.status(400).json({ error: err.message || "Failed to assign callback job" });
    }
  });

  app.post("/api/callback-jobs/assign-bulk", requireAdmin, async (req, res) => {
    try {
      if (!Array.isArray(req.body?.ids)) return res.status(400).json({ error: "ids must be an array" });
      const targetAgentId = req.body?.agent_id == null ? null : Number(req.body.agent_id);
      res.json(await assignCallbackJobsBulk(db, req.body.ids.map(Number), targetAgentId));
    } catch (err: any) {
      res.status(400).json({ error: err.message || "Failed to assign callback jobs" });
    }
  });

  app.post("/api/callback-jobs/:id/add-phone", requireAdmin, async (req, res) => {
    try {
      if (!req.body?.phone) return res.status(400).json({ error: "Phone number is required" });
      res.json(await addPhoneToCallbackJob(db, Number(req.params.id), req.body.phone));
    } catch (err: any) {
      res.status(err.message?.includes("not found") ? 404 : 400).json({ error: err.message || "Failed to add phone" });
    }
  });

  app.get("/api/callback-jobs/unmatched-activity", requireAdmin, async (req, res) => {
    try {
      const days = Math.min(90, Math.max(1, Number(req.query.days || 14)));
      res.json(await getUnmatchedActivity(db, days));
    } catch (err: any) {
      res.status(500).json({ error: err.message || "Failed to fetch unmatched activity" });
    }
  });

  // PATCH /api/callback-jobs/:id/status
  app.patch("/api/callback-jobs/:id/status", requireAdmin, async (req, res) => {
    try {
      const id = parseInt(req.params.id, 10);
      const { status } = req.body;
      if (!status || !["GREEN", "AMBER", "RED"].includes(status.toUpperCase())) {
        return res.status(400).json({ error: "Invalid status. Must be 'GREEN', 'AMBER', or 'RED'." });
      }
      const updatedJob = await updateCallbackJobStatus(db, id, status.toUpperCase() as any);
      if (!updatedJob) {
        return res.status(404).json({ error: "Callback job not found." });
      }
      res.json(updatedJob);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // POST /api/callback-jobs/:id/outcome and POST /api/callback-jobs/:id/log
  const handleCallbackOutcomeLog = async (req: express.Request, res: express.Response) => {
    try {
      const id = parseInt(req.params.id, 10);
      const { outcome, comment } = req.body;
      const logged_by = loggedByFor(req, req.body?.logged_by);

      if (!outcome) {
        return res.status(400).json({ error: "Outcome is required." });
      }
      // Only Customer Rejected and Done Elsewhere need a comment (at least 10 characters). Every other outcome may
      // have none. Checked before any receipt is claimed.
      const commentProblem = callbackCommentProblem(outcome, comment);
      if (commentProblem) return res.status(400).json({ error: commentProblem });

      const claim = await claimOutcomeReceipt(db, "callbacks", req.body?.client_request_id, id);
      if (claim === "duplicate") return res.json({ id, success: true, duplicate: true });
      let updatedJob: Awaited<ReturnType<typeof logCallbackOutcome>>;
      try {
        updatedJob = await logCallbackOutcome(db, id, outcome, comment, (logged_by as string) || "Agent");
      } catch (saveError) {
        if (claim === "new") await releaseOutcomeReceipt(db, req.body?.client_request_id);
        throw saveError;
      }
      res.json(updatedJob);
    } catch (err: any) {
      console.error("[API] Error logging callback outcome:", err);
      if (err.message && (err.message.includes("Invalid outcome") || err.message.includes("Comment is required"))) {
        return res.status(400).json({ error: err.message });
      }
      if (err.message && err.message.includes("not found")) {
        return res.status(404).json({ error: err.message });
      }
      res.status(500).json({ error: err.message || "Failed to log outcome" });
    }
  };

  app.post("/api/callback-jobs/:id/outcome", requireSection('callbacks'), handleCallbackOutcomeLog);
  app.post("/api/callback-jobs/:id/log", requireSection('callbacks'), handleCallbackOutcomeLog);

  // GET /api/callback-jobs/:id/logs
  app.get("/api/callback-jobs/:id/logs", requireSection('callbacks'), async (req, res) => {
    try {
      const id = Number(req.params.id);
      const logs = await getCallbackJobLogs(db, id);
      res.json(logs);
    } catch (err) {
      console.error("[API] Error fetching callback job logs:", err);
      res.status(500).json({ error: "Failed to fetch history" });
    }
  });

  // GET /api/callback-jobs/max-attempts-report
  app.get("/api/callback-jobs/max-attempts-report", requireAdmin, async (req, res) => {
    try {
      const report = await getMaxAttemptsReport(db);
      res.json(report);
    } catch (err) {
      console.error("[API] Error fetching max-attempts report:", err);
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // GET /api/callback-jobs/max-attempts-report/excel (and backwards-compatible /csv)
  const handleMaxAttemptsExcel = async (req: express.Request, res: express.Response) => {
    try {
      let report = await getMaxAttemptsReport(db);
      const partnerFilter = (req.query.channel_partner as string || "").trim();
      if (partnerFilter && partnerFilter !== "ALL") {
        report = report.filter((g) => g.channel_partner.toLowerCase() === partnerFilter.toLowerCase());
      }

      const rows: any[] = [];

      for (const group of report) {
        for (const rec of group.records) {
          const entries = rec.chronology && rec.chronology.length > 0 
            ? rec.chronology 
            : rec.attempts.map((a) => ({
                kind: "OUTCOME" as const,
                outcome: a.outcome,
                comment: a.comment,
                logged_by: a.logged_by,
                logged_by_phone: null as string | null,
                timestamp: a.created_at,
              }));

          if (entries.length === 0) {
            rows.push({
              "Vehicle Registration": rec.vehicle_reg_raw,
              "Client Name": rec.client_name || "N/A",
              "Client Phone": rec.client_phone_raw || "",
              "Channel Partner": group.channel_partner,
              "Timestamp": rec.closed_at || "",
              "Type": "NONE",
              "Status / Outcome": "MAX_ATTEMPTS_REACHED",
              "Notes": "",
              "Agent Name": "",
              "Agent Phone": "",
            });
          } else {
            for (const item of entries) {
              const statusOutcome = item.kind === "OUTCOME" ? item.outcome : item.status;
              const notes = item.kind === "OUTCOME" ? item.comment : (item.kind === "SMS" ? item.note : "");
              rows.push({
                "Vehicle Registration": rec.vehicle_reg_raw,
                "Client Name": rec.client_name || "N/A",
                "Client Phone": rec.client_phone_raw || "",
                "Channel Partner": group.channel_partner,
                "Timestamp": item.timestamp || "",
                "Type": item.kind,
                "Status / Outcome": statusOutcome || "",
                "Notes": notes || "",
                "Agent Name": item.logged_by || "",
                "Agent Phone": item.logged_by_phone || "",
              });
            }
          }
        }
      }

      const wb = XLSX.utils.book_new();
      const wsRaw = XLSX.utils.json_to_sheet(rows);
      XLSX.utils.book_append_sheet(wb, wsRaw, "Raw Data");

      // Sheet 2: Summary - deduplicated by timestamp|kind|status/outcome per client phone
      type SummaryRow = {
        clientName: string;
        clientPhone: string;
        channelPartners: Set<string>;
        vehicles: Set<string>;
        agent: string;
        callKeys: Set<string>;
        smsKeys: Set<string>;
      };

      const summaryByPhone = new Map<string, SummaryRow>();

      for (const group of report) {
        for (const record of group.records) {
          const phone = record.client_phone_raw;
          let entry = summaryByPhone.get(phone);
          if (!entry) {
            entry = {
              clientName: record.client_name || "N/A",
              clientPhone: phone,
              channelPartners: new Set(),
              vehicles: new Set(),
              agent: record.assigned_agent_name || "Unassigned",
              callKeys: new Set(),
              smsKeys: new Set(),
            };
            summaryByPhone.set(phone, entry);
          }
          entry.channelPartners.add(group.channel_partner);
          entry.vehicles.add(record.vehicle_reg_raw);
          for (const chrono of record.chronology || []) {
            const dedupeKey = `${chrono.timestamp}|${chrono.kind}|${"status" in chrono ? chrono.status : chrono.outcome}`;
            if (chrono.kind === "CALL") entry.callKeys.add(dedupeKey);
            if (chrono.kind === "SMS") entry.smsKeys.add(dedupeKey);
          }
        }
      }

      const summaryRows = [...summaryByPhone.values()].map((e) => ({
        "Client Name": e.clientName,
        "Client Phone": e.clientPhone,
        "Channel Partner(s)": [...e.channelPartners].join(", "),
        "Vehicles": [...e.vehicles].join(", "),
        "Vehicle Count": e.vehicles.size,
        "Assigned Agent": e.agent,
        "Total Contact Attempts": e.callKeys.size,
        "Total SMSs Sent": e.smsKeys.size,
      }));

      const wsSummary = XLSX.utils.json_to_sheet(summaryRows);
      XLSX.utils.book_append_sheet(wb, wsSummary, "Summary");

      const buffer = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });

      const safePartner = partnerFilter ? `_${partnerFilter.replace(/[^a-zA-Z0-9_-]/g, "_")}` : "";
      const filename = `max_attempts_report${safePartner}_${new Date().toISOString().split("T")[0]}.xlsx`;

      res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
      res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
      res.send(buffer);
    } catch (err) {
      console.error("[API] Error generating max-attempts Excel:", err);
      res.status(500).json({ error: (err as Error).message });
    }
  };

  app.get("/api/callback-jobs/max-attempts-report/excel", requireAdmin, handleMaxAttemptsExcel);
  app.get("/api/callback-jobs/max-attempts-report/csv", requireAdmin, handleMaxAttemptsExcel);

  app.get("/api/callback-jobs/one-time-reopen/report", requireAdmin, async (_req, res) => {
    try {
      const run = await db.queryOne<any>(
        `SELECT job_key, run_token, completed_at, summary FROM one_time_job_runs WHERE job_key = ?`,
        [CLOSURE_REOPEN_JOB_KEY]
      );
      if (!run) return res.status(404).json({ error: "The one-time closure reopen job has not run yet." });
      const settings = await getCallbackSettings(db);
      const snapshots = await db.queryAll<any>(
        `SELECT s.action, s.outgoing_calls, s.sms_count, s.previous_assigned_agent_id,
                s.new_assigned_agent_id, j.vehicle_reg_raw, j.client_name,
                j.client_phone_raw, j.channel_partner, a.name AS assigned_agent_name
         FROM callback_reopen_snapshot s
         LEFT JOIN callback_jobs j ON j.id = s.callback_job_id
         LEFT JOIN agents a ON a.id = COALESCE(s.new_assigned_agent_id, s.previous_assigned_agent_id)
         WHERE s.job_key = ? ORDER BY s.id`,
        [CLOSURE_REOPEN_JOB_KEY]
      );
      let summary: any = {};
      try { summary = JSON.parse(run.summary || "{}"); } catch (_) {}
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet([
        { Metric: "Run completed", Value: run.completed_at },
        { Metric: "Candidates", Value: summary.candidates ?? 0 },
        { Metric: "Compliant - left closed", Value: summary.compliant_left_closed ?? 0 },
        { Metric: "Reopened", Value: summary.reopened ?? 0 },
        { Metric: "Assigned and reopened", Value: summary.assigned_and_reopened ?? 0 },
        { Metric: "Skipped - no allocation", Value: summary.skipped_no_allocation ?? 0 },
      ]), "Summary");
      const rows = snapshots.map((s: any) => ({
        "Vehicle Registration": s.vehicle_reg_raw || "N/A",
        "Client Name": s.client_name || "N/A",
        "Client Phone": s.client_phone_raw || "N/A",
        "Channel Partner": s.channel_partner || "N/A",
        "Assigned Agent": s.assigned_agent_name || "Unassigned",
        Action: s.action,
        "Outgoing Calls at Run": s.outgoing_calls || 0,
        "SMS at Run": s.sms_count || 0,
        "Calls Still Needed": Math.max(0, settings.max_attempts - (s.outgoing_calls || 0)),
        "SMS Still Needed": Math.max(0, settings.max_sms_attempts - (s.sms_count || 0)),
      }));
      XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows.filter((r: any) => r.Action !== "SKIPPED_NO_ALLOCATION")), "Reopened");
      XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows.filter((r: any) => r.Action === "SKIPPED_NO_ALLOCATION")), "Skipped");
      const buffer = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
      res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
      res.setHeader("Content-Disposition", `attachment; filename="one_time_reopen_report_${new Date().toISOString().slice(0, 10)}.xlsx"`);
      res.send(buffer);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // --- Pending Submissions Endpoints ---
  const pendingSettingsPaths = ["/api/pending-submissions/settings", "/api/pending-submission-settings"];

  app.get(pendingSettingsPaths, requireSection('pending'), async (_req, res) => {
    try {
      const workflow = await getPendingSubmissionSettings(db);
      res.json({ ...workflow, workflow, solver_sms_enabled: isSolverSmsEnabled() });
    } catch (err) {
      sendError(res, err, "Error fetching pending submission settings");
    }
  });

  const savePendingSettings = async (req: express.Request, res: express.Response) => {
    try {
      const body = req.body || {};
      const updated = await updatePendingSubmissionSettings(db, body.workflow || body);
      await syncPendingAssignments("pending settings saved");
      res.json({ ...updated, workflow: updated });
    } catch (err) {
      sendError(res, err, "Error updating pending submission settings");
    }
  };
  app.put(pendingSettingsPaths, requireAdmin, savePendingSettings);
  app.post(pendingSettingsPaths, requireAdmin, savePendingSettings);

  app.get("/api/pending-submissions/outcomes", requireSection('pending'), (req, res) => {
    const jobType = parseJobTypeParam(req.query.job_type) ?? "INSPECTION";
    res.json(outcomesFor(jobType).map((outcome) => ({
      value: outcome.value,
      label: outcome.label,
      status: outcome.status,
      closes: outcome.closes,
    })));
  });

  app.get("/api/pending-submissions/agents", requireSection('pending'), async (_req, res) => {
    try {
      const settings = await getPendingSubmissionSettings(db);
      res.json(await getValidSubmissionAgents(db, settings.callback_team_tag));
    } catch (err) {
      sendError(res, err, "Error fetching submission agents");
    }
  });

  app.post("/api/pending-submissions/import", requireAdmin, async (req, res) => {
    try {
      const { file_name, imported_by, rows, confirmed } = req.body || {};
      if (!Array.isArray(rows) || rows.length === 0) return res.status(400).json({ error: "No rows provided for import." });
      res.json(await importPendingSubmissions(
        db,
        typeof file_name === "string" && file_name ? file_name : "PENDING_SUBMISSIONS.xlsx",
        typeof imported_by === "string" && imported_by ? imported_by : "System",
        rows,
        { confirmed: confirmed === true }
      ));
    } catch (err) {
      sendError(res, err, "Error importing pending submissions");
    }
  });

  app.get("/api/pending-submissions/jobs", requireSection('pending'), async (req, res) => {
    try {
      const { status, agent_id, search, company } = req.query as Record<string, string | undefined>;
      res.json(await refreshCache.get(`pending-jobs:${req.originalUrl}`, async () => {
        await closeMaturedPendingSubmissions(db);
        await ensureSubmissionsAssigned(db);
        return getPendingSubmissionJobs(db, {
          status,
          agent_id,
          search,
          company,
          job_type: parseJobTypeParam(req.query.job_type),
        });
      }));
    } catch (err) {
      sendError(res, err, "Error fetching pending submission jobs");
    }
  });

  app.get("/api/pending-submissions/max-attempts-report", requireAdmin, async (req, res) => {
    try {
      res.json(await getPendingSubmissionMaxAttemptsReport(db, parseJobTypeParam(req.query.job_type)));
    } catch (err) {
      sendError(res, err, "Error building max attempts report");
    }
  });

  app.post("/api/pending-submissions/jobs/:id/log", requireSection('pending'), async (req, res) => {
    try {
      const jobId = Number(req.params.id);
      const claim = await claimOutcomeReceipt(db, "pending-submissions", req.body?.client_request_id, jobId);
      if (claim === "duplicate") {
        return res.json({ success: true, duplicate: true, job: await getPendingSubmissionJobById(db, jobId), sms: null, smsDispatched: false });
      }
      let result: Awaited<ReturnType<typeof logPendingSubmissionOutcome>>;
      try {
        result = await logPendingSubmissionOutcome(db, jobId, { ...(req.body || {}), logged_by: loggedByFor(req, req.body?.logged_by) });
      } catch (saveError) {
        if (claim === "new") await releaseOutcomeReceipt(db, req.body?.client_request_id);
        throw saveError;
      }
      let sms: { status: string; message: string } | null = null;
      if (isSolverSmsEnabled() && req.body?.outcome === "SCHEDULED") {
        try {
          sms = await notifySolver(db, jobId, "auto");
        } catch (smsErr) {
          console.error("[API] Automatic solver SMS failed unexpectedly:", (smsErr as Error)?.name);
          sms = { status: "FAILED", message: "The solver SMS could not be sent. Use Resend SMS on the job." };
        }
      }
      const job = sms ? await getPendingSubmissionJobById(db, jobId) : result.job;
      res.json({
        success: true,
        job,
        sms,
        smsDispatched: sms?.status === "SENT",
        smsMessage: sms && sms.status === "FAILED" ? sms.message : undefined,
      });
    } catch (err) {
      sendError(res, err, "Error logging pending submission outcome");
    }
  });

  app.get("/api/pending-submissions/jobs/:id/logs", requireSection('pending'), async (req, res) => {
    try {
      res.json(await getPendingSubmissionLogs(db, Number(req.params.id)));
    } catch (err) {
      sendError(res, err, "Error fetching pending submission logs");
    }
  });

  app.post("/api/pending-submissions/jobs/:id/resend-notification", requireAdmin, async (req, res) => {
    try {
      if (!isSolverSmsEnabled()) throw new HttpError(404, "Solver SMS is switched off.");
      const result = await notifySolver(db, Number(req.params.id), "manual");
      res.json({ success: result.status === "SENT", status: result.status, message: result.message });
    } catch (err) {
      sendError(res, err, "Error sending solver notification");
    }
  });

  app.get("/api/pending-submissions/team", requireAdmin, async (_req, res) => {
    try {
      res.json(await getPendingSubmissionTeam(db));
    } catch (err) {
      sendError(res, err, "Error fetching team overview");
    }
  });

  app.post("/api/pending-submissions/reassign-open", requireAdmin, async (req, res) => {
    try {
      const dryRunInput = req.body?.dry_run;
      if (dryRunInput !== undefined && typeof dryRunInput !== "boolean") throw new HttpError(400, "dry_run must be true or false.");
      res.json(await reassignOpenSubmissions(db, { dryRun: dryRunInput !== false }));
    } catch (err) {
      sendError(res, err, "Error reassigning open records");
    }
  });

  app.get("/api/agent-kpi/pending-submissions", requireSection('pending'), async (req, res) => {
    try {
      const jobType = parseJobTypeParam(req.query.job_type);
      const range = parseDateRangeParams(req.query as Record<string, unknown>);
      const rangeKey = range ? `${range.basis}:${range.from ?? ''}:${range.to ?? ''}` : 'all-dates';
      res.json(await refreshCache.get(`kpi-pending:${jobType ?? 'ALL'}:${rangeKey}`, () => getPendingSubmissionAgentKpis(db, Date.now(), jobType, range)));
    } catch (err) {
      sendError(res, err, "Error building the pending submissions agent KPI");
    }
  });

  app.get("/api/agent-kpi/callbacks", requireSection('callbacks'), async (req, res) => {
    try {
      const range = parseDateRangeParams(req.query as Record<string, unknown>);
      res.json(await refreshCache.get('kpi-callbacks:' + JSON.stringify(range), () => getCallbackAgentKpis(db, Date.now(), range)));
    } catch (err) {
      sendError(res, err, "Error building the callbacks agent KPI");
    }
  });

  app.get("/api/pending-submissions/integrations", requireAdmin, async (_req, res) => {
    try {
      const output: Record<string, unknown> = {};
      for (const name of Object.keys(INTEGRATIONS)) output[name] = await getIntegrationPublicView(db, name);
      res.json(output);
    } catch (err) {
      sendError(res, err, "Error fetching integrations");
    }
  });

  app.put("/api/pending-submissions/integrations/:integration", requireAdmin, async (req, res) => {
    try {
      res.json(await updateIntegrationSettings(db, String(req.params.integration), req.body || {}, "Admin"));
    } catch (err) {
      sendError(res, err, "Error updating integration");
    }
  });

  const testSmsLimiter = createRateLimiter({ windowMs: 10 * 60 * 1000, max: 3 });
  app.post("/api/pending-submissions/integrations/host_pinnacle/test-sms", requireAdmin, async (req, res) => {
    try {
      const gate = testSmsLimiter.check(String(req.ip || "unknown"));
      if (!gate.allowed) {
        res.setHeader("Retry-After", String(gate.retryAfterSeconds));
        throw new HttpError(429, `Too many test messages. Try again in ${gate.retryAfterSeconds} seconds.`);
      }
      const hostPinnacle = await getHostPinnacleConfig(db);
      if (!hostPinnacle.config) throw new HttpError(400, `Host Pinnacle is missing: ${hostPinnacle.missing.join(", ")}.`);
      const phone = typeof req.body?.phone === "string" ? req.body.phone : "";
      if (!toInternationalMobile(phone, hostPinnacle.config.countryCode)) throw new HttpError(400, "Enter a valid phone number.");
      const result = await sendSms(hostPinnacle.config, phone, "Solvit test message: Host Pinnacle SMS is connected.");
      res.json({ success: result.ok, transactionId: result.transactionId, error: result.error });
    } catch (err) {
      sendError(res, err, "Error sending test SMS");
    }
  });

  app.get("/api/pending-submissions/max-attempts-report/excel", requireAdmin, async (req, res) => {
    try {
      const agent = String(req.query.assigned_agent_name || req.query.agent || "").trim();
      const company = String(req.query.insurance_company || "").trim();
      // job_type=ALL (the Overall tab) reports both types together.
      const jobType = String(req.query.job_type || "").trim().toUpperCase() === "ALL" ? "ALL" : parseJobTypeParam(req.query.job_type) ?? "INSPECTION";
      const range = parseDateRangeParams(req.query as Record<string, unknown>);
      const timeline = await getPendingMaxAttemptsTimeline(db, jobType);
      const groups = filterMaxAttemptsGroupsByDate(filterMaxAttemptsGroups(timeline, agent, company), range);
      const report = buildPendingMaxAttemptsWorkbook(groups, agent, company, Date.now(), jobType, range);
      res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
      res.setHeader("Content-Disposition", `attachment; filename="${report.filename}"`);
      res.send(report.buffer);
    } catch (err) {
      sendError(res, err, "Error generating the pending submissions max attempts Excel");
    }
  });

  // --- Pending Approval Endpoints ---
  // Jobs that are valued and submitted but cannot be approved until documents arrive. Open to administrators and to
  // agents whose tag is the approvals team tag. Only the team tag and the sender mailboxes are administrator-only.
  const approvalMailer = new ApprovalMailer(approvalMailConfigFromEnv());
  const approvalActor = (req: express.Request): string => {
    const a = authContext(req);
    return a?.agentName || a?.displayName || a?.username || "Unknown";
  };
  const approvalSender = async (req: express.Request): Promise<string> =>
    senderMailboxFor(db, authContext(req)?.username || "", approvalMailer.fallbackFrom);
  const solverMapOf = (list: Array<{ name: string }>): SolverMap => Object.fromEntries(list.map((s) => [s.name.trim().toLowerCase(), s]));
  const asIds = (v: unknown): string[] => {
    if (!Array.isArray(v) || v.length === 0 || v.length > 500) throw new HttpError(400, "Choose between 1 and 500 jobs.");
    return v.map((x) => String(x));
  };
  const asAddrs = (v: unknown): string[] => (Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean) : []);

  app.get("/api/pending-approvals/state", requireSection('approvals'), async (req, res) => {
    try {
      res.setHeader("Cache-Control", "no-store");
      const revision = await getApprovalRevision(db);
      const sender = await approvalSender(req);
      const canSend = approvalMailer.configured && Boolean(sender);
      // "verified" means a test email was accepted for this person's sender mailbox, not merely that credentials exist.
      const mail = { configured: approvalMailer.configured, can_send: canSend, verified: (await getApprovalMailCheck(db, sender))?.ok === true };
      // The screen polls with the revision it already has and only downloads the jobs when something changed.
      if (req.query.rev === revision) return res.json({ unchanged: true, revision, mail });
      res.json({ ...(await getApprovalState(db)), mail, me: { name: approvalActor(req) } });
    } catch (err) {
      sendError(res, err, "Error loading Pending Approval");
    }
  });

  app.get("/api/pending-approvals/emails", requireSection('approvals'), async (_req, res) => {
    try {
      res.json(await listApprovalEmails(db, 500));
    } catch (err) {
      sendError(res, err, "Error loading the Pending Approval email log");
    }
  });

  app.post("/api/pending-approvals/jobs/:id/attempts", requireSection('approvals'), async (req, res) => {
    try {
      res.json(await logApprovalAttempt(db, String(req.params.id), req.body || {}, approvalActor(req)));
    } catch (err) {
      sendError(res, err, "Error saving the follow-up");
    }
  });

  app.post("/api/pending-approvals/jobs/:id/route", requireSection('approvals'), async (req, res) => {
    try {
      await setApprovalRoute(db, String(req.params.id), req.body?.route);
      res.json({ ok: true });
    } catch (err) {
      sendError(res, err, "Error setting the job source");
    }
  });

  app.post("/api/pending-approvals/jobs/:id/reactivate", requireSection('approvals'), async (req, res) => {
    try {
      await reactivateApprovalJob(db, String(req.params.id));
      res.json({ ok: true });
    } catch (err) {
      sendError(res, err, "Error reactivating the job");
    }
  });

  app.post("/api/pending-approvals/jobs/no-follow-up-reason", requireSection('approvals'), async (req, res) => {
    try {
      res.json({ updated: await setApprovalNoFollowUpReason(db, req.body?.ids, req.body?.reason) });
    } catch (err) {
      sendError(res, err, "Error saving the reason");
    }
  });

  // Document received: closes the jobs, and (unless told not to) emails the allocated valuers and the solvers.
  app.post("/api/pending-approvals/jobs/received", requireSection('approvals'), async (req, res) => {
    try {
      const ids = asIds(req.body?.ids);
      const note = String(req.body?.note || "").trim().slice(0, 2000);
      const sendEmail = req.body?.send_email === true;
      const actor = approvalActor(req);
      const open = (await listApprovalJobs(db, ids)).filter((j) => j.status === "open");
      if (open.length === 0) throw new HttpError(409, "None of these jobs is open any more. Refresh the page.");
      const failures: string[] = [];
      if (sendEmail) {
        if (!approvalMailer.configured) throw new HttpError(501, NOT_CONFIGURED);
        const from = await approvalSender(req);
        const ctx: ApprovalContext = { dir: await getApprovalDirectory(db), solvers: solverMapOf(await listApprovalSolvers(db)), senderName: actor };
        const sentTo: string[] = [];
        const byValuer = approvalGroupBy(open, (j) => j.allocated_to || "Unallocated");
        for (const name of Object.keys(byValuer)) {
          const b = buildReceived(name, byValuer[name], note, ctx);
          try {
            await approvalMailer.send({ from, to: b.to, cc: b.cc, subject: b.subject, html: b.html });
          } catch (e) {
            const already = sentTo.length ? ` ${sentTo.join(", ")} ${sentTo.length === 1 ? "was" : "were"} already emailed.` : "";
            throw new HttpError(502, `Not sent to the valuation team (${name}): ${(e as Error).message}.${already} Jobs were not closed.`);
          }
          sentTo.push(name);
          await recordApprovalEmail(db, { by: actor, kind: "received", key: name, to: b.to, cc: b.cc, subject: b.subject, jobIds: byValuer[name].map((j) => j.id) });
        }
        const bySolver = approvalGroupBy(open, (j) => j.solver || "Unknown solver");
        for (const name of Object.keys(bySolver)) {
          const b = buildSolver(name, bySolver[name], ctx);
          if (!b.to[0]) { failures.push(`${name} (no email)`); continue; }
          try {
            await approvalMailer.send({ from, to: b.to, cc: b.cc, subject: b.subject, html: b.html });
            await recordApprovalEmail(db, { by: actor, kind: "solver", key: name, to: b.to, cc: b.cc, subject: b.subject, jobIds: bySolver[name].map((j) => j.id) });
          } catch (e) {
            failures.push(`${name} (${(e as Error).message})`);
          }
        }
      }
      const closed = await closeApprovalJobs(db, open.map((j) => j.id), { actor, via: "received", note });
      res.json({ closed: closed.length, solver_failures: failures });
    } catch (err) {
      sendError(res, err, "Error marking documents received");
    }
  });

  // A follow-up email to an AM team member or an insurer, with the Excel list attached when more than one job is listed.
  app.post("/api/pending-approvals/mail/send", requireSection('approvals'), async (req, res) => {
    try {
      const b = req.body || {};
      const rec = b.record || {};
      const kind = rec.kind === "am" ? "am" : rec.kind === "ins" ? "ins" : null;
      const jobIds = asIds(rec.job_ids);
      if (!kind) throw new HttpError(400, "The email must say whether it is for the AM team or an insurer.");
      if (typeof b.html !== "string" || b.html.length > 500_000) throw new HttpError(400, "The email body is missing or too large.");
      if (!approvalMailer.configured) throw new HttpError(501, NOT_CONFIGURED);
      const from = await approvalSender(req);
      const to = asAddrs(b.to), cc = asAddrs(b.cc), subject = String(b.subject || "");
      await approvalMailer.send({ from, to, cc, subject, html: b.html, attachments: Array.isArray(b.attachments) ? b.attachments : [] });
      console.log(new Date().toISOString(), "[PENDING-APPROVAL] mail sent by", authContext(req)?.username, "from", from, "to", to.join(","), "jobs", jobIds.length);
      try {
        const recorded = await recordSentFollowUp(db, { by: approvalActor(req), kind, key: String(rec.key || "").slice(0, 255), to, cc, subject, jobIds, party: kind === "am" ? "AM team" : "Insurer" });
        res.json({ ok: true, recorded });
      } catch (err) {
        console.error("[PENDING-APPROVAL] The email was sent but could not be recorded:", err);
        res.json({ ok: true, recorded: 0, warning: "The email was sent, but it could not be recorded. Log the follow-up by hand." });
      }
    } catch (err) {
      sendError(res, err, "Error sending the email");
    }
  });

  app.post("/api/pending-approvals/import", requireSection('approvals'), async (req, res) => {
    try {
      const { file_name, rows } = req.body || {};
      res.json(await importApprovalExport(db, typeof file_name === "string" ? file_name : "", approvalActor(req), rows));
    } catch (err) {
      sendError(res, err, "Error importing the pending approvals export");
    }
  });

  app.post("/api/pending-approvals/import/:importId/close-missing", requireSection('approvals'), async (req, res) => {
    try {
      const importId = Number(req.params.importId);
      if (!Number.isInteger(importId) || importId <= 0) throw new HttpError(400, "That upload was not found.");
      res.json(await closeMissingFromImport(db, importId, approvalActor(req)));
    } catch (err) {
      sendError(res, err, "Error closing the jobs missing from the export");
    }
  });

  app.put("/api/pending-approvals/settings", requireSection('approvals'), async (req, res) => {
    try {
      const s = await updateApprovalWorkingSettings(db, { target_conversion: req.body?.target_conversion });
      res.json({ target_conversion: s.target_conversion });
    } catch (err) {
      sendError(res, err, "Error saving the report target");
    }
  });

  app.put("/api/pending-approvals/directory", requireSection('approvals'), async (req, res) => {
    try {
      res.json(await saveApprovalDirectory(db, req.body || {}));
    } catch (err) {
      sendError(res, err, "Error saving the team emails");
    }
  });

  app.post("/api/pending-approvals/solvers", requireSection('approvals'), async (req, res) => {
    try {
      const items = req.body?.items;
      if (!Array.isArray(items) || items.length > 2000) throw new HttpError(400, "Provide between 1 and 2000 solvers.");
      res.json({ saved: await upsertApprovalSolvers(db, items) });
    } catch (err) {
      sendError(res, err, "Error saving solver contacts");
    }
  });

  app.put("/api/pending-approvals/solvers/contact", requireSection('approvals'), async (req, res) => {
    try {
      const field = req.body?.field;
      if (field !== "phone" && field !== "email") throw new HttpError(400, "Choose phone or email.");
      await setApprovalSolverContact(db, String(req.body?.name || ""), field, String(req.body?.value ?? ""));
      res.json({ ok: true });
    } catch (err) {
      sendError(res, err, "Error saving the solver contact");
    }
  });

  app.get("/api/pending-approvals/admin-settings", requireAdmin, async (_req, res) => {
    try {
      const s = await getApprovalSettings(db);
      res.json({ team_tag: s.team_tag, default_sender_mailbox: s.default_sender_mailbox, senders: await listApprovalSenders(db), mail_configured: approvalMailer.configured, env_sender: approvalMailer.fallbackFrom, mail_checks: await listApprovalMailChecks(db) });
    } catch (err) {
      sendError(res, err, "Error loading Pending Approval administration settings");
    }
  });

  // Checks whether email can really be sent as a mailbox, and optionally sends a test email. Administrators only.
  app.post("/api/pending-approvals/mail/check", requireAdmin, async (req, res) => {
    try {
      const mailbox = String(req.body?.mailbox || "").trim() || await approvalSender(req);
      const result = await approvalMailer.checkConnection({ mailbox, testTo: String(req.body?.test_to || ""), requestedBy: approvalActor(req) });
      // Remember the outcome so the screens can say whether sending is verified. A check that proved nothing is not stored.
      if (result.attempted && mailbox) await recordApprovalMailCheck(db, { mailbox, ok: result.ok, message: result.message, by: approvalActor(req) });
      res.json({ ...result, mail_checks: await listApprovalMailChecks(db) });
    } catch (err) {
      sendError(res, err, "Error checking the email connection");
    }
  });

  app.put("/api/pending-approvals/admin-settings", requireAdmin, async (req, res) => {
    try {
      const r = await updateApprovalAdminSettings(db, req.body || {});
      res.json({ team_tag: r.settings.team_tag, default_sender_mailbox: r.settings.default_sender_mailbox, senders: r.senders, mail_configured: approvalMailer.configured, env_sender: approvalMailer.fallbackFrom, mail_checks: await listApprovalMailChecks(db) });
    } catch (err) {
      sendError(res, err, "Error saving Pending Approval administration settings");
    }
  });

  app.get("/api/session-ping", requireAuth, (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json({ ok: true, server_time: new Date().toISOString() });
  });

  app.get("/api/data-reset/:section/preview", requireAdmin, async (req, res) => {
    try {
      res.json(await getDataResetPreview(db, req.params.section));
    } catch (err) {
      sendError(res, err, "Error building the data reset preview");
    }
  });

  app.post("/api/data-reset/:section/backup", requireAdmin, async (req, res) => {
    try {
      verifyBackupAccess(req.params.section, req.body?.reset_key);
      const backup = await buildDataBackup(db, req.params.section);
      res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
      res.setHeader("Content-Disposition", `attachment; filename="${backup.filename}"`);
      res.setHeader("X-Backup-Token", backup.token);
      res.setHeader("X-Backup-Filename", backup.filename);
      res.setHeader("Access-Control-Expose-Headers", "X-Backup-Token, X-Backup-Filename, Content-Disposition");
      res.send(backup.buffer);
    } catch (err) {
      sendError(res, err, "Error building the data backup");
    }
  });

  app.post("/api/data-reset/:section/delete-all", requireAdmin, async (req, res) => {
    try {
      res.json(await deleteAllRecords(db, req.params.section, req.body || {}));
    } catch (err) {
      sendError(res, err, "Error deleting all records");
    }
  });

  app.post("/api/data-reset/:section/undo-last-upload", requireAdmin, async (req, res) => {
    try {
      res.json(await undoLastUpload(db, req.params.section, req.body || {}));
    } catch (err) {
      sendError(res, err, "Error undoing the last upload");
    }
  });

  // Body-parser errors happen before a route handler, so return JSON here.
  // This keeps the UI from hiding the actual cause behind a generic message.
  app.use((err: any, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (err?.type === "entity.too.large") {
      console.warn(`[HTTP] Rejected JSON payload larger than ${process.env.JSON_BODY_LIMIT || "2mb"}.`);
      return res.status(413).json({
        error: "The upload is too large to process. Split the workbook into smaller files or contact an administrator.",
      });
    }
    next(err);
  });

  // Vite middleware for development
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Solvit server running on http://localhost:${PORT}`);
    runOneTimeClosureReopen(db).catch((err) => {
      console.error("[One-Time Reopen] Background error:", err);
    });
  });

  // Recurring sweep: close matured callback records within a minute. Never let
  // a slow pass overlap the next one and temporarily double its memory use.
  let callbackSweepRunning = false;
  const callbackSweep = async () => {
    if (callbackSweepRunning) {
      console.warn("[CALLBACKS] Skipped background sweep because the previous pass is still running.");
      return;
    }
    callbackSweepRunning = true;
    try {
      await closeMaturedCallbackJobs(db);
    } catch (err) {
      console.error("[Background] Error closing matured callback jobs:", err);
    } finally {
      callbackSweepRunning = false;
    }
  };
  setInterval(callbackSweep, 60 * 1000).unref();

  // Check every minute, but send at most once for each Nairobi reporting day.
  // No historical data is changed by this scheduler.
  setInterval(async () => {
    try {
      const now = new Date(Date.now() + 3 * 60 * 60 * 1000);
      if (now.getUTCHours() !== 8) return;
      const settings = await getSystemSettings(db);
      if (!settings.daily_summary_enabled || !settings.daily_summary_recipients.length) return;
      const targetDate = getNairobiDate(-1);
      if (settings.daily_summary_last_sent_date === targetDate) return;
      await generateAndSendDailySummary(db, { targetDate });
      await updateDailySummaryLastSentDate(db, targetDate);
      console.log(`[Daily Summary] Sent report for ${targetDate}.`);
    } catch (err) {
      console.error('[Daily Summary] Send failed:', err);
    }
  }, 60 * 1000);
}

startServer();

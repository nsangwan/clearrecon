import { monthlyFallback, type PolarState } from "../polar";
import { normalizeVendorKey, type LearnedRulePatch } from "../ai/copilot";
import type {
  ApLedgerLine,
  AuditEvent,
  BalanceProof,
  CutoffProvenance,
  DiscrepancyKind,
  LedgerSourceFormat,
  PendingAction,
  PendingActionPayloadValue,
  ReconciliationOverride,
  ReconciliationResult,
  SourceVerification,
  SupplierStatementLine,
  VendorRule,
} from "../engine/types";

export type SqlValue = ArrayBuffer | string | number | null;

export interface SqlCursorLike<T> {
  toArray(): T[];
}

export interface SqlStorageLike {
  exec<T extends Record<string, SqlValue> = Record<string, SqlValue>>(
    query: string,
    ...bindings: SqlValue[]
  ): SqlCursorLike<T>;
}

export type WorkspacePlan = "FREE" | "PRO";

export interface WorkspaceEntitlement {
  workspaceId: string;
  plan: WorkspacePlan;
  freeReconsUsed: number;
  freeReconsLimit: number;
  packCreditsRemaining: number;
  monthlyAiTokensUsed: number;
  monthlyAiTokenCap: number;
  tokenPeriodYm: string;
  canRunNewStatement: boolean;
  upgradePriceMonthlyUsd: number;
}

export interface PackCredit {
  orderKey: string;
  customerId: string | null;
  grantedAt: number;
  boundFingerprint: string | null;
  redeemedAt: number | null;
  revokedAt: number | null;
  sessionId: string | null;
}

export interface StoredReconSession {
  id: string;
  vendorName: string;
  currency: string;
  statementCutoffDate: string;
  cutoffProvenance?: CutoffProvenance;
  detectedLedgerFormat: LedgerSourceFormat;
  statementOpeningCents: number;
  ledgerOpeningCents: number;
  statementLines: SupplierStatementLine[];
  ledgerLines: ApLedgerLine[];
  result: ReconciliationResult;
  revision?: number;
  sourceFingerprint?: string;
  sourceVerification?: SourceVerification;
  overrides?: ReconciliationOverride[];
  isDemo: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface StoredSourceImport {
  importId: string;
  workspaceId: string;
  openingBalanceCents: number;
  extractedClosingBalanceCents?: number;
  extractedCutoffDate?: string;
  linesFingerprint: string;
  hasIncompleteWarnings: boolean;
  createdAt: string;
}

export interface SupplierResponseNote {
  id: string;
  authorName: string;
  statusTag: "PDF_SENT" | "CREDIT_ISSUED" | "PAYMENT_LOCATED" | "GENERAL_NOTE";
  message: string;
  createdAt: string;
}

export interface DisputeLineItem {
  reference: string;
  date: string;
  amountCents: number;
  description?: string;
  note: string;
}

export interface DisputeVarianceItem {
  reference: string;
  date: string;
  statementCents: number;
  ledgerCents: number;
  varianceCents: number;
  discrepancyKind: DiscrepancyKind;
  explanation: string;
}

export interface DisputePacket {
  shareToken: string;
  workspaceId: string;
  sessionId?: string;
  vendorName: string;
  companyName: string;
  contactEmail?: string;
  currency: string;
  statementCutoffDate: string;
  statementClosingCents: number;
  ledgerClosingCents: number;
  netGapCents: number;
  missingInvoices: DisputeLineItem[];
  duplicateCharges: DisputeLineItem[];
  unappliedCredits: DisputeLineItem[];
  paymentsInTransit: DisputeLineItem[];
  amountVariances: DisputeVarianceItem[];
  balanceProof: BalanceProof;
  supplierResponses: SupplierResponseNote[];
  createdAt: string;
  updatedAt: string;
}

function currentYearMonth(nowIso?: string): string {
  const iso = nowIso || new Date().toISOString();
  return iso.slice(0, 7);
}

export function generateSecureHexToken(prefix: string, byteLength = 16): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `${prefix}_${hex}`;
}

export class WorkspaceStore {
  private readonly sql: SqlStorageLike;
  private readonly defaultMonthlyTokenCap: number;

  constructor(sql: SqlStorageLike, defaultMonthlyTokenCap = 75_000) {
    this.sql = sql;
    this.defaultMonthlyTokenCap = defaultMonthlyTokenCap;
  }

  initSchema(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS workspace_meta (
        workspace_id TEXT PRIMARY KEY,
        plan TEXT NOT NULL DEFAULT 'FREE',
        free_recons_used INTEGER NOT NULL DEFAULT 0,
        statement_fingerprints_json TEXT NOT NULL DEFAULT '[]',
        monthly_ai_tokens_used INTEGER NOT NULL DEFAULT 0,
        monthly_ai_token_cap INTEGER NOT NULL DEFAULT 75000,
        token_period_ym TEXT NOT NULL,
        polar_customer_id TEXT,
        dodo_customer_id TEXT,
        updated_at TEXT NOT NULL
      )
    `);

    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS vendor_rules (
        id TEXT PRIMARY KEY,
        vendor_key TEXT NOT NULL UNIQUE,
        vendor_name TEXT NOT NULL,
        max_write_off_cents INTEGER NOT NULL DEFAULT 0,
        write_off_account TEXT NOT NULL DEFAULT 'Bank Charges',
        cutoff_ignore_days INTEGER NOT NULL DEFAULT 0,
        fx_tolerance_bps INTEGER NOT NULL DEFAULT 0,
        notes TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `);

    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS recon_sessions (
        id TEXT PRIMARY KEY,
        vendor_name TEXT NOT NULL,
        currency TEXT NOT NULL,
        statement_cutoff_date TEXT NOT NULL,
        detected_ledger_format TEXT NOT NULL,
        statement_opening_cents INTEGER NOT NULL DEFAULT 0,
        ledger_opening_cents INTEGER NOT NULL DEFAULT 0,
        statement_json TEXT NOT NULL,
        ledger_json TEXT NOT NULL,
        result_json TEXT NOT NULL,
        is_demo INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `);

    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS dispute_packets (
        share_token TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        session_id TEXT,
        vendor_name TEXT NOT NULL,
        company_name TEXT NOT NULL,
        currency TEXT NOT NULL,
        packet_json TEXT NOT NULL,
        supplier_responses_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `);

    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS polar_state (
        id INTEGER PRIMARY KEY, state TEXT NOT NULL
      )
    `);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS billing_events (
        event_id TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        event_type TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        processed_at TEXT NOT NULL
      )
    `);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS pack_credits (
        order_key TEXT PRIMARY KEY,
        customer_id TEXT,
        granted_at INTEGER NOT NULL,
        bound_fingerprint TEXT,
        redeemed_at INTEGER,
        revoked_at INTEGER,
        session_id TEXT
      )
    `);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS workspace_auth (
        workspace_id TEXT PRIMARY KEY,
        auth_token_hash TEXT NOT NULL,
        created_at TEXT NOT NULL
      )
    `);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS session_meta (
        session_id TEXT PRIMARY KEY,
        revision INTEGER NOT NULL DEFAULT 1,
        source_fingerprint TEXT NOT NULL DEFAULT '',
        cutoff_provenance TEXT NOT NULL DEFAULT 'PROVISIONAL',
        source_verification_json TEXT,
        overrides_json TEXT NOT NULL DEFAULT '[]'
      )
    `);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS source_imports (
        import_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        opening_balance_cents INTEGER NOT NULL DEFAULT 0,
        extracted_closing_cents INTEGER,
        extracted_cutoff_date TEXT,
        lines_fingerprint TEXT NOT NULL,
        has_incomplete_warnings INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      )
    `);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS pending_actions (
        action_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        expected_revision INTEGER NOT NULL,
        action_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        preview_summary TEXT NOT NULL,
        proposed_by TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'PENDING',
        created_at TEXT NOT NULL
      )
    `);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS audit_events (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        actor TEXT NOT NULL,
        channel TEXT NOT NULL,
        action TEXT NOT NULL,
        affected_line_ids_json TEXT NOT NULL DEFAULT '[]',
        before_cents INTEGER,
        after_cents INTEGER,
        account TEXT,
        policy_id TEXT,
        note TEXT NOT NULL DEFAULT '',
        reversed_event_id TEXT,
        created_at TEXT NOT NULL
      )
    `);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS ai_reservations (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        period_ym TEXT NOT NULL,
        reserved_tokens INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'ACTIVE',
        created_at TEXT NOT NULL
      )
    `);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS idempotency_receipts (
        idem_key TEXT PRIMARY KEY,
        result_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      )
    `);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS dispute_links (
        idem_key TEXT PRIMARY KEY,
        share_token TEXT NOT NULL,
        created_at TEXT NOT NULL
      )
    `);

    // Older workspaces only recorded the last billing event and an unbounded PRO flag.
    if (!this.getPolarState()) {
      const last = this.sql.exec<{ provider: string; processed_at: string; polar_customer_id: string | null }>(
        `SELECT b.provider, b.processed_at, w.polar_customer_id FROM workspace_meta w
         JOIN billing_events b ON b.workspace_id = w.workspace_id
         WHERE w.plan = 'PRO' ORDER BY b.rowid DESC LIMIT 1`
      ).toArray()[0];
      if (last?.provider === "polar") {
        const occurred = Date.parse(last.processed_at);
        this.savePolarState({
          active: true, customerId: last.polar_customer_id ?? undefined,
          occurred: 0, expires: occurred + monthlyFallback,
        });
      }
    }
  }

  private ensureMetaRow(workspaceId: string, nowIso = new Date().toISOString()): {
    workspace_id: string;
    plan: string;
    free_recons_used: number;
    statement_fingerprints_json: string;
    monthly_ai_tokens_used: number;
    monthly_ai_token_cap: number;
    token_period_ym: string;
  } {
    const ym = currentYearMonth(nowIso);
    const existing = this.sql
      .exec<{
        workspace_id: string;
        plan: string;
        free_recons_used: number;
        statement_fingerprints_json: string;
        monthly_ai_tokens_used: number;
        monthly_ai_token_cap: number;
        token_period_ym: string;
      }>("SELECT * FROM workspace_meta WHERE workspace_id = ?", workspaceId)
      .toArray();

    if (existing.length === 0) {
      this.sql.exec(
        `INSERT INTO workspace_meta (
          workspace_id, plan, free_recons_used, statement_fingerprints_json,
          monthly_ai_tokens_used, monthly_ai_token_cap, token_period_ym, updated_at
        ) VALUES (?, 'FREE', 0, '[]', 0, ?, ?, ?)`,
        workspaceId,
        this.defaultMonthlyTokenCap,
        ym,
        nowIso
      );
      return {
        workspace_id: workspaceId,
        plan: "FREE",
        free_recons_used: 0,
        statement_fingerprints_json: "[]",
        monthly_ai_tokens_used: 0,
        monthly_ai_token_cap: this.defaultMonthlyTokenCap,
        token_period_ym: ym,
      };
    }

    const row = existing[0];
    if (row.token_period_ym !== ym) {
      this.sql.exec(
        `UPDATE workspace_meta
         SET monthly_ai_tokens_used = 0, token_period_ym = ?, updated_at = ?
         WHERE workspace_id = ?`,
        ym,
        nowIso,
        workspaceId
      );
      row.monthly_ai_tokens_used = 0;
      row.token_period_ym = ym;
    }

    if (row.plan === "PRO") {
      const polar = this.getPolarState();
      if (polar && (!polar.active || polar.expires <= Date.parse(nowIso))) {
        row.plan = "FREE";
        row.monthly_ai_token_cap = this.defaultMonthlyTokenCap;
      }
    }
    return row;
  }

  private reapExpiredAiReservations(workspaceId: string, nowMs = Date.now()): void {
    const expired = this.sql
      .exec<{ id: string; reserved_tokens: number }>(
        "SELECT id, reserved_tokens FROM ai_reservations WHERE workspace_id = ? AND status = 'ACTIVE' AND expires_at <= ?",
        workspaceId,
        nowMs
      )
      .toArray();
    for (const exp of expired) {
      const marked = this.sql
        .exec<{ id: string }>(
          "UPDATE ai_reservations SET status = 'EXPIRED' WHERE id = ? AND status = 'ACTIVE' RETURNING id",
          exp.id
        )
        .toArray();
      if (marked.length === 1) {
        // Retain 100% of the reserved obligation until actual usage is settled (hard cap guarantee).
        const provisionalCharge = Math.max(0, Number(exp.reserved_tokens));
        if (provisionalCharge > 0) this.recordAiTokensUsed(workspaceId, provisionalCharge);
      }
    }
  }

  getEntitlement(workspaceId: string, nowIso = new Date().toISOString()): WorkspaceEntitlement {
    const nowMs = Date.parse(nowIso);
    if (Number.isFinite(nowMs)) {
      this.reapExpiredAiReservations(workspaceId, nowMs);
    }
    const row = this.ensureMetaRow(workspaceId, nowIso);
    const plan: WorkspacePlan = row.plan === "PRO" ? "PRO" : "FREE";
    const freeLimit = 1;
    const packCreditsRemaining = this.countAvailablePackCredits();
    return {
      workspaceId,
      plan,
      freeReconsUsed: Number(row.free_recons_used),
      freeReconsLimit: freeLimit,
      packCreditsRemaining,
      monthlyAiTokensUsed: Number(row.monthly_ai_tokens_used),
      monthlyAiTokenCap: Number(row.monthly_ai_token_cap),
      tokenPeriodYm: row.token_period_ym,
      canRunNewStatement: plan === "PRO" || Number(row.free_recons_used) < freeLimit || packCreditsRemaining > 0,
      upgradePriceMonthlyUsd: 49,
    };
  }

  private mapPackCredit(row: {
    order_key: string;
    customer_id: string | null;
    granted_at: number;
    bound_fingerprint: string | null;
    redeemed_at: number | null;
    revoked_at: number | null;
    session_id: string | null;
  }): PackCredit {
    return {
      orderKey: row.order_key,
      customerId: row.customer_id,
      grantedAt: Number(row.granted_at),
      boundFingerprint: row.bound_fingerprint,
      redeemedAt: row.redeemed_at == null ? null : Number(row.redeemed_at),
      revokedAt: row.revoked_at == null ? null : Number(row.revoked_at),
      sessionId: row.session_id,
    };
  }

  grantPackCredit(input: {
    orderKey: string;
    customerId?: string | null;
    grantedAt: number;
    boundFingerprint?: string | null;
    redeemedAt?: number | null;
    revokedAt?: number | null;
    sessionId?: string | null;
  }): { duplicate: boolean; credit: PackCredit } {
    const inserted = this.sql.exec<{ order_key: string }>(
      `INSERT INTO pack_credits (order_key, customer_id, granted_at, bound_fingerprint, redeemed_at, revoked_at, session_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(order_key) DO NOTHING
       RETURNING order_key`,
      input.orderKey,
      input.customerId ?? null,
      input.grantedAt,
      input.boundFingerprint ?? null,
      input.redeemedAt ?? null,
      input.revokedAt ?? null,
      input.sessionId ?? null
    ).toArray().length === 1;
    return { duplicate: !inserted, credit: this.getPackCredit(input.orderKey)! };
  }

  syncPackCredit(credit: PackCredit): void {
    this.sql.exec(
      `INSERT INTO pack_credits (order_key, customer_id, granted_at, bound_fingerprint, redeemed_at, revoked_at, session_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(order_key) DO UPDATE SET
         customer_id = COALESCE(excluded.customer_id, pack_credits.customer_id),
         bound_fingerprint = COALESCE(pack_credits.bound_fingerprint, excluded.bound_fingerprint),
         redeemed_at = COALESCE(pack_credits.redeemed_at, excluded.redeemed_at),
         revoked_at = CASE
           WHEN pack_credits.revoked_at IS NULL THEN excluded.revoked_at
           WHEN excluded.revoked_at IS NULL THEN pack_credits.revoked_at
           ELSE MAX(pack_credits.revoked_at, excluded.revoked_at)
         END,
         session_id = COALESCE(pack_credits.session_id, excluded.session_id)`,
      credit.orderKey,
      credit.customerId,
      credit.grantedAt,
      credit.boundFingerprint,
      credit.redeemedAt,
      credit.revokedAt,
      credit.sessionId
    );
  }

  revokePackCredit(orderKey: string, revokedAt: number): boolean {
    const updated = this.sql.exec<{ order_key: string }>(
      `UPDATE pack_credits SET revoked_at = COALESCE(revoked_at, ?)
       WHERE order_key = ?
       RETURNING order_key`,
      revokedAt,
      orderKey
    ).toArray();
    return updated.length > 0;
  }

  revokeCustomerPackCredits(customerId: string, revokedAt: number): number {
    return this.sql.exec<{ order_key: string }>(
      `UPDATE pack_credits SET revoked_at = COALESCE(revoked_at, ?)
       WHERE customer_id = ? AND granted_at <= ? AND revoked_at IS NULL
       RETURNING order_key`,
      revokedAt,
      customerId,
      revokedAt
    ).toArray().length;
  }

  getPackCredit(orderKey: string): PackCredit | null {
    const row = this.sql.exec<{
      order_key: string;
      customer_id: string | null;
      granted_at: number;
      bound_fingerprint: string | null;
      redeemed_at: number | null;
      revoked_at: number | null;
      session_id: string | null;
    }>("SELECT * FROM pack_credits WHERE order_key = ?", orderKey).toArray()[0];
    return row ? this.mapPackCredit(row) : null;
  }

  listPackCredits(): PackCredit[] {
    return this.sql.exec<{
      order_key: string;
      customer_id: string | null;
      granted_at: number;
      bound_fingerprint: string | null;
      redeemed_at: number | null;
      revoked_at: number | null;
      session_id: string | null;
    }>("SELECT * FROM pack_credits ORDER BY granted_at ASC").toArray().map((row) => this.mapPackCredit(row));
  }

  countAvailablePackCredits(): number {
    const row = this.sql.exec<{ cnt: number }>(
      "SELECT COUNT(*) AS cnt FROM pack_credits WHERE revoked_at IS NULL AND redeemed_at IS NULL"
    ).toArray()[0];
    return Number(row?.cnt ?? 0);
  }

  bindPackCreditForFingerprint(fingerprint: string): PackCredit | null {
    const existing = this.sql.exec<{
      order_key: string;
      customer_id: string | null;
      granted_at: number;
      bound_fingerprint: string | null;
      redeemed_at: number | null;
      revoked_at: number | null;
      session_id: string | null;
    }>(
      "SELECT * FROM pack_credits WHERE bound_fingerprint = ? AND revoked_at IS NULL LIMIT 1",
      fingerprint
    ).toArray()[0];
    if (existing) return this.mapPackCredit(existing);

    const updated = this.sql.exec<{
      order_key: string;
      customer_id: string | null;
      granted_at: number;
      bound_fingerprint: string | null;
      redeemed_at: number | null;
      revoked_at: number | null;
      session_id: string | null;
    }>(
      `UPDATE pack_credits
       SET bound_fingerprint = ?
       WHERE order_key = (
         SELECT order_key FROM pack_credits
         WHERE revoked_at IS NULL AND redeemed_at IS NULL AND bound_fingerprint IS NULL
         ORDER BY granted_at ASC LIMIT 1
       )
       RETURNING *`,
      fingerprint
    ).toArray()[0];
    return updated ? this.mapPackCredit(updated) : null;
  }

  redeemPackCreditAtomic(orderKey: string, sessionId: string, redeemedAt = Date.now()): boolean {
    const claimed = this.sql.exec<{ order_key: string }>(
      `UPDATE pack_credits
       SET redeemed_at = ?, session_id = ?
       WHERE order_key = ? AND revoked_at IS NULL AND redeemed_at IS NULL
       RETURNING order_key`,
      redeemedAt,
      sessionId,
      orderKey
    ).toArray();
    return claimed.length === 1;
  }

  redeemAnyPackCreditAtomic(sessionId: string, redeemedAt = Date.now()): PackCredit | null {
    const sameSession = this.sql.exec<{
      order_key: string;
      customer_id: string | null;
      granted_at: number;
      bound_fingerprint: string | null;
      redeemed_at: number | null;
      revoked_at: number | null;
      session_id: string | null;
    }>(
      `SELECT * FROM pack_credits WHERE session_id = ? AND revoked_at IS NULL AND redeemed_at IS NOT NULL LIMIT 1`,
      sessionId
    ).toArray()[0];
    if (sameSession) return this.mapPackCredit(sameSession);

    const claimed = this.sql.exec<{
      order_key: string;
      customer_id: string | null;
      granted_at: number;
      bound_fingerprint: string | null;
      redeemed_at: number | null;
      revoked_at: number | null;
      session_id: string | null;
    }>(
      `UPDATE pack_credits
       SET redeemed_at = ?, session_id = ?
       WHERE order_key = (
         SELECT order_key FROM pack_credits
         WHERE revoked_at IS NULL AND redeemed_at IS NULL
         ORDER BY granted_at ASC LIMIT 1
       )
       RETURNING *`,
      redeemedAt,
      sessionId
    ).toArray()[0];
    return claimed ? this.mapPackCredit(claimed) : null;
  }

  /**
   * Checks & records statement reconciliation usage.
   * - Built-in Demo dataset (`isDemo: true`) and re-runs of an already reconciled statement fingerprint are always permitted.
   * - On FREE plan, the 1st distinct custom vendor statement is free with zero signup; a 2nd distinct custom statement returns allowed=false (402).
   */
  checkAndRecordStatementUsage(options: {
    workspaceId: string;
    statementFingerprint: string;
    isDemo: boolean;
    licensed?: boolean;
    nowIso?: string;
  }): { allowed: boolean; entitlement: WorkspaceEntitlement } {
    const nowIso = options.nowIso ?? new Date().toISOString();
    const row = this.ensureMetaRow(options.workspaceId, nowIso);
    const plan: WorkspacePlan = row.plan === "PRO" ? "PRO" : "FREE";

    if (options.licensed) {
      return { allowed: true, entitlement: { ...this.getEntitlement(options.workspaceId, nowIso), plan: "PRO", canRunNewStatement: true } };
    }
    if (options.isDemo || plan === "PRO") {
      return { allowed: true, entitlement: this.getEntitlement(options.workspaceId, nowIso) };
    }

    let seen: string[] = [];
    try {
      seen = JSON.parse(row.statement_fingerprints_json) as string[];
    } catch {
      seen = [];
    }

    if (seen.includes(options.statementFingerprint)) {
      return { allowed: true, entitlement: this.getEntitlement(options.workspaceId, nowIso) };
    }

    if (Number(row.free_recons_used) >= 1) {
      if (this.bindPackCreditForFingerprint(options.statementFingerprint)) {
        return { allowed: true, entitlement: this.getEntitlement(options.workspaceId, nowIso) };
      }
      return { allowed: false, entitlement: this.getEntitlement(options.workspaceId, nowIso) };
    }

    const updatedSeen = [...seen, options.statementFingerprint].slice(-25);
    this.sql.exec(
      `UPDATE workspace_meta
       SET free_recons_used = free_recons_used + 1,
           statement_fingerprints_json = ?,
           updated_at = ?
       WHERE workspace_id = ?`,
      JSON.stringify(updatedSeen),
      nowIso,
      options.workspaceId
    );

    return { allowed: true, entitlement: this.getEntitlement(options.workspaceId, nowIso) };
  }

  /**
   * Enforces hard monthly AI token cap per workspace.
   */
  canConsumeAiTokens(workspaceId: string, estimatedTokens = 1000): boolean {
    const ent = this.getEntitlement(workspaceId);
    return ent.monthlyAiTokensUsed + estimatedTokens <= ent.monthlyAiTokenCap;
  }

  recordAiTokensUsed(workspaceId: string, tokensUsed: number): WorkspaceEntitlement {
    const nowIso = new Date().toISOString();
    this.ensureMetaRow(workspaceId, nowIso);
    const safeDelta = Math.max(0, Math.trunc(tokensUsed));
    if (safeDelta > 0) {
      this.sql.exec(
        `UPDATE workspace_meta
         SET monthly_ai_tokens_used = monthly_ai_tokens_used + ?, updated_at = ?
         WHERE workspace_id = ?`,
        safeDelta,
        nowIso,
        workspaceId
      );
    }
    return this.getEntitlement(workspaceId, nowIso);
  }

  private savePolarState(state: PolarState) {
    this.sql.exec("INSERT OR REPLACE INTO polar_state (id, state) VALUES (1, ?)", JSON.stringify(state));
  }

  getPolarState(): PolarState | null {
    const row = this.sql.exec<{ state: string }>("SELECT state FROM polar_state WHERE id = 1").toArray()[0];
    return row ? JSON.parse(row.state) : null;
  }

  applyBillingWebhook(options: {
    polar?: PolarState;
    eventId: string;
    provider: "polar" | "dodo";
    eventType: string;
    workspaceId: string;
    customerId?: string;
  }): { duplicate: boolean; entitlement: WorkspaceEntitlement } {
    const nowIso = new Date().toISOString();
    this.ensureMetaRow(options.workspaceId, nowIso);

    const existingEvent = this.sql
      .exec<{ event_id: string }>(
        "SELECT event_id FROM billing_events WHERE event_id = ?",
        options.eventId
      )
      .toArray();
    const current = this.getPolarState();
    // A routine subscription edit cannot reverse a full refund or revocation.
    const blockedUpdate = current?.blocked && ["subscription.updated", "subscription.canceled",
      "subscription.uncanceled", "subscription.past_due", "subscription.expired"].includes(options.eventType);
    if (existingEvent.length > 0 || blockedUpdate || (options.polar && current &&
        (options.polar.occurred < current.occurred ||
         (options.polar.occurred === current.occurred && !current.active && options.polar.active)))) {
      return { duplicate: true, entitlement: this.getEntitlement(options.workspaceId, nowIso) };
    }

    this.sql.exec(
      `INSERT INTO billing_events (event_id, provider, event_type, workspace_id, processed_at)
       VALUES (?, ?, ?, ?, ?)`,
      options.eventId,
      options.provider,
      options.eventType,
      options.workspaceId,
      nowIso
    );

    if (options.polar) {
      const state = { ...options.polar };
      if (current?.licenseExpires && current.customerId === state.customerId && options.eventType !== "license_key.granted") {
        state.licenseExpires = current.licenseExpires;
        state.expires = Math.min(state.expires, state.licenseExpires);
      }
      this.savePolarState(state);
    }
    const lowerType = options.eventType.toLowerCase();
    const isCancellation = options.provider === "polar" ? options.polar?.active === false :
      /revoked|cancelled|canceled|expired|refunded/.test(lowerType);
    const isUpgrade = options.provider === "polar" ? options.polar?.active === true :
      !isCancellation && /active|created|updated|paid|succeeded|subscription|order/.test(lowerType);
    if (options.provider === "dodo" && (isUpgrade || isCancellation)) {
      this.sql.exec("DELETE FROM polar_state");
    }

    if (isUpgrade) {
      const proTokenCap = 500_000;
      const customerCol =
        options.provider === "polar" ? "polar_customer_id" : "dodo_customer_id";
      this.sql.exec(
        `UPDATE workspace_meta
         SET plan = 'PRO',
             monthly_ai_token_cap = ?,
             ${customerCol} = COALESCE(?, ${customerCol}),
             updated_at = ?
         WHERE workspace_id = ?`,
        proTokenCap,
        options.customerId ?? null,
        nowIso,
        options.workspaceId
      );
    } else if (isCancellation) {
      this.sql.exec(
        `UPDATE workspace_meta
         SET plan = 'FREE',
             monthly_ai_token_cap = ?,
             updated_at = ?
         WHERE workspace_id = ?`,
        this.defaultMonthlyTokenCap,
        nowIso,
        options.workspaceId
      );
    }

    return { duplicate: false, entitlement: this.getEntitlement(options.workspaceId, nowIso) };
  }

  listVendorRules(): VendorRule[] {
    const rows = this.sql
      .exec<{
        id: string;
        vendor_key: string;
        vendor_name: string;
        max_write_off_cents: number;
        write_off_account: string;
        cutoff_ignore_days: number;
        fx_tolerance_bps: number;
        notes: string;
        created_at: string;
        updated_at: string;
      }>("SELECT * FROM vendor_rules ORDER BY updated_at DESC")
      .toArray();

    return rows.map((r) => ({
      id: r.id,
      vendorKey: r.vendor_key,
      vendorName: r.vendor_name,
      maxWriteOffCents: Number(r.max_write_off_cents),
      writeOffAccount: r.write_off_account,
      cutoffIgnoreDays: Number(r.cutoff_ignore_days),
      fxToleranceBps: Number(r.fx_tolerance_bps),
      notes: r.notes,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  findVendorRule(vendorName: string): VendorRule | undefined {
    const targetKey = normalizeVendorKey(vendorName);
    const rules = this.listVendorRules();
    // Exact normalized vendor key equality (prevents Alpha inheriting Alpha Logistics' policy!)
    return rules.find((r) => r.vendorKey === targetKey);
  }

  upsertVendorRule(patch: LearnedRulePatch): VendorRule {
    const nowIso = new Date().toISOString();
    const vendorKey = normalizeVendorKey(patch.vendorName);
    const existing = this.findVendorRule(patch.vendorName);

    if (existing) {
      const updated: VendorRule = {
        ...existing,
        vendorName: patch.vendorName || existing.vendorName,
        maxWriteOffCents:
          patch.maxWriteOffCents !== undefined
            ? Math.max(0, Math.trunc(patch.maxWriteOffCents))
            : existing.maxWriteOffCents,
        writeOffAccount: patch.writeOffAccount ?? existing.writeOffAccount,
        cutoffIgnoreDays:
          patch.cutoffIgnoreDays !== undefined
            ? Math.max(0, Math.trunc(patch.cutoffIgnoreDays))
            : existing.cutoffIgnoreDays,
        fxToleranceBps:
          patch.fxToleranceBps !== undefined
            ? Math.max(0, Math.trunc(patch.fxToleranceBps))
            : existing.fxToleranceBps,
        notes: patch.notes ?? existing.notes,
        updatedAt: nowIso,
      };

      this.sql.exec(
        `UPDATE vendor_rules
         SET vendor_name = ?, max_write_off_cents = ?, write_off_account = ?,
             cutoff_ignore_days = ?, fx_tolerance_bps = ?, notes = ?, updated_at = ?
         WHERE id = ?`,
        updated.vendorName,
        updated.maxWriteOffCents,
        updated.writeOffAccount,
        updated.cutoffIgnoreDays,
        updated.fxToleranceBps,
        updated.notes,
        updated.updatedAt,
        existing.id
      );

      return updated;
    }

    const created: VendorRule = {
      id: generateSecureHexToken("rule", 8),
      vendorKey,
      vendorName: patch.vendorName,
      maxWriteOffCents: Math.max(0, Math.trunc(patch.maxWriteOffCents ?? 0)),
      writeOffAccount: patch.writeOffAccount || "Bank Charges",
      cutoffIgnoreDays: Math.max(0, Math.trunc(patch.cutoffIgnoreDays ?? 0)),
      fxToleranceBps: Math.max(0, Math.trunc(patch.fxToleranceBps ?? 0)),
      notes: patch.notes ?? "",
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    this.sql.exec(
      `INSERT INTO vendor_rules (
        id, vendor_key, vendor_name, max_write_off_cents, write_off_account,
        cutoff_ignore_days, fx_tolerance_bps, notes, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      created.id,
      created.vendorKey,
      created.vendorName,
      created.maxWriteOffCents,
      created.writeOffAccount,
      created.cutoffIgnoreDays,
      created.fxToleranceBps,
      created.notes,
      created.createdAt,
      created.updatedAt
    );

    return created;
  }

  deleteVendorRule(ruleId: string): boolean {
    this.sql.exec("DELETE FROM vendor_rules WHERE id = ?", ruleId);
    return true;
  }

  saveSession(session: StoredReconSession): StoredReconSession {
    this.sql.exec(
      `INSERT INTO recon_sessions (
        id, vendor_name, currency, statement_cutoff_date, detected_ledger_format,
        statement_opening_cents, ledger_opening_cents, statement_json, ledger_json,
        result_json, is_demo, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        vendor_name = excluded.vendor_name,
        currency = excluded.currency,
        statement_cutoff_date = excluded.statement_cutoff_date,
        detected_ledger_format = excluded.detected_ledger_format,
        statement_opening_cents = excluded.statement_opening_cents,
        ledger_opening_cents = excluded.ledger_opening_cents,
        statement_json = excluded.statement_json,
        ledger_json = excluded.ledger_json,
        result_json = excluded.result_json,
        is_demo = excluded.is_demo,
        updated_at = excluded.updated_at`,
      session.id,
      session.vendorName,
      session.currency,
      session.statementCutoffDate,
      session.detectedLedgerFormat,
      session.statementOpeningCents,
      session.ledgerOpeningCents,
      JSON.stringify(session.statementLines),
      JSON.stringify(session.ledgerLines),
      JSON.stringify(session.result),
      session.isDemo ? 1 : 0,
      session.createdAt,
      session.updatedAt
    );
    this.sql.exec(
      `INSERT INTO session_meta (
        session_id, revision, source_fingerprint, cutoff_provenance, source_verification_json, overrides_json
      ) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        revision = excluded.revision,
        source_fingerprint = excluded.source_fingerprint,
        cutoff_provenance = excluded.cutoff_provenance,
        source_verification_json = excluded.source_verification_json,
        overrides_json = excluded.overrides_json`,
      session.id,
      session.revision ?? 1,
      session.sourceFingerprint ?? "",
      session.cutoffProvenance ?? session.result.cutoffProvenance ?? "PROVISIONAL",
      session.sourceVerification ? JSON.stringify(session.sourceVerification) : null,
      JSON.stringify(session.overrides ?? session.result.overrides ?? [])
    );
    return session;
  }

  getSession(sessionId: string): StoredReconSession | null {
    const rows = this.sql
      .exec<{
        id: string;
        vendor_name: string;
        currency: string;
        statement_cutoff_date: string;
        detected_ledger_format: string;
        statement_opening_cents: number;
        ledger_opening_cents: number;
        statement_json: string;
        ledger_json: string;
        result_json: string;
        is_demo: number;
        created_at: string;
        updated_at: string;
      }>("SELECT * FROM recon_sessions WHERE id = ?", sessionId)
      .toArray();

    if (rows.length === 0) return null;
    const r = rows[0];
    const meta = this.sql
      .exec<{
        revision: number;
        source_fingerprint: string;
        cutoff_provenance: string;
        source_verification_json: string | null;
        overrides_json: string;
      }>("SELECT * FROM session_meta WHERE session_id = ?", sessionId)
      .toArray()[0];

    const result = JSON.parse(r.result_json) as ReconciliationResult;
    const overrides = meta ? (JSON.parse(meta.overrides_json) as ReconciliationOverride[]) : (result.overrides ?? []);
    const sourceVerification = meta?.source_verification_json
      ? (JSON.parse(meta.source_verification_json) as SourceVerification)
      : result.sourceVerification;

    return {
      id: r.id,
      vendorName: r.vendor_name,
      currency: r.currency,
      statementCutoffDate: r.statement_cutoff_date,
      cutoffProvenance: (meta?.cutoff_provenance as CutoffProvenance) ?? result.cutoffProvenance ?? "PROVISIONAL",
      detectedLedgerFormat: r.detected_ledger_format as LedgerSourceFormat,
      statementOpeningCents: Number(r.statement_opening_cents),
      ledgerOpeningCents: Number(r.ledger_opening_cents),
      statementLines: JSON.parse(r.statement_json) as SupplierStatementLine[],
      ledgerLines: JSON.parse(r.ledger_json) as ApLedgerLine[],
      result,
      revision: meta ? Number(meta.revision) : 1,
      sourceFingerprint: meta?.source_fingerprint || undefined,
      sourceVerification,
      overrides,
      isDemo: Number(r.is_demo) === 1,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  getAuthTokenHash(workspaceId: string): string | null {
    const row = this.sql
      .exec<{ auth_token_hash: string }>(
        "SELECT auth_token_hash FROM workspace_auth WHERE workspace_id = ?",
        workspaceId
      )
      .toArray()[0];
    return row?.auth_token_hash ?? null;
  }

  isPopulatedWorkspace(workspaceId: string): boolean {
    const meta = this.sql
      .exec<{ free_recons_used: number; plan: string }>(
        "SELECT free_recons_used, plan FROM workspace_meta WHERE workspace_id = ?",
        workspaceId
      )
      .toArray()[0];
    if (meta && (Number(meta.free_recons_used) > 0 || meta.plan === "PRO")) return true;
    const sessCnt = this.sql.exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM recon_sessions").toArray()[0]?.cnt ?? 0;
    if (Number(sessCnt) > 0) return true;
    const ruleCnt = this.sql.exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM vendor_rules").toArray()[0]?.cnt ?? 0;
    if (Number(ruleCnt) > 0) return true;
    const creditCnt = this.sql.exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM pack_credits").toArray()[0]?.cnt ?? 0;
    if (Number(creditCnt) > 0) return true;
    const impCnt = this.sql.exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM source_imports").toArray()[0]?.cnt ?? 0;
    if (Number(impCnt) > 0) return true;
    const aiCnt = this.sql.exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM ai_reservations").toArray()[0]?.cnt ?? 0;
    return Number(aiCnt) > 0;
  }

  claimWorkspaceAuth(
    workspaceId: string,
    tokenHash: string
  ): { ok: true } | { ok: false; reason: "ALREADY_CLAIMED" | "POPULATED_UNCLAIMED" } {
    const existing = this.getAuthTokenHash(workspaceId);
    if (existing) {
      return { ok: false, reason: "ALREADY_CLAIMED" };
    }
    if (this.isPopulatedWorkspace(workspaceId)) {
      return { ok: false, reason: "POPULATED_UNCLAIMED" };
    }
    this.sql.exec(
      "INSERT INTO workspace_auth (workspace_id, auth_token_hash, created_at) VALUES (?, ?, ?)",
      workspaceId,
      tokenHash,
      new Date().toISOString()
    );
    return { ok: true };
  }

  saveSourceImport(rec: StoredSourceImport): StoredSourceImport {
    this.sql.exec(
      `INSERT OR REPLACE INTO source_imports (
        import_id, workspace_id, opening_balance_cents, extracted_closing_cents,
        extracted_cutoff_date, lines_fingerprint, has_incomplete_warnings, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      rec.importId,
      rec.workspaceId,
      rec.openingBalanceCents,
      rec.extractedClosingBalanceCents ?? null,
      rec.extractedCutoffDate ?? null,
      rec.linesFingerprint,
      rec.hasIncompleteWarnings ? 1 : 0,
      rec.createdAt
    );
    return rec;
  }

  getSourceImport(importId: string): StoredSourceImport | null {
    const r = this.sql
      .exec<{
        import_id: string;
        workspace_id: string;
        opening_balance_cents: number;
        extracted_closing_cents: number | null;
        extracted_cutoff_date: string | null;
        lines_fingerprint: string;
        has_incomplete_warnings: number;
        created_at: string;
      }>("SELECT * FROM source_imports WHERE import_id = ?", importId)
      .toArray()[0];
    if (!r) return null;
    return {
      importId: r.import_id,
      workspaceId: r.workspace_id,
      openingBalanceCents: Number(r.opening_balance_cents),
      extractedClosingBalanceCents: r.extracted_closing_cents == null ? undefined : Number(r.extracted_closing_cents),
      extractedCutoffDate: r.extracted_cutoff_date ?? undefined,
      linesFingerprint: r.lines_fingerprint,
      hasIncompleteWarnings: Number(r.has_incomplete_warnings) === 1,
      createdAt: r.created_at,
    };
  }

  createPendingAction(action: PendingAction): PendingAction {
    this.sql.exec(
      `INSERT INTO pending_actions (
        action_id, workspace_id, session_id, expected_revision, action_type,
        payload_json, payload_hash, preview_summary, proposed_by, expires_at, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      action.actionId,
      action.workspaceId,
      action.sessionId,
      action.expectedRevision,
      action.actionType,
      JSON.stringify(action.payload),
      action.payloadHash,
      action.previewSummary,
      action.proposedBy,
      action.expiresAt,
      action.status,
      action.createdAt
    );
    return action;
  }

  getPendingAction(actionId: string): PendingAction | null {
    const r = this.sql
      .exec<{
        action_id: string;
        workspace_id: string;
        session_id: string;
        expected_revision: number;
        action_type: string;
        payload_json: string;
        payload_hash: string;
        preview_summary: string;
        proposed_by: string;
        expires_at: number;
        status: string;
        created_at: string;
      }>("SELECT * FROM pending_actions WHERE action_id = ?", actionId)
      .toArray()[0];
    if (!r) return null;
    return {
      actionId: r.action_id,
      workspaceId: r.workspace_id,
      sessionId: r.session_id,
      expectedRevision: Number(r.expected_revision),
      actionType: r.action_type as PendingAction["actionType"],
      payload: JSON.parse(r.payload_json) as Record<string, PendingActionPayloadValue>,
      payloadHash: r.payload_hash,
      previewSummary: r.preview_summary,
      proposedBy: r.proposed_by as PendingAction["proposedBy"],
      expiresAt: Number(r.expires_at),
      status: r.status as PendingAction["status"],
      createdAt: r.created_at,
    };
  }

  listPendingActions(sessionId: string, nowMs = Date.now()): PendingAction[] {
    const rows = this.sql
      .exec<{
        action_id: string;
        workspace_id: string;
        session_id: string;
        expected_revision: number;
        action_type: string;
        payload_json: string;
        payload_hash: string;
        preview_summary: string;
        proposed_by: string;
        expires_at: number;
        status: string;
        created_at: string;
      }>("SELECT * FROM pending_actions WHERE session_id = ? AND status = 'PENDING' AND expires_at > ? ORDER BY created_at DESC", sessionId, nowMs)
      .toArray();
    return rows.map((r) => ({
      actionId: r.action_id,
      workspaceId: r.workspace_id,
      sessionId: r.session_id,
      expectedRevision: Number(r.expected_revision),
      actionType: r.action_type as PendingAction["actionType"],
      payload: JSON.parse(r.payload_json) as Record<string, PendingActionPayloadValue>,
      payloadHash: r.payload_hash,
      previewSummary: r.preview_summary,
      proposedBy: r.proposed_by as PendingAction["proposedBy"],
      expiresAt: Number(r.expires_at),
      status: r.status as PendingAction["status"],
      createdAt: r.created_at,
    }));
  }

  updatePendingActionStatus(actionId: string, status: "CONFIRMED" | "CANCELLED"): boolean {
    const res = this.sql
      .exec<{ action_id: string }>(
        "UPDATE pending_actions SET status = ? WHERE action_id = ? AND status = 'PENDING' RETURNING action_id",
        status,
        actionId
      )
      .toArray();
    return res.length === 1;
  }

  appendAuditEvent(ev: AuditEvent): AuditEvent {
    this.sql.exec(
      `INSERT INTO audit_events (
        id, session_id, revision, actor, channel, action, affected_line_ids_json,
        before_cents, after_cents, account, policy_id, note, reversed_event_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ev.id,
      ev.sessionId,
      ev.revision,
      ev.actor,
      ev.channel,
      ev.action,
      JSON.stringify(ev.affectedLineIds),
      ev.beforeCents ?? null,
      ev.afterCents ?? null,
      ev.account ?? null,
      ev.policyId ?? null,
      ev.note,
      ev.reversedEventId ?? null,
      ev.createdAt
    );
    return ev;
  }

  listAuditEvents(sessionId: string): AuditEvent[] {
    const rows = this.sql
      .exec<{
        id: string;
        session_id: string;
        revision: number;
        actor: string;
        channel: string;
        action: string;
        affected_line_ids_json: string;
        before_cents: number | null;
        after_cents: number | null;
        account: string | null;
        policy_id: string | null;
        note: string;
        reversed_event_id: string | null;
        created_at: string;
      }>("SELECT * FROM audit_events WHERE session_id = ? ORDER BY revision ASC, created_at ASC", sessionId)
      .toArray();
    return rows.map((r) => ({
      id: r.id,
      sessionId: r.session_id,
      revision: Number(r.revision),
      actor: r.actor,
      channel: r.channel as AuditEvent["channel"],
      action: r.action,
      affectedLineIds: JSON.parse(r.affected_line_ids_json) as string[],
      beforeCents: r.before_cents == null ? undefined : Number(r.before_cents),
      afterCents: r.after_cents == null ? undefined : Number(r.after_cents),
      account: r.account ?? undefined,
      policyId: r.policy_id ?? undefined,
      note: r.note,
      reversedEventId: r.reversed_event_id ?? undefined,
      createdAt: r.created_at,
    }));
  }

  reserveAiTokens(
    workspaceId: string,
    maxTokens: number,
    ttlMs = 120_000,
    nowMs = Date.now()
  ): { ok: true; reservationId: string; remainingAfterReserve: number } | { ok: false; entitlement: WorkspaceEntitlement } {
    const nowIso = new Date(nowMs).toISOString();
    // getEntitlement() reaps expired reservations first (charging 100% provisionally) before reading updated usage.
    const ent = this.getEntitlement(workspaceId, nowIso);
    const activeRow = this.sql
      .exec<{ total: number }>(
        "SELECT COALESCE(SUM(reserved_tokens), 0) AS total FROM ai_reservations WHERE workspace_id = ? AND period_ym = ? AND status = 'ACTIVE'",
        workspaceId,
        ent.tokenPeriodYm
      )
      .toArray()[0];
    const activeReserved = Number(activeRow?.total ?? 0);
    const safeReq = Math.max(1, Math.trunc(maxTokens));
    if (ent.monthlyAiTokensUsed + activeReserved + safeReq > ent.monthlyAiTokenCap) {
      return { ok: false, entitlement: ent };
    }
    const reservationId = generateSecureHexToken("aires", 8);
    this.sql.exec(
      `INSERT INTO ai_reservations (id, workspace_id, period_ym, reserved_tokens, expires_at, status, created_at)
       VALUES (?, ?, ?, ?, ?, 'ACTIVE', ?)`,
      reservationId,
      workspaceId,
      ent.tokenPeriodYm,
      safeReq,
      nowMs + ttlMs,
      nowIso
    );
    return {
      ok: true,
      reservationId,
      remainingAfterReserve: ent.monthlyAiTokenCap - (ent.monthlyAiTokensUsed + activeReserved + safeReq),
    };
  }

  settleAiTokens(reservationId: string, workspaceId: string, actualTokens: number): WorkspaceEntitlement {
    const safeActual = Math.max(0, Math.trunc(actualTokens));
    const settledActive = this.sql
      .exec<{ reserved_tokens: number }>(
        "UPDATE ai_reservations SET status = 'SETTLED' WHERE id = ? AND status = 'ACTIVE' RETURNING reserved_tokens",
        reservationId
      )
      .toArray();
    if (settledActive.length === 1) {
      if (safeActual > 0) return this.recordAiTokensUsed(workspaceId, safeActual);
      return this.getEntitlement(workspaceId);
    }
    // Reconcile late settlement for an already-expired reservation idempotently against its 100% provisional charge.
    const settledExpired = this.sql
      .exec<{ reserved_tokens: number; period_ym: string }>(
        "UPDATE ai_reservations SET status = 'SETTLED' WHERE id = ? AND status = 'EXPIRED' RETURNING reserved_tokens, period_ym",
        reservationId
      )
      .toArray();
    if (settledExpired.length === 1) {
      const provisional = Math.max(0, Number(settledExpired[0].reserved_tokens));
      const delta = safeActual - provisional;
      if (delta !== 0) {
        const nowIso = new Date().toISOString();
        const row = this.ensureMetaRow(workspaceId, nowIso);
        if (row.token_period_ym === settledExpired[0].period_ym) {
          const nextUsed = Math.max(0, Number(row.monthly_ai_tokens_used) + delta);
          this.sql.exec(
            "UPDATE workspace_meta SET monthly_ai_tokens_used = ?, updated_at = ? WHERE workspace_id = ?",
            nextUsed,
            nowIso,
            workspaceId
          );
        } else if (delta > 0) {
          this.recordAiTokensUsed(workspaceId, delta);
        }
      }
    }
    return this.getEntitlement(workspaceId);
  }

  getIdempotencyReceipt<T = unknown>(idemKey: string): T | null {
    const row = this.sql
      .exec<{ result_json: string }>("SELECT result_json FROM idempotency_receipts WHERE idem_key = ?", idemKey)
      .toArray()[0];
    return row ? (JSON.parse(row.result_json) as T) : null;
  }

  saveIdempotencyReceipt(idemKey: string, result: unknown): void {
    this.sql.exec(
      "INSERT OR IGNORE INTO idempotency_receipts (idem_key, result_json, created_at) VALUES (?, ?, ?)",
      idemKey,
      JSON.stringify(result),
      new Date().toISOString()
    );
  }

  getDisputeLinkByIdemKey(idemKey: string): string | null {
    const row = this.sql
      .exec<{ share_token: string }>("SELECT share_token FROM dispute_links WHERE idem_key = ?", idemKey)
      .toArray()[0];
    return row?.share_token ?? null;
  }

  saveDisputeLink(idemKey: string, shareToken: string): void {
    this.sql.exec(
      "INSERT OR IGNORE INTO dispute_links (idem_key, share_token, created_at) VALUES (?, ?, ?)",
      idemKey,
      shareToken,
      new Date().toISOString()
    );
  }

  saveDisputePacket(packet: DisputePacket): DisputePacket {
    // Preserve existing append-only supplier_responses when republishing the same shareToken!
    const existing = this.getDisputePacket(packet.shareToken);
    const mergedResponses =
      existing && existing.supplierResponses.length > packet.supplierResponses.length
        ? existing.supplierResponses
        : packet.supplierResponses;
    const mergedPacket: DisputePacket = {
      ...packet,
      supplierResponses: mergedResponses,
    };
    this.sql.exec(
      `INSERT INTO dispute_packets (
        share_token, workspace_id, session_id, vendor_name, company_name,
        currency, packet_json, supplier_responses_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(share_token) DO UPDATE SET
        packet_json = excluded.packet_json,
        supplier_responses_json = excluded.supplier_responses_json,
        updated_at = excluded.updated_at`,
      mergedPacket.shareToken,
      mergedPacket.workspaceId,
      mergedPacket.sessionId ?? null,
      mergedPacket.vendorName,
      mergedPacket.companyName,
      mergedPacket.currency,
      JSON.stringify(mergedPacket),
      JSON.stringify(mergedPacket.supplierResponses),
      mergedPacket.createdAt,
      mergedPacket.updatedAt
    );
    return mergedPacket;
  }

  getDisputePacket(shareToken: string): DisputePacket | null {
    const rows = this.sql
      .exec<{
        packet_json: string;
        supplier_responses_json: string;
        updated_at: string;
      }>("SELECT packet_json, supplier_responses_json, updated_at FROM dispute_packets WHERE share_token = ?", shareToken)
      .toArray();

    if (rows.length === 0) return null;
    const base = JSON.parse(rows[0].packet_json) as DisputePacket;
    const responses = JSON.parse(rows[0].supplier_responses_json) as SupplierResponseNote[];
    return {
      ...base,
      supplierResponses: responses,
      updatedAt: rows[0].updated_at,
    };
  }

  addSupplierResponse(
    shareToken: string,
    input: {
      authorName: string;
      statusTag: SupplierResponseNote["statusTag"];
      message: string;
    }
  ): DisputePacket | null {
    const packet = this.getDisputePacket(shareToken);
    if (!packet) return null;

    const nowIso = new Date().toISOString();
    const note: SupplierResponseNote = {
      id: generateSecureHexToken("resp", 6),
      authorName: input.authorName.trim().slice(0, 80) || "Supplier AR Desk",
      statusTag: input.statusTag,
      message: input.message.trim().slice(0, 600),
      createdAt: nowIso,
    };

    const updated: DisputePacket = {
      ...packet,
      supplierResponses: [...packet.supplierResponses, note],
      updatedAt: nowIso,
    };

    return this.saveDisputePacket(updated);
  }
}

export function buildDisputePacketFromResult(options: {
  shareToken: string;
  workspaceId: string;
  sessionId?: string;
  companyName: string;
  contactEmail?: string;
  result: ReconciliationResult;
}): DisputePacket {
  const { result } = options;
  const nowIso = new Date().toISOString();

  const missingInvoices: DisputeLineItem[] = result.unmatched
    .filter((u) => u.kind === "MISSING_IN_LEDGER")
    .map((u) => ({
      reference: u.line.reference,
      date: u.line.date,
      amountCents: u.line.amountCents,
      description: u.line.description,
      note: "Missing in our AP ledger — please send PDF tax invoice copy so we can approve and schedule payment.",
    }));

  const duplicateCharges: DisputeLineItem[] = result.unmatched
    .filter((u) => u.kind === "DUPLICATE_SUPPLIER_CHARGE")
    .map((u) => ({
      reference: u.line.reference,
      date: u.line.date,
      amountCents: u.line.amountCents,
      description: u.line.description,
      note: "Billed twice on this statement — please remove duplicate charge or confirm offsetting credit note.",
    }));

  const unappliedCredits: DisputeLineItem[] = result.unmatched
    .filter((u) => u.kind === "UNAPPLIED_CREDIT_NOTE")
    .map((u) => ({
      reference: u.line.reference,
      date: u.line.date,
      amountCents: u.line.amountCents,
      description: u.line.description,
      note: "Unapplied credit note reflected on statement — being applied against our upcoming payment run.",
    }));

  const paymentsInTransit: DisputeLineItem[] = result.unmatched
    .filter((u) => u.kind === "PAYMENT_IN_TRANSIT" && !u.excludedByOverride)
    .map((u) => ({
      reference: u.line.reference,
      date: u.line.date,
      amountCents: u.line.amountCents,
      description: u.line.description,
      note: "Payment recorded in our AP ledger prior to statement cutoff — please confirm receipt and allocation.",
    }));

  const amountVariances: DisputeVarianceItem[] = result.matches
    .filter((m) => m.varianceCents !== 0)
    .map((m) => ({
      reference: m.statementLines[0]?.reference || m.ledgerLines[0]?.reference || m.id,
      date: m.statementLines[0]?.date || m.ledgerLines[0]?.date || result.statementCutoffDate,
      statementCents: Math.abs(m.statementNetCents),
      ledgerCents: Math.abs(m.ledgerNetCents),
      varianceCents: m.varianceCents,
      discrepancyKind: m.discrepancyKind,
      // Exclude private internal GL accounts & approval notes from supplier-visible dispute packet
      explanation: `Matched reference variance of ${Math.abs(m.varianceCents) / 100} (${m.discrepancyKind}).`,
    }));

  return {
    shareToken: options.shareToken,
    workspaceId: options.workspaceId,
    sessionId: options.sessionId,
    vendorName: result.vendorName,
    companyName: options.companyName.trim() || "Accounts Payable Team",
    contactEmail: options.contactEmail?.trim() || undefined,
    currency: result.currency,
    statementCutoffDate: result.statementCutoffDate,
    statementClosingCents: result.balanceProof.statementClosingCents,
    ledgerClosingCents: result.balanceProof.ledgerClosingCents,
    netGapCents: result.balanceProof.targetGapCents,
    missingInvoices,
    duplicateCharges,
    unappliedCredits,
    paymentsInTransit,
    amountVariances,
    balanceProof: result.balanceProof,
    supplierResponses: [],
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

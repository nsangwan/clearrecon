import { monthlyFallback, type PolarState } from "../polar";
import { normalizeVendorKey, type LearnedRulePatch } from "../ai/copilot";
import type {
  ApLedgerLine,
  BalanceProof,
  DiscrepancyKind,
  LedgerSourceFormat,
  ReconciliationResult,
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
  detectedLedgerFormat: LedgerSourceFormat;
  statementOpeningCents: number;
  ledgerOpeningCents: number;
  statementLines: SupplierStatementLine[];
  ledgerLines: ApLedgerLine[];
  result: ReconciliationResult;
  isDemo: boolean;
  createdAt: string;
  updatedAt: string;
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

  getEntitlement(workspaceId: string, nowIso = new Date().toISOString()): WorkspaceEntitlement {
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
    return rules.find(
      (r) =>
        r.vendorKey === targetKey ||
        targetKey.includes(r.vendorKey) ||
        r.vendorKey.includes(targetKey)
    );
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
    return {
      id: r.id,
      vendorName: r.vendor_name,
      currency: r.currency,
      statementCutoffDate: r.statement_cutoff_date,
      detectedLedgerFormat: r.detected_ledger_format as LedgerSourceFormat,
      statementOpeningCents: Number(r.statement_opening_cents),
      ledgerOpeningCents: Number(r.ledger_opening_cents),
      statementLines: JSON.parse(r.statement_json) as SupplierStatementLine[],
      ledgerLines: JSON.parse(r.ledger_json) as ApLedgerLine[],
      result: JSON.parse(r.result_json) as ReconciliationResult,
      isDemo: Number(r.is_demo) === 1,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  saveDisputePacket(packet: DisputePacket): DisputePacket {
    this.sql.exec(
      `INSERT INTO dispute_packets (
        share_token, workspace_id, session_id, vendor_name, company_name,
        currency, packet_json, supplier_responses_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(share_token) DO UPDATE SET
        packet_json = excluded.packet_json,
        supplier_responses_json = excluded.supplier_responses_json,
        updated_at = excluded.updated_at`,
      packet.shareToken,
      packet.workspaceId,
      packet.sessionId ?? null,
      packet.vendorName,
      packet.companyName,
      packet.currency,
      JSON.stringify(packet),
      JSON.stringify(packet.supplierResponses),
      packet.createdAt,
      packet.updatedAt
    );
    return packet;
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
    .filter((u) => u.kind === "PAYMENT_IN_TRANSIT")
    .map((u) => ({
      reference: u.line.reference,
      date: u.line.date,
      amountCents: u.line.amountCents,
      description: u.line.description,
      note: "Remittance already dispatched from our bank account prior to month-end — please apply upon receipt.",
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
      explanation: m.explanation,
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

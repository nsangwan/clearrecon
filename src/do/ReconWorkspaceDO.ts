import { OPS_APP, sendPolarPaid } from "../opsTelemetry";
import { DurableObject } from "cloudflare:workers";
import {
  generateCopilotResponse,
  LEGACY_COPILOT_RESERVATION_TOKENS,
  parseVendorRuleIntent,
  type LearnedRulePatch,
} from "../ai/copilot";
import { computeCanonicalMatchKey, stableShortHash } from "../engine/normalize";
import {
  canonicalizeLedgerLines,
  canonicalizeStatementLines,
  reconcileStatementVsLedger,
} from "../engine/reconcile";
import type {
  ApLedgerLine,
  AuditEvent,
  CutoffProvenance,
  LedgerSourceFormat,
  PendingAction,
  PendingActionPayloadValue,
  ReconciliationOverride,
  ReconciliationResult,
  SourceVerification,
  SupplierStatementLine,
  VendorRule,
} from "../engine/types";
import {
  buildDisputePacketFromResult,
  generateSecureHexToken,
  WorkspaceStore,
  type DisputePacket,
  type PackCredit,
  type StoredReconSession,
  type StoredSourceImport,
  type SupplierResponseNote,
  type WorkspaceEntitlement,
} from "./workspaceStore";

export interface ReconcileRpcRequest {
  workspaceId: string;
  sessionId?: string;
  vendorName: string;
  currency?: string;
  statementCutoffDate?: string;
  cutoffProvenance?: CutoffProvenance;
  statementOpeningCents?: number;
  ledgerOpeningCents?: number;
  detectedLedgerFormat?: LedgerSourceFormat;
  sourceVerification?: SourceVerification;
  statementLines: SupplierStatementLine[];
  ledgerLines: ApLedgerLine[];
  statementFingerprint: string;
  sourceFingerprint?: string;
  isDemo?: boolean;
  licensed?: boolean;
  warnings?: string[];
}

export type ReconcileRpcResponse =
  | {
      ok: true;
      sessionId: string;
      revision: number;
      result: ReconciliationResult;
      entitlement: WorkspaceEntitlement;
      vendorRules: VendorRule[];
    }
  | {
      ok: false;
      code: "PAYWALL_UPGRADE_REQUIRED";
      message: string;
      entitlement: WorkspaceEntitlement;
    };

export interface ChatSteerRpcRequest {
  workspaceId: string;
  sessionId: string;
  message: string;
}

export interface ChatSteerRpcResponse {
  ok: boolean;
  error?: string;
  reply: string;
  revision?: number;
  learnedRule?: VendorRule;
  updatedResult?: ReconciliationResult;
  entitlement: WorkspaceEntitlement;
  vendorRules: VendorRule[];
  tokensUsed: number;
  usedWorkersAi: boolean;
}

export class ReconWorkspaceDO extends DurableObject<Env> {
  private readonly store: WorkspaceStore;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const defaultCap = Number.parseInt(env.DEFAULT_MONTHLY_AI_TOKEN_CAP || "75000", 10) || 75_000;
    this.store = new WorkspaceStore(this.ctx.storage.sql, defaultCap);
    ctx.blockConcurrencyWhile(async () => {
      this.store.initSchema();
    });
  }

  // Only telemetry:polar uses this queue. A null due time is a delivered receipt.
  private initPaidOrders() {
    const { sql } = this.ctx.storage;
    sql.exec(`CREATE TABLE IF NOT EXISTS paid_orders (
      order_key TEXT PRIMARY KEY, due INTEGER, failures INTEGER NOT NULL DEFAULT 0
    )`);
    sql.exec("CREATE INDEX IF NOT EXISTS paid_due ON paid_orders(due) WHERE due IS NOT NULL");
    // Legacy rows have no payment evidence. Keep delivered keys for replay protection.
    sql.exec(`CREATE TABLE IF NOT EXISTS paid_evidence (
      digest TEXT PRIMARY KEY, cents INTEGER NOT NULL
    )`);
  }

  async enqueuePaidOrder({ orderId, totalAmountCents }: { orderId: string; totalAmountCents: number }): Promise<boolean> {
    if (!orderId?.trim() || !Number.isSafeInteger(totalAmountCents) || totalAmountCents <= 0) return false;
    const storage = this.ctx.storage;
    this.initPaidOrders();
    const legacyKey = "order:" + orderId;
    // Preserve the original Ops idempotency key without persisting new raw IDs.
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(OPS_APP + ":polar:" + legacyKey));
    const key = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
    const now = Date.now();
    const alarm = await storage.getAlarm();
    // Schedule before persisting so a crash cannot strand a pending receipt.
    const scheduling = alarm === null || alarm > now ? storage.setAlarm(now) : undefined;
    // Honor receipts recorded by the previous Worker as well.
    const inserted = storage.sql.exec(
      `INSERT INTO paid_orders (order_key, due)
       SELECT ?, ? WHERE NOT EXISTS (SELECT 1 FROM billing_events WHERE event_id = ?)
         AND NOT EXISTS (SELECT 1 FROM paid_orders WHERE order_key = ? AND due IS NULL)
       ON CONFLICT(order_key) DO NOTHING RETURNING order_key`,
      key, now, legacyKey, legacyKey
    ).toArray().length === 1;
    if (inserted) storage.sql.exec("INSERT INTO paid_evidence VALUES (?, ?)", key, totalAmountCents);
    await scheduling;
    return inserted;
  }

  async alarm(): Promise<void> {
    const storage = this.ctx.storage;
    this.initPaidOrders();
    const pending = storage.sql.exec<{ order_key: string; failures: number; cents: number | null }>(
      `SELECT order_key, failures, cents FROM paid_orders LEFT JOIN paid_evidence ON digest = order_key
       WHERE due <= ? ORDER BY due LIMIT 6`,
      Date.now()
    ).toArray().filter((row): row is typeof row & { cents: number } => {
      if (/^[0-9a-f]{64}$/.test(row.order_key) && row.cents != null &&
          Number.isSafeInteger(row.cents) && row.cents > 0) return true;
      storage.sql.exec("DELETE FROM paid_orders WHERE order_key = ?", row.order_key);
      storage.sql.exec("DELETE FROM paid_evidence WHERE digest = ?", row.order_key);
      return false;
    });

    if (pending.length) {
      // Arm recovery before outbound I/O, including for a restart during delivery.
      await storage.setAlarm(Date.now() + 30_000);
      await Promise.all(pending.map(async ({ order_key, failures, cents }) => {
        const status = await sendPolarPaid(order_key, cents).catch(() => 0);
        const sent = status >= 200 && status < 300;
        const delay = Math.min(3600_000, 30_000 * 2 ** Math.min(failures, 7));
        if (!sent) console.warn("checkout_paid delivery failed", { status, retryMs: delay });
        storage.sql.exec(
          "UPDATE paid_orders SET due = ?, failures = ? WHERE order_key = ?",
          sent ? null : Date.now() + delay, sent ? 0 : failures + 1, order_key
        );
      }));
    }
    const next = storage.sql.exec<{ due: number }>(
      "SELECT due FROM paid_orders WHERE due IS NOT NULL ORDER BY due LIMIT 1"
    ).toArray()[0];
    if (next) await storage.setAlarm(next.due);
  }

  // Only receipts:polar stores the hashed order/checkout + email index.
  private receiptStore() {
    const sql = this.ctx.storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS receipts (digest TEXT PRIMARY KEY, customer TEXT NOT NULL, paid INTEGER NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS revocations (customer TEXT PRIMARY KEY, revoked INTEGER NOT NULL)");
    return sql;
  }

  async invalidateReceipts(customer: string, occurred: number) {
    this.receiptStore().exec(`INSERT INTO revocations VALUES (?, ?) ON CONFLICT(customer)
      DO UPDATE SET revoked = MAX(revoked, excluded.revoked)`, customer, occurred);
  }

  async receiptCustomer(key: string, order?: { customer: string; paid: number }) {
    const sql = this.receiptStore();
    if (order) sql.exec("INSERT OR IGNORE INTO receipts VALUES (?, ?, ?)", key, order.customer, order.paid);
    return sql.exec<{ customer: string }>(`SELECT customer FROM receipts LEFT JOIN revocations USING (customer)
      WHERE digest = ? AND (revoked IS NULL OR paid > revoked)`, key).toArray()[0]?.customer;
  }

  private packReceiptStore() {
    const sql = this.ctx.storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS pack_receipts (digest TEXT PRIMARY KEY, customer TEXT NOT NULL, order_key TEXT NOT NULL, paid INTEGER NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS pack_revocations (order_key TEXT PRIMARY KEY, revoked INTEGER NOT NULL)");
    return sql;
  }

  async invalidatePackReceipt(orderKey: string, occurred: number) {
    this.packReceiptStore().exec(
      `INSERT INTO pack_revocations VALUES (?, ?) ON CONFLICT(order_key)
       DO UPDATE SET revoked = MAX(revoked, excluded.revoked)`,
      orderKey,
      occurred
    );
  }

  async packReceiptLookup(key: string, order?: { customer: string; orderKey: string; paid: number }): Promise<{ customer: string; orderKey: string } | null> {
    const sql = this.packReceiptStore();
    if (order) {
      sql.exec("INSERT OR IGNORE INTO pack_receipts VALUES (?, ?, ?, ?)", key, order.customer, order.orderKey, order.paid);
    }
    const row = sql.exec<{ customer: string; order_key: string }>(
      `SELECT r.customer, r.order_key FROM pack_receipts r
       LEFT JOIN pack_revocations rev ON rev.order_key = r.order_key
       WHERE r.digest = ? AND (rev.revoked IS NULL OR r.paid > rev.revoked)`,
      key
    ).toArray()[0];
    return row ? { customer: row.customer, orderKey: row.order_key } : null;
  }

  async getPackCredit(orderKey: string): Promise<PackCredit | null> {
    return this.store.getPackCredit(orderKey);
  }

  async grantPackCredit(input: Parameters<WorkspaceStore["grantPackCredit"]>[0]) {
    return this.store.grantPackCredit(input);
  }

  async revokePackCredit(orderKey: string, revokedAt: number): Promise<boolean> {
    return this.store.revokePackCredit(orderKey, revokedAt);
  }

  async revokeCustomerPackCredits(customerId: string, revokedAt: number): Promise<number> {
    return this.store.revokeCustomerPackCredits(customerId, revokedAt);
  }

  async redeemPackCreditAtomic(orderKey: string, sessionId: string, redeemedAt = Date.now()): Promise<boolean> {
    return this.store.redeemPackCreditAtomic(orderKey, sessionId, redeemedAt);
  }

  async redeemExportCredit(
    workspaceId: string,
    sessionId: string,
    expectedFingerprint?: string
  ): Promise<{ allowed: boolean; orderKey?: string; alreadyRedeemedForSession?: boolean; entitlement: WorkspaceEntitlement }> {
    await this.refreshPolar(workspaceId);
    const localCredits = this.store.listPackCredits().filter((c) => c.revokedAt == null);

    // First, allow idempotent re-export of the exact session that already redeemed an unrevoked credit.
    const existingForSession = localCredits.find(
      (c) =>
        c.redeemedAt != null &&
        c.sessionId === sessionId &&
        (!expectedFingerprint || !c.boundFingerprint || c.boundFingerprint === expectedFingerprint)
    );
    if (existingForSession) {
      if (existingForSession.customerId) {
        const auth = await this.env.RECON_WORKSPACE.getByName("polar:" + existingForSession.customerId).getPackCredit(existingForSession.orderKey);
        if (auth && auth.revokedAt != null) {
          this.store.syncPackCredit(auth);
        } else {
          return { allowed: true, orderKey: existingForSession.orderKey, alreadyRedeemedForSession: true, entitlement: this.store.getEntitlement(workspaceId) };
        }
      } else {
        return { allowed: true, orderKey: existingForSession.orderKey, alreadyRedeemedForSession: true, entitlement: this.store.getEntitlement(workspaceId) };
      }
    }

    // Next, try to atomically claim an available credit bound to expectedFingerprint (or unbound if none bound).
    const available = localCredits
      .filter((c) => c.redeemedAt == null)
      .sort((a, b) => a.grantedAt - b.grantedAt);
    const candidates = expectedFingerprint
      ? available.filter((c) => c.boundFingerprint === expectedFingerprint || c.boundFingerprint == null)
      : available.filter((c) => c.boundFingerprint == null);
    // Prefer explicitly bound match first
    candidates.sort((a, b) => {
      const aMatch = expectedFingerprint && a.boundFingerprint === expectedFingerprint ? 0 : 1;
      const bMatch = expectedFingerprint && b.boundFingerprint === expectedFingerprint ? 0 : 1;
      return aMatch - bMatch || a.grantedAt - b.grantedAt;
    });

    const now = Date.now();
    for (const candidate of candidates) {
      if (candidate.customerId) {
        const polarStub = this.env.RECON_WORKSPACE.getByName("polar:" + candidate.customerId);
        const claimed = await polarStub.redeemPackCreditAtomic(candidate.orderKey, sessionId, now);
        const auth = await polarStub.getPackCredit(candidate.orderKey);
        if (auth) this.store.syncPackCredit(auth);
        if (claimed) {
          this.store.redeemPackCreditAtomic(candidate.orderKey, sessionId, now);
          return { allowed: true, orderKey: candidate.orderKey, entitlement: this.store.getEntitlement(workspaceId) };
        }
        continue;
      }
      if (this.store.redeemPackCreditAtomic(candidate.orderKey, sessionId, now)) {
        return { allowed: true, orderKey: candidate.orderKey, entitlement: this.store.getEntitlement(workspaceId) };
      }
    }

    return { allowed: false, entitlement: this.store.getEntitlement(workspaceId) };
  }

  async getPolarState() {
    return this.store.getPolarState();
  }

  // Checkout links do not necessarily carry workspace metadata. Follow the
  // customer identity established by Polar, never a client-provided customer ID.
  private async refreshPolar(workspaceId: string) {
    const current = this.store.getPolarState();
    if (current?.customerId) {
      const latest = await this.env.RECON_WORKSPACE.getByName("polar:" + current.customerId).getPolarState();
      if (latest && (latest.occurred > current.occurred ||
          (latest.occurred === current.occurred && !latest.active && current.active)) &&
          this.store.getPolarState()?.customerId === current.customerId) {
        this.store.applyBillingWebhook({
          provider: "polar", eventId: "sync:" + latest.occurred + ":" + latest.active,
          eventType: "customer.sync", workspaceId, polar: latest,
        });
      }
    }
    const credits = this.store.listPackCredits().filter((c) => c.customerId && c.revokedAt == null);
    for (const credit of credits) {
      const auth = await this.env.RECON_WORKSPACE.getByName("polar:" + credit.customerId).getPackCredit(credit.orderKey);
      if (auth && (auth.revokedAt !== credit.revokedAt || auth.redeemedAt !== credit.redeemedAt)) {
        this.store.syncPackCredit(auth);
      }
    }
  }

  async getStatus(workspaceId: string): Promise<{
    entitlement: WorkspaceEntitlement;
    vendorRules: VendorRule[];
  }> {
    await this.refreshPolar(workspaceId);
    return {
      entitlement: this.store.getEntitlement(workspaceId),
      vendorRules: this.store.listVendorRules(),
    };
  }

  async checkAiBudget(workspaceId: string, estimatedTokens = 1200): Promise<{
    allowed: boolean;
    entitlement: WorkspaceEntitlement;
  }> {
    await this.refreshPolar(workspaceId);
    const allowed = this.store.canConsumeAiTokens(workspaceId, estimatedTokens);
    return {
      allowed,
      entitlement: this.store.getEntitlement(workspaceId),
    };
  }

  async recordAiUsage(workspaceId: string, tokensUsed: number): Promise<WorkspaceEntitlement> {
    return this.store.recordAiTokensUsed(workspaceId, tokensUsed);
  }

  async consumeStatement(req: Pick<ReconcileRpcRequest, "workspaceId" | "statementFingerprint" | "isDemo" | "licensed">) {
    await this.refreshPolar(req.workspaceId);
    return this.store.checkAndRecordStatementUsage({
      licensed: req.licensed,
      workspaceId: req.workspaceId,
      statementFingerprint: req.statementFingerprint,
      isDemo: Boolean(req.isDemo),
    });
  }

  async getAuthStatus(workspaceId: string): Promise<{ claimed: boolean; populated: boolean }> {
    const hash = this.store.getAuthTokenHash(workspaceId);
    return {
      claimed: Boolean(hash),
      populated: this.store.isPopulatedWorkspace(workspaceId),
    };
  }

  async claimWorkspaceAuth(workspaceId: string, tokenHash: string) {
    return this.store.claimWorkspaceAuth(workspaceId, tokenHash);
  }

  async verifyAuthTokenHash(workspaceId: string, tokenHash: string | null): Promise<{
    allowed: boolean;
    claimed: boolean;
  }> {
    const stored = this.store.getAuthTokenHash(workspaceId);
    if (!stored) {
      return { allowed: true, claimed: false };
    }
    return { allowed: Boolean(tokenHash && tokenHash === stored), claimed: true };
  }

  async saveSourceImport(rec: StoredSourceImport): Promise<StoredSourceImport> {
    return this.store.saveSourceImport(rec);
  }

  async getSourceImport(importId: string): Promise<StoredSourceImport | null> {
    return this.store.getSourceImport(importId);
  }

  async reserveAiTokens(workspaceId: string, maxTokens: number, ttlMs = 120_000) {
    await this.refreshPolar(workspaceId);
    return this.store.reserveAiTokens(workspaceId, maxTokens, ttlMs);
  }

  async settleAiTokens(reservationId: string, workspaceId: string, actualTokens: number) {
    return this.store.settleAiTokens(reservationId, workspaceId, actualTokens);
  }

  async runReconciliation(req: ReconcileRpcRequest): Promise<ReconcileRpcResponse> {
    const usage = await this.consumeStatement(req);
    if (!usage.allowed) {
      return {
        ok: false,
        code: "PAYWALL_UPGRADE_REQUIRED",
        message:
          "Your free 1st vendor statement reconciliation has been used on this workspace. Get a $19 One-Time Pack (single-period credit, zero auto-renewal) or upgrade to ClearRecon Pro ($49/mo) for unlimited supplier statements, learned vendor rules, and Google Sheets sync.",
        entitlement: usage.entitlement,
      };
    }

    const effectiveSourceFp = req.sourceFingerprint || req.statementFingerprint;
    const existing = req.sessionId ? this.store.getSession(req.sessionId) : null;
    // Only reuse an existing session if its immutable sourceFingerprint matches!
    const reuseSession = Boolean(existing && existing.sourceFingerprint === effectiveSourceFp);
    const activeOverrides = reuseSession ? (existing?.overrides ?? []) : [];

    const canonicalStmtLines = canonicalizeStatementLines(req.statementLines);
    const canonicalLedLines = canonicalizeLedgerLines(req.ledgerLines);

    const matchedRule = this.store.findVendorRule(req.vendorName);
    const result = reconcileStatementVsLedger({
      vendorName: req.vendorName,
      currency: req.currency,
      statementCutoffDate: req.statementCutoffDate,
      cutoffProvenance: req.cutoffProvenance,
      statementOpeningCents: req.statementOpeningCents,
      ledgerOpeningCents: req.ledgerOpeningCents,
      detectedLedgerFormat: req.detectedLedgerFormat,
      sourceVerification: req.sourceVerification,
      statementLines: canonicalStmtLines,
      ledgerLines: canonicalLedLines,
      vendorRule: matchedRule,
      overrides: activeOverrides,
      warnings: req.warnings,
    });

    const nowIso = new Date().toISOString();
    const sessionId = reuseSession ? existing!.id : generateSecureHexToken("sess", 10);
    const revision = reuseSession ? (existing!.revision ?? 1) + 1 : 1;

    const session: StoredReconSession = {
      id: sessionId,
      vendorName: result.vendorName,
      currency: result.currency,
      statementCutoffDate: result.statementCutoffDate,
      cutoffProvenance: result.cutoffProvenance,
      detectedLedgerFormat: result.detectedLedgerFormat,
      statementOpeningCents: result.balanceProof.statementOpeningCents,
      ledgerOpeningCents: result.balanceProof.ledgerOpeningCents,
      statementLines: canonicalStmtLines,
      ledgerLines: canonicalLedLines,
      result,
      revision,
      sourceFingerprint: effectiveSourceFp,
      sourceVerification: req.sourceVerification,
      overrides: activeOverrides,
      isDemo: Boolean(req.isDemo),
      createdAt: reuseSession ? existing!.createdAt : nowIso,
      updatedAt: nowIso,
    };

    this.store.saveSession(session);
    this.store.appendAuditEvent({
      id: generateSecureHexToken("aud", 8),
      sessionId,
      revision,
      actor: req.workspaceId,
      channel: "REST_API",
      action: reuseSession ? "RECONCILIATION_RERUN" : "RECONCILIATION_CREATED",
      affectedLineIds: [],
      afterCents: result.balanceProof.targetGapCents,
      note: `${reuseSession ? "Re-ran" : "Initial"} reconciliation for ${result.vendorName} (${result.currency}, cutoff ${result.statementCutoffDate}, ${result.cutoffProvenance}).`,
      createdAt: nowIso,
    });

    return {
      ok: true,
      sessionId,
      revision,
      result,
      entitlement: usage.entitlement,
      vendorRules: this.store.listVendorRules(),
    };
  }

  async getSession(sessionId: string): Promise<StoredReconSession | null> {
    return this.store.getSession(sessionId);
  }

  async getSessionSnapshot(workspaceId: string, sessionId: string): Promise<{
    ok: boolean;
    session?: StoredReconSession;
    revision?: number;
    pendingActions?: PendingAction[];
    auditEvents?: AuditEvent[];
    vendorRules: VendorRule[];
    entitlement: WorkspaceEntitlement;
  }> {
    await this.refreshPolar(workspaceId);
    const session = this.store.getSession(sessionId);
    if (!session) {
      return {
        ok: false,
        vendorRules: this.store.listVendorRules(),
        entitlement: this.store.getEntitlement(workspaceId),
      };
    }
    return {
      ok: true,
      session,
      revision: session.revision ?? 1,
      pendingActions: this.store.listPendingActions(sessionId),
      auditEvents: this.store.listAuditEvents(sessionId),
      vendorRules: this.store.listVendorRules(),
      entitlement: this.store.getEntitlement(workspaceId),
    };
  }

  private recomputeAndSaveSession(
    sess: StoredReconSession,
    overrides: ReconciliationOverride[],
    auditEventInput: Omit<AuditEvent, "id" | "sessionId" | "revision" | "createdAt">
  ): { session: StoredReconSession; revision: number } {
    // Strictly match rule to sess.vendorName — NEVER fall back to an unrelated vendor's rule
    const effectiveRule = this.store.findVendorRule(sess.vendorName);
    const updatedResult = reconcileStatementVsLedger({
      vendorName: sess.vendorName,
      currency: sess.currency,
      statementCutoffDate: sess.statementCutoffDate,
      cutoffProvenance: sess.cutoffProvenance,
      statementOpeningCents: sess.statementOpeningCents,
      ledgerOpeningCents: sess.ledgerOpeningCents,
      detectedLedgerFormat: sess.detectedLedgerFormat,
      sourceVerification: sess.sourceVerification,
      statementLines: sess.statementLines,
      ledgerLines: sess.ledgerLines,
      vendorRule: effectiveRule,
      overrides,
      warnings: [],
    });
    const nowIso = new Date().toISOString();
    const nextRevision = (sess.revision ?? 1) + 1;
    const nextSession: StoredReconSession = {
      ...sess,
      result: updatedResult,
      overrides,
      revision: nextRevision,
      updatedAt: nowIso,
    };
    this.store.saveSession(nextSession);
    this.store.appendAuditEvent({
      id: generateSecureHexToken("aud", 8),
      sessionId: sess.id,
      revision: nextRevision,
      ...auditEventInput,
      createdAt: nowIso,
    });
    return { session: nextSession, revision: nextRevision };
  }

  async proposePendingAction(input: {
    workspaceId: string;
    sessionId: string;
    actionType: PendingAction["actionType"];
    payload: Record<string, PendingActionPayloadValue>;
    previewSummary: string;
    proposedBy: "AGENT" | "USER";
  }): Promise<{ ok: true; action: PendingAction } | { ok: false; error: string }> {
    const sess = this.store.getSession(input.sessionId);
    if (!sess) return { ok: false, error: "Reconciliation session not found." };

    // Server-side discriminated validation against canonical session snapshot + authoritative preview (H3)
    const p = input.payload;
    let authoritativePreview = input.previewSummary;
    if (input.actionType === "MANUAL_MATCH") {
      const rawS = Array.isArray(p.statementLineIds) ? p.statementLineIds.map(String) : [];
      const rawL = Array.isArray(p.ledgerLineIds) ? p.ledgerLineIds.map(String) : [];
      const sIds = [...new Set(rawS)];
      const lIds = [...new Set(rawL)];
      if (sIds.length !== rawS.length || lIds.length !== rawL.length) {
        return { ok: false, error: "Duplicate line IDs are not permitted in a manual match." };
      }
      if (sIds.length === 0 && lIds.length === 0) {
        return { ok: false, error: "Manual match requires at least one statement or ledger lineId." };
      }
      const sMap = new Map(sess.statementLines.map((s) => [s.id, s]));
      const lMap = new Map(sess.ledgerLines.map((l) => [l.id, l]));
      if (sIds.some((id) => !sMap.has(id)) || lIds.some((id) => !lMap.has(id))) {
        return { ok: false, error: "One or more line IDs do not exist in this canonical session." };
      }
      // Reject partitioned (post-cutoff / wrong-vendor), already manually matched, or non-settlement-currency lines
      const excludedIds = new Set([
        ...sess.result.postCutoffItems.map((l) => l.id),
        ...sess.result.excludedVendorLines.map((l) => l.id),
      ]);
      if (lIds.some((id) => excludedIds.has(id))) {
        return { ok: false, error: "Cannot manually match post-cutoff or excluded-vendor ledger lines." };
      }
      const priorManualS = new Set<string>();
      const priorManualL = new Set<string>();
      for (const ov of sess.overrides ?? []) {
        if (ov.kind === "MANUAL_MATCH") {
          for (const id of ov.statementLineIds ?? []) priorManualS.add(id);
          for (const id of ov.ledgerLineIds ?? []) priorManualL.add(id);
        }
      }
      if (sIds.some((id) => priorManualS.has(id)) || lIds.some((id) => priorManualL.has(id))) {
        return { ok: false, error: "One or more selected lines are already allocated to an existing manual match." };
      }
      const foreignCurrencies = new Set([
        ...sIds.map((id) => sMap.get(id)!.currency).filter((c) => c !== sess.currency),
        ...lIds.map((id) => lMap.get(id)!.currency).filter((c) => c !== sess.currency),
      ]);
      if (foreignCurrencies.size > 0) {
        return {
          ok: false,
          error: `Manual match rejected: selected line currency (${[...foreignCurrencies].join(", ")}) does not match session settlement currency (${sess.currency}).`,
        };
      }
      const matchCurrencies = new Set([
        ...sIds.map((id) => sMap.get(id)!.currency),
        ...lIds.map((id) => lMap.get(id)!.currency),
      ]);
      if (matchCurrencies.size > 1) {
        return { ok: false, error: `Cross-currency manual match rejected (${[...matchCurrencies].join(" vs ")}).` };
      }
      const sNet = sIds.reduce((a, id) => a + sMap.get(id)!.payableDeltaCents, 0);
      const lNet = lIds.reduce((a, id) => a + lMap.get(id)!.payableDeltaCents, 0);
      authoritativePreview = `Manual match: [${sIds.join(", ") || "none"}] (${(sNet / 100).toFixed(2)}) ↔ [${lIds.join(", ") || "none"}] (${(lNet / 100).toFixed(2)}) — variance ${((sNet - lNet) / 100).toFixed(2)} ${sess.currency}.`;
    } else if (input.actionType === "APPROVE_VARIANCE") {
      const matchKey = String(p.matchKey || "");
      const m = sess.result.matches.find((g) => g.matchKey === matchKey);
      if (!m) return { ok: false, error: `Match key "${matchKey}" not found.` };
      if (m.statementLines.some((s) => s.isReversal) || m.ledgerLines.some((l) => l.isReversal)) {
        return { ok: false, error: "Payment reversals cannot be approved as posting-ready variance write-offs." };
      }
    } else if (input.actionType === "APPROVE_BILL") {
      const lineId = String(p.lineId || "");
      const item = sess.result.unmatched.find((u) => u.side === "STATEMENT" && u.kind === "MISSING_IN_LEDGER" && u.line.id === lineId);
      if (!item) return { ok: false, error: `Line ${lineId} is not a statement-side MISSING_IN_LEDGER invoice.` };
      authoritativePreview = `Authorize bill ${item.line.reference} (${lineId}, ${(item.line.amountCents / 100).toFixed(2)} ${sess.currency}) to ${String(p.account || "Cost of Goods Sold")}.`;
    } else if (input.actionType === "APPROVE_CREDIT") {
      const lineId = String(p.lineId || "");
      const item = sess.result.unmatched.find((u) => u.side === "STATEMENT" && u.kind === "UNAPPLIED_CREDIT_NOTE" && u.line.id === lineId);
      if (!item) return { ok: false, error: `Line ${lineId} is not a statement-side UNAPPLIED_CREDIT_NOTE.` };
      authoritativePreview = `Authorize credit ${item.line.reference} (${lineId}, -${(item.line.amountCents / 100).toFixed(2)} ${sess.currency}) to ${String(p.account || "Cost of Goods Sold")}.`;
    } else if (input.actionType === "EXCLUDE_ITEM") {
      const side = p.side === "LEDGER" ? "LEDGER" : "STATEMENT";
      const lineId = String(p.lineId || "");
      const item = sess.result.unmatched.find((u) => u.side === side && u.line.id === lineId);
      if (!item) return { ok: false, error: `Unmatched line ${lineId} on ${side} not found.` };
      authoritativePreview = `Exclude ${item.line.reference} (${lineId}, ${(item.line.amountCents / 100).toFixed(2)} ${sess.currency}) as ${String(p.reason || "OTHER")}.`;
    }

    const expectedRevision = sess.revision ?? 1;
    const canonicalPayload = JSON.stringify({
      sessionId: input.sessionId,
      expectedRevision,
      actionType: input.actionType,
      payload: input.payload,
    });
    const payloadHash = stableShortHash(canonicalPayload);
    const nowMs = Date.now();
    const action: PendingAction = {
      actionId: generateSecureHexToken("act", 8),
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      expectedRevision,
      actionType: input.actionType,
      payload: input.payload,
      payloadHash,
      previewSummary: authoritativePreview,
      proposedBy: input.proposedBy,
      expiresAt: nowMs + 15 * 60_000,
      status: "PENDING",
      createdAt: new Date(nowMs).toISOString(),
    };
    this.store.createPendingAction(action);
    return { ok: true, action };
  }

  async cancelPendingAction(sessionId: string, actionId: string): Promise<{ ok: boolean }> {
    const action = this.store.getPendingAction(actionId);
    if (!action || action.sessionId !== sessionId) return { ok: false };
    return { ok: this.store.updatePendingActionStatus(actionId, "CANCELLED") };
  }

  async confirmPendingAction(input: {
    workspaceId: string;
    sessionId: string;
    actionId: string;
    expectedRevision: number;
    payloadHash: string;
    actor: string;
    idempotencyKey?: string;
  }): Promise<{
    ok: boolean;
    status?: number;
    error?: string;
    revision?: number;
    result?: ReconciliationResult;
    overrides?: ReconciliationOverride[];
    vendorRules?: VendorRule[];
    auditEvents?: AuditEvent[];
    disputePacket?: DisputePacket;
  }> {
    // Validate action identity, status, expiry, payloadHash, and revision BEFORE any receipt lookup (H4)
    const action = this.store.getPendingAction(input.actionId);
    if (!action || action.sessionId !== input.sessionId || action.workspaceId !== input.workspaceId) {
      return { ok: false, status: 404, error: "Pending action not found for this session." };
    }
    if (action.status !== "PENDING") {
      return { ok: false, status: 409, error: `Action already ${action.status.toLowerCase()}.` };
    }
    if (Date.now() > action.expiresAt) {
      this.store.updatePendingActionStatus(action.actionId, "CANCELLED");
      return { ok: false, status: 410, error: "Pending action expired. Ask the assistant to propose it again." };
    }
    if (action.payloadHash !== input.payloadHash) {
      return { ok: false, status: 409, error: "Action payload hash mismatch; confirmation rejected." };
    }

    const sess = this.store.getSession(input.sessionId);
    if (!sess) return { ok: false, status: 404, error: "Reconciliation session not found." };
    const currentRev = sess.revision ?? 1;
    if (currentRev !== input.expectedRevision || currentRev !== action.expectedRevision) {
      return {
        ok: false,
        status: 409,
        error: `Stale reconciliation revision (expected ${input.expectedRevision}, current ${currentRev}). Refresh and review before confirming.`,
      };
    }

    const boundIdemKey = input.idempotencyKey
      ? `${input.workspaceId}:${input.sessionId}:${input.actionId}:${input.expectedRevision}:${input.payloadHash}:${input.idempotencyKey}`
      : undefined;
    if (boundIdemKey) {
      const prior = this.store.getIdempotencyReceipt<Record<string, unknown>>(boundIdemKey);
      if (prior) return prior as never;
    }

    if (action.actionType === "MANUAL_MATCH") {
      const statementLineIds = (action.payload.statementLineIds as string[]) ?? [];
      const ledgerLineIds = (action.payload.ledgerLineIds as string[]) ?? [];
      const candidateMatchKey = computeCanonicalMatchKey(statementLineIds, ledgerLineIds);
      const previewOv: ReconciliationOverride = {
        id: "ov_preflight",
        kind: "MANUAL_MATCH",
        statementLineIds,
        ledgerLineIds,
        matchKey: candidateMatchKey,
        note: String(action.payload.note || "Manual match confirmed"),
        createdAt: new Date().toISOString(),
      };
      const preflight = reconcileStatementVsLedger({
        statementLines: sess.statementLines,
        ledgerLines: sess.ledgerLines,
        vendorName: sess.vendorName,
        currency: sess.currency,
        statementCutoffDate: sess.statementCutoffDate,
        cutoffProvenance: sess.cutoffProvenance,
        statementOpeningCents: sess.statementOpeningCents,
        ledgerOpeningCents: sess.ledgerOpeningCents,
        detectedLedgerFormat: sess.detectedLedgerFormat,
        sourceVerification: sess.sourceVerification,
        overrides: [...(sess.overrides ?? []), previewOv],
        vendorRule: this.store.findVendorRule(sess.vendorName),
        warnings: sess.result.warnings,
      });
      if (!preflight.matches.some((m) => m.matchKey === candidateMatchKey)) {
        return {
          ok: false,
          status: 400,
          error: "Manual match could not be applied to eligible settlement-currency lines and was not confirmed.",
        };
      }
    }

    const claimed = this.store.updatePendingActionStatus(action.actionId, "CONFIRMED");
    if (!claimed) {
      return { ok: false, status: 409, error: "Pending action was already confirmed or cancelled." };
    }

    const nowIso = new Date().toISOString();
    const overrides = [...(sess.overrides ?? [])];
    const p = action.payload;
    let updatedSession = sess;
    let disputePacket: DisputePacket | undefined;

    if (action.actionType === "MANUAL_MATCH") {
      const statementLineIds = (p.statementLineIds as string[]) ?? [];
      const ledgerLineIds = (p.ledgerLineIds as string[]) ?? [];
      const ov: ReconciliationOverride = {
        id: generateSecureHexToken("ov", 6),
        kind: "MANUAL_MATCH",
        statementLineIds,
        ledgerLineIds,
        matchKey: computeCanonicalMatchKey(statementLineIds, ledgerLineIds),
        note: String(p.note || "Manual match confirmed"),
        createdAt: nowIso,
      };
      overrides.push(ov);
      updatedSession = this.recomputeAndSaveSession(sess, overrides, {
        actor: input.actor,
        channel: "AGENT_CONFIRMED",
        action: "MANUAL_MATCH",
        affectedLineIds: [...statementLineIds, ...ledgerLineIds],
        beforeCents: sess.result.balanceProof.targetGapCents,
        afterCents: sess.result.balanceProof.targetGapCents,
        note: ov.note,
      }).session;
    } else if (action.actionType === "APPROVE_VARIANCE") {
      const matchKey = String(p.matchKey || "");
      const account = String(p.account || "Bank Charges");
      const taxCode = p.taxCode ? String(p.taxCode) : undefined;
      const expectedVarianceCents = typeof p.expectedVarianceCents === "number" ? p.expectedVarianceCents : undefined;
      const ov: ReconciliationOverride = {
        id: generateSecureHexToken("ov", 6),
        kind: "APPROVE_VARIANCE",
        matchKey,
        expectedVarianceCents,
        currency: sess.currency,
        account,
        taxCode,
        note: String(p.note || "Variance approved under policy"),
        createdAt: nowIso,
      };
      overrides.push(ov);
      updatedSession = this.recomputeAndSaveSession(sess, overrides, {
        actor: input.actor,
        channel: "AGENT_CONFIRMED",
        action: "APPROVE_VARIANCE",
        affectedLineIds: matchKey ? matchKey.split(/::|\+/).filter(Boolean) : [],
        beforeCents: expectedVarianceCents,
        afterCents: expectedVarianceCents,
        account,
        note: ov.note,
      }).session;
    } else if (action.actionType === "EXCLUDE_ITEM") {
      const side = (p.side === "LEDGER" ? "LEDGER" : "STATEMENT") as "STATEMENT" | "LEDGER";
      const lineId = String(p.lineId || "");
      const reason = (p.reason as ReconciliationOverride["reason"]) || "OTHER";
      const ov: ReconciliationOverride = {
        id: generateSecureHexToken("ov", 6),
        kind: "EXCLUDE_ITEM",
        side,
        lineId,
        reason,
        note: String(p.note || "Excluded item"),
        createdAt: nowIso,
      };
      overrides.push(ov);
      updatedSession = this.recomputeAndSaveSession(sess, overrides, {
        actor: input.actor,
        channel: "AGENT_CONFIRMED",
        action: `EXCLUDE_ITEM:${reason}`,
        affectedLineIds: [lineId],
        note: ov.note,
      }).session;
    } else if (action.actionType === "APPROVE_BILL" || action.actionType === "APPROVE_CREDIT") {
      const lineId = String(p.lineId || "");
      const account = String(p.account || "Cost of Goods Sold");
      const taxCode = p.taxCode ? String(p.taxCode) : "Tax Exempt (0%)";
      const ov: ReconciliationOverride = {
        id: generateSecureHexToken("ov", 6),
        kind: action.actionType,
        side: "STATEMENT",
        lineId,
        account,
        taxCode,
        note: String(p.note || "Approved for ERP posting"),
        createdAt: nowIso,
      };
      overrides.push(ov);
      updatedSession = this.recomputeAndSaveSession(sess, overrides, {
        actor: input.actor,
        channel: "AGENT_CONFIRMED",
        action: action.actionType,
        affectedLineIds: [lineId],
        account,
        note: ov.note,
      }).session;
    } else if (action.actionType === "UNDO_OVERRIDE") {
      const targetId = String(p.overrideId || "");
      const revEventId = generateSecureHexToken("aud", 8);
      const nextOverrides = overrides.map((o) =>
        o.id === targetId && !o.reversedAt
          ? { ...o, reversedAt: nowIso, reversedByEventId: revEventId }
          : o
      );
      updatedSession = this.recomputeAndSaveSession(sess, nextOverrides, {
        actor: input.actor,
        channel: "AGENT_CONFIRMED",
        action: "UNDO_OVERRIDE",
        affectedLineIds: [targetId],
        reversedEventId: targetId,
        note: String(p.note || `Reversed override ${targetId}`),
      }).session;
    } else if (action.actionType === "SAVE_VENDOR_RULE") {
      const patch: LearnedRulePatch = {
        vendorName: sess.vendorName,
        maxWriteOffCents: typeof p.maxWriteOffCents === "number" ? p.maxWriteOffCents : undefined,
        writeOffAccount: typeof p.writeOffAccount === "string" ? p.writeOffAccount : undefined,
        cutoffIgnoreDays: typeof p.cutoffIgnoreDays === "number" ? p.cutoffIgnoreDays : undefined,
        fxToleranceBps: typeof p.fxToleranceBps === "number" ? p.fxToleranceBps : undefined,
        notes: String(p.notes || "Saved via assistant"),
      };
      const savedRule = this.store.upsertVendorRule(patch);
      updatedSession = this.recomputeAndSaveSession(sess, overrides, {
        actor: input.actor,
        channel: "AGENT_CONFIRMED",
        action: "SAVE_VENDOR_RULE",
        affectedLineIds: [],
        account: savedRule.writeOffAccount,
        policyId: savedRule.id,
        note: patch.notes || "Vendor rule saved",
      }).session;
    } else if (action.actionType === "CREATE_DISPUTE_PACKET") {
      const idemKey = `${sess.id}:${currentRev}`;
      const existingToken = this.store.getDisputeLinkByIdemKey(idemKey);
      const shareToken = existingToken || generateSecureHexToken("cr", 14);
      disputePacket = buildDisputePacketFromResult({
        shareToken,
        workspaceId: input.workspaceId,
        sessionId: sess.id,
        companyName: String(p.companyName || "Accounts Payable Team"),
        result: sess.result,
      });
      this.store.saveDisputePacket(disputePacket);
      this.store.saveDisputeLink(idemKey, shareToken);
      updatedSession = this.recomputeAndSaveSession(sess, overrides, {
        actor: input.actor,
        channel: "AGENT_CONFIRMED",
        action: "CREATE_DISPUTE_PACKET",
        affectedLineIds: [],
        note: `Published supplier dispute packet ${shareToken}`,
      }).session;
    }

    const out = {
      ok: true,
      revision: updatedSession.revision ?? 1,
      result: updatedSession.result,
      overrides: updatedSession.overrides ?? [],
      vendorRules: this.store.listVendorRules(),
      auditEvents: this.store.listAuditEvents(input.sessionId),
      disputePacket,
    };
    if (boundIdemKey) {
      this.store.saveIdempotencyReceipt(boundIdemKey, out);
    }
    return out;
  }

  async upsertRuleAndRerun(
    workspaceId: string,
    patch: LearnedRulePatch,
    sessionId?: string
  ): Promise<{
    rule: VendorRule;
    updatedResult?: ReconciliationResult;
    revision?: number;
    vendorRules: VendorRule[];
    entitlement: WorkspaceEntitlement;
  }> {
    await this.refreshPolar(workspaceId);
    const rule = this.store.upsertVendorRule(patch);
    let updatedResult: ReconciliationResult | undefined;
    let revision: number | undefined;

    if (sessionId) {
      const sess = this.store.getSession(sessionId);
      if (sess) {
        const res = this.recomputeAndSaveSession(sess, sess.overrides ?? [], {
          actor: workspaceId,
          channel: "REST_API",
          action: "SAVE_VENDOR_RULE",
          affectedLineIds: [],
          account: rule.writeOffAccount,
          policyId: rule.id,
          note: patch.notes || `Updated vendor rule for ${rule.vendorName}`,
        });
        updatedResult = res.session.result;
        revision = res.revision;
      }
    }

    return {
      rule,
      updatedResult,
      revision,
      vendorRules: this.store.listVendorRules(),
      entitlement: this.store.getEntitlement(workspaceId),
    };
  }

  async deleteRule(workspaceId: string, ruleId: string, sessionId?: string): Promise<{
    vendorRules: VendorRule[];
    updatedResult?: ReconciliationResult;
    revision?: number;
    entitlement: WorkspaceEntitlement;
  }> {
    await this.refreshPolar(workspaceId);
    this.store.deleteVendorRule(ruleId);
    let updatedResult: ReconciliationResult | undefined;
    let revision: number | undefined;
    if (sessionId) {
      const sess = this.store.getSession(sessionId);
      if (sess) {
        const res = this.recomputeAndSaveSession(sess, sess.overrides ?? [], {
          actor: workspaceId,
          channel: "REST_API",
          action: "DELETE_VENDOR_RULE",
          affectedLineIds: [],
          policyId: ruleId,
          note: `Deleted vendor rule ${ruleId}`,
        });
        updatedResult = res.session.result;
        revision = res.revision;
      }
    }
    return {
      vendorRules: this.store.listVendorRules(),
      updatedResult,
      revision,
      entitlement: this.store.getEntitlement(workspaceId),
    };
  }

  async chatAndSteer(req: ChatSteerRpcRequest): Promise<ChatSteerRpcResponse> {
    await this.refreshPolar(req.workspaceId);
    const session = this.store.getSession(req.sessionId);
    if (!session) {
      return {
        ok: false,
        error:
          "Reconciliation session was not found. Load the demo or run a statement reconciliation first so the assistant has verified lines to inspect.",
        reply: "",
        entitlement: this.store.getEntitlement(req.workspaceId),
        vendorRules: this.store.listVendorRules(),
        tokensUsed: 0,
        usedWorkersAi: false,
      };
    }

    const parsedPatch = parseVendorRuleIntent(req.message, session.vendorName);
    let learnedRule: VendorRule | undefined;
    let activeResult = session.result;
    let committedRevision = session.revision ?? 1;

    if (parsedPatch) {
      learnedRule = this.store.upsertVendorRule(parsedPatch);
      // Strictly apply only a rule matching session.vendorName (never ?? learnedRule!)
      const res = this.recomputeAndSaveSession(session, session.overrides ?? [], {
        actor: req.workspaceId,
        channel: "LEGACY_CHAT",
        action: "SAVE_VENDOR_RULE",
        affectedLineIds: [],
        account: learnedRule.writeOffAccount,
        policyId: learnedRule.id,
        note: parsedPatch.notes || "Rule saved via legacy chat",
      });
      activeResult = res.session.result;
      committedRevision = res.revision;
    }

    const reservation = this.store.reserveAiTokens(req.workspaceId, LEGACY_COPILOT_RESERVATION_TOKENS);
    const allowAi = reservation.ok;
    let copilot: Awaited<ReturnType<typeof generateCopilotResponse>>;
    let settledTokens = 0;
    try {
      copilot = await generateCopilotResponse({
        message: req.message,
        result: activeResult,
        appliedPatch: parsedPatch ?? undefined,
        persistedRule: learnedRule,
        ai: this.env.AI,
        allowAi,
      });
      settledTokens = copilot.tokensUsed;
    } finally {
      if (reservation.ok) {
        this.store.settleAiTokens(reservation.reservationId, req.workspaceId, settledTokens);
      }
    }

    const entitlement = this.store.getEntitlement(req.workspaceId);

    return {
      ok: true,
      reply: copilot.reply,
      revision: committedRevision,
      learnedRule,
      updatedResult: activeResult,
      entitlement,
      vendorRules: this.store.listVendorRules(),
      tokensUsed: copilot.tokensUsed,
      usedWorkersAi: copilot.usedWorkersAi,
    };
  }

  async getDisputeLinkByIdemKey(idemKey: string): Promise<string | null> {
    return this.store.getDisputeLinkByIdemKey(idemKey);
  }

  async saveDisputeLink(idemKey: string, shareToken: string): Promise<void> {
    this.store.saveDisputeLink(idemKey, shareToken);
  }

  async saveDisputePacket(packet: DisputePacket): Promise<DisputePacket> {
    return this.store.saveDisputePacket(packet);
  }

  async createDisputeFromSession(options: {
    shareToken: string;
    workspaceId: string;
    sessionId?: string;
    companyName: string;
    contactEmail?: string;
    directResult?: ReconciliationResult;
  }): Promise<DisputePacket | null> {
    let result = options.directResult;
    if (!result && options.sessionId) {
      const sess = this.store.getSession(options.sessionId);
      result = sess?.result;
    }
    if (!result) return null;

    const packet = buildDisputePacketFromResult({
      shareToken: options.shareToken,
      workspaceId: options.workspaceId,
      sessionId: options.sessionId,
      companyName: options.companyName,
      contactEmail: options.contactEmail,
      result,
    });

    return this.store.saveDisputePacket(packet);
  }

  async getDisputePacket(shareToken: string): Promise<DisputePacket | null> {
    return this.store.getDisputePacket(shareToken);
  }

  async addSupplierResponse(
    shareToken: string,
    input: {
      authorName: string;
      statusTag: SupplierResponseNote["statusTag"];
      message: string;
    }
  ): Promise<DisputePacket | null> {
    return this.store.addSupplierResponse(shareToken, input);
  }

  async applyBillingWebhook(options: Parameters<WorkspaceStore["applyBillingWebhook"]>[0]) {
    return this.store.applyBillingWebhook(options);
  }
}

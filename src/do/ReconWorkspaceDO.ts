import { sendPolarPaid } from "../opsTelemetry";
import { DurableObject } from "cloudflare:workers";
import {
  generateCopilotResponse,
  parseVendorRuleIntent,
  type LearnedRulePatch,
} from "../ai/copilot";
import { reconcileStatementVsLedger } from "../engine/reconcile";
import type {
  ApLedgerLine,
  LedgerSourceFormat,
  ReconciliationResult,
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
  type SupplierResponseNote,
  type WorkspaceEntitlement,
} from "./workspaceStore";

export interface ReconcileRpcRequest {
  workspaceId: string;
  sessionId?: string;
  vendorName: string;
  currency?: string;
  statementCutoffDate?: string;
  statementOpeningCents?: number;
  ledgerOpeningCents?: number;
  detectedLedgerFormat?: LedgerSourceFormat;
  statementLines: SupplierStatementLine[];
  ledgerLines: ApLedgerLine[];
  statementFingerprint: string;
  isDemo?: boolean;
  licensed?: boolean;
  warnings?: string[];
}

export type ReconcileRpcResponse =
  | {
      ok: true;
      sessionId: string;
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
  async enqueuePaidOrder(key: string): Promise<boolean> {
    const storage = this.ctx.storage;
    storage.sql.exec(`CREATE TABLE IF NOT EXISTS paid_orders (
      order_key TEXT PRIMARY KEY, due INTEGER, failures INTEGER NOT NULL DEFAULT 0
    )`);
    storage.sql.exec("CREATE INDEX IF NOT EXISTS paid_due ON paid_orders(due) WHERE due IS NOT NULL");
    const now = Date.now();
    const alarm = await storage.getAlarm();
    // Schedule before persisting so a crash cannot strand a pending receipt.
    const scheduling = alarm === null || alarm > now ? storage.setAlarm(now) : undefined;
    // Honor receipts recorded by the previous Worker as well.
    const inserted = storage.sql.exec(
      `INSERT INTO paid_orders (order_key, due)
       SELECT ?, ? WHERE NOT EXISTS (SELECT 1 FROM billing_events WHERE event_id = ?)
       ON CONFLICT(order_key) DO NOTHING RETURNING order_key`,
      key, now, key
    ).toArray().length === 1;
    await scheduling;
    return inserted;
  }

  async alarm(): Promise<void> {
    const storage = this.ctx.storage;
    const pending = storage.sql.exec<{ order_key: string; failures: number }>(
      "SELECT order_key, failures FROM paid_orders WHERE due <= ? ORDER BY due LIMIT 6",
      Date.now()
    ).toArray();

    if (pending.length) {
      // Arm recovery before outbound I/O, including for a restart during delivery.
      await storage.setAlarm(Date.now() + 30_000);
      await Promise.all(pending.map(async ({ order_key, failures }) => {
        const status = await sendPolarPaid(order_key).catch(() => 0);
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

  async redeemExportCredit(workspaceId: string, sessionId: string): Promise<{ allowed: boolean; orderKey?: string; alreadyRedeemedForSession?: boolean; entitlement: WorkspaceEntitlement }> {
    await this.refreshPolar(workspaceId);
    const localCredits = this.store.listPackCredits().filter((c) => c.revokedAt == null);

    // First, allow idempotent re-export of the exact session that already redeemed an unrevoked credit.
    const existingForSession = localCredits.find((c) => c.redeemedAt != null && c.sessionId === sessionId);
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

    // Next, try to atomically claim an available credit (authoritative polar:<customerId> DO first when linked).
    const candidates = localCredits
      .filter((c) => c.redeemedAt == null)
      .sort((a, b) => a.grantedAt - b.grantedAt);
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

    const matchedRule = this.store.findVendorRule(req.vendorName);
    const result = reconcileStatementVsLedger({
      vendorName: req.vendorName,
      currency: req.currency,
      statementCutoffDate: req.statementCutoffDate,
      statementOpeningCents: req.statementOpeningCents,
      ledgerOpeningCents: req.ledgerOpeningCents,
      detectedLedgerFormat: req.detectedLedgerFormat,
      statementLines: req.statementLines,
      ledgerLines: req.ledgerLines,
      vendorRule: matchedRule,
      warnings: req.warnings,
    });

    const nowIso = new Date().toISOString();
    const existing = req.sessionId ? this.store.getSession(req.sessionId) : null;
    const sessionId = existing?.id || req.sessionId || generateSecureHexToken("sess", 10);

    const session: StoredReconSession = {
      id: sessionId,
      vendorName: result.vendorName,
      currency: result.currency,
      statementCutoffDate: result.statementCutoffDate,
      detectedLedgerFormat: result.detectedLedgerFormat,
      statementOpeningCents: result.balanceProof.statementOpeningCents,
      ledgerOpeningCents: result.balanceProof.ledgerOpeningCents,
      statementLines: req.statementLines,
      ledgerLines: req.ledgerLines,
      result,
      isDemo: Boolean(req.isDemo),
      createdAt: existing?.createdAt || nowIso,
      updatedAt: nowIso,
    };

    this.store.saveSession(session);

    return {
      ok: true,
      sessionId,
      result,
      entitlement: usage.entitlement,
      vendorRules: this.store.listVendorRules(),
    };
  }

  async getSession(sessionId: string): Promise<StoredReconSession | null> {
    return this.store.getSession(sessionId);
  }

  async upsertRuleAndRerun(
    workspaceId: string,
    patch: LearnedRulePatch,
    sessionId?: string
  ): Promise<{
    rule: VendorRule;
    updatedResult?: ReconciliationResult;
    vendorRules: VendorRule[];
    entitlement: WorkspaceEntitlement;
  }> {
    await this.refreshPolar(workspaceId);
    const rule = this.store.upsertVendorRule(patch);
    let updatedResult: ReconciliationResult | undefined;

    if (sessionId) {
      const sess = this.store.getSession(sessionId);
      if (sess) {
        const effectiveRule = this.store.findVendorRule(sess.vendorName) ?? rule;
        updatedResult = reconcileStatementVsLedger({
          vendorName: sess.vendorName,
          currency: sess.currency,
          statementCutoffDate: sess.statementCutoffDate,
          statementOpeningCents: sess.statementOpeningCents,
          ledgerOpeningCents: sess.ledgerOpeningCents,
          detectedLedgerFormat: sess.detectedLedgerFormat,
          statementLines: sess.statementLines,
          ledgerLines: sess.ledgerLines,
          vendorRule: effectiveRule,
          warnings: sess.result.warnings,
        });
        this.store.saveSession({
          ...sess,
          result: updatedResult,
          updatedAt: new Date().toISOString(),
        });
      }
    }

    return {
      rule,
      updatedResult,
      vendorRules: this.store.listVendorRules(),
      entitlement: this.store.getEntitlement(workspaceId),
    };
  }

  async deleteRule(workspaceId: string, ruleId: string): Promise<{
    vendorRules: VendorRule[];
    entitlement: WorkspaceEntitlement;
  }> {
    await this.refreshPolar(workspaceId);
    this.store.deleteVendorRule(ruleId);
    return {
      vendorRules: this.store.listVendorRules(),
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
          "Reconciliation session was not found. Load the demo or run a statement reconciliation first so the Co-Pilot has penny-verified lines to inspect.",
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

    if (parsedPatch) {
      learnedRule = this.store.upsertVendorRule(parsedPatch);
      const ruleForSession = this.store.findVendorRule(session.vendorName) ?? learnedRule;
      activeResult = reconcileStatementVsLedger({
        vendorName: session.vendorName,
        currency: session.currency,
        statementCutoffDate: session.statementCutoffDate,
        statementOpeningCents: session.statementOpeningCents,
        ledgerOpeningCents: session.ledgerOpeningCents,
        detectedLedgerFormat: session.detectedLedgerFormat,
        statementLines: session.statementLines,
        ledgerLines: session.ledgerLines,
        vendorRule: ruleForSession,
        warnings: session.result.warnings,
      });

      this.store.saveSession({
        ...session,
        result: activeResult,
        updatedAt: new Date().toISOString(),
      });
    }

    const allowAi = this.store.canConsumeAiTokens(req.workspaceId, 1000);
    const copilot = await generateCopilotResponse({
      message: req.message,
      result: activeResult,
      appliedPatch: parsedPatch ?? undefined,
      persistedRule: learnedRule,
      ai: this.env.AI,
      allowAi,
    });

    const entitlement =
      copilot.tokensUsed > 0
        ? this.store.recordAiTokensUsed(req.workspaceId, copilot.tokensUsed)
        : this.store.getEntitlement(req.workspaceId);

    return {
      ok: true,
      reply: copilot.reply,
      learnedRule,
      updatedResult: activeResult,
      entitlement,
      vendorRules: this.store.listVendorRules(),
      tokensUsed: copilot.tokensUsed,
      usedWorkersAi: copilot.usedWorkersAi,
    };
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

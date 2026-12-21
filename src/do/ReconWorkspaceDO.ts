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

  // One atomic claim per order, independent of workspace mapping and entitlement changes.
  async claimPaidOrder(key: string): Promise<boolean> {
    return this.ctx.storage.sql.exec(
      `INSERT INTO billing_events (event_id, provider, event_type, workspace_id, processed_at)
       VALUES (?, 'polar', 'checkout_paid', 'telemetry', ?)
       ON CONFLICT(event_id) DO NOTHING RETURNING event_id`,
      key, new Date().toISOString()
    ).toArray().length === 1;
  }

  async getPolarState() {
    return this.store.getPolarState();
  }

  // Checkout links do not necessarily carry workspace metadata. Follow the
  // customer identity established by Polar, never a client-provided customer ID.
  private async refreshPolar(workspaceId: string) {
    const current = this.store.getPolarState();
    if (!current?.customerId) return;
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
          "Your free 1st vendor statement reconciliation has been used on this workspace. Upgrade to ClearRecon Pro ($49/mo — vs Lightyear £130–£279/mo) for unlimited supplier statements, learned vendor rules, and Google Sheets sync.",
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

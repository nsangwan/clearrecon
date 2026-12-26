import { runCapture } from "../src/runEval";
import { describe, expect, it, vi } from "vitest";
import {
  generateCopilotResponse,
  parseVendorRuleIntent,
  type LearnedRulePatch,
} from "../src/ai/copilot";
import {
  buildDisputePacketFromResult,
  WorkspaceStore,
  type DisputePacket,
  type StoredReconSession,
  type SupplierResponseNote,
} from "../src/do/workspaceStore";
import type {
  ChatSteerRpcRequest,
  ReconcileRpcRequest,
} from "../src/do/ReconWorkspaceDO";
import {
  DEMO_INR_STATEMENT_CSV,
  DEMO_LEDGERS,
  DEMO_RAW_UNSTRUCTURED_STATEMENT_TEXT,
  DEMO_STATEMENT_CSV,
  DEMO_XERO_LEDGER_CSV,
} from "../src/engine/demo";
import { reconcileStatementVsLedger } from "../src/engine/reconcile";
import worker from "../src/index";
import { reportOps, shouldReportToSentry } from "../src/opsTelemetry";
import { computeHmacSha256 } from "../src/webhooks/verify";
import { createNodeSqliteStorage } from "./helpers/sqliteMock";

/**
 * In-process SQLite-backed DurableObjectNamespace harness matching ReconWorkspaceDO RPC methods
 * so every HTTP route in src/index.ts is integration-tested end-to-end against real SQLite!
 */
function createMockWorkerEnv(overrides?: Record<string, string>) {
  const stores = new Map<string, WorkspaceStore>();

  function getStore(name: string): WorkspaceStore {
    let st = stores.get(name);
    if (!st) {
      st = new WorkspaceStore(createNodeSqliteStorage(), 75_000);
      st.initSchema();
      stores.set(name, st);
    }
    return st;
  }

  const aiMock = {
    async run() {
      return {
        response: "Verified via deterministic engine: missing INV-00914 and INV-00918 explain $795.00.",
        usage: { total_tokens: 180 },
      };
    },
  };

  const doNamespace = {
    getByName(name: string) {
      const store = getStore(name);
      return {
        enqueuePaidOrder: vi.fn(),
        consumeStatement: store.checkAndRecordStatementUsage.bind(store),
        getPolarState: store.getPolarState.bind(store),
        async redeemExportCredit(workspaceId: string, sessionId: string) {
          const claimed = store.redeemAnyPackCreditAtomic(sessionId);
          return {
            allowed: Boolean(claimed),
            orderKey: claimed?.orderKey,
            entitlement: store.getEntitlement(workspaceId),
          };
        },
        async getStatus(workspaceId: string) {
          return {
            entitlement: store.getEntitlement(workspaceId),
            vendorRules: store.listVendorRules(),
          };
        },
        async checkAiBudget(workspaceId: string, est = 1200) {
          return {
            allowed: store.canConsumeAiTokens(workspaceId, est),
            entitlement: store.getEntitlement(workspaceId),
          };
        },
        async recordAiUsage(workspaceId: string, tokens: number) {
          return store.recordAiTokensUsed(workspaceId, tokens);
        },
        async runReconciliation(req: ReconcileRpcRequest) {
          const usage = store.checkAndRecordStatementUsage({
            workspaceId: req.workspaceId,
            statementFingerprint: req.statementFingerprint,
            isDemo: Boolean(req.isDemo),
            licensed: req.licensed,
          });
          if (!usage.allowed) {
            return {
              ok: false as const,
              code: "PAYWALL_UPGRADE_REQUIRED" as const,
              message: "Upgrade to ClearRecon Pro ($49/mo) for unlimited statements.",
              entitlement: usage.entitlement,
            };
          }
          const rule = store.findVendorRule(req.vendorName);
          const result = reconcileStatementVsLedger({
            vendorName: req.vendorName,
            currency: req.currency,
            statementCutoffDate: req.statementCutoffDate,
            statementOpeningCents: req.statementOpeningCents,
            ledgerOpeningCents: req.ledgerOpeningCents,
            detectedLedgerFormat: req.detectedLedgerFormat,
            statementLines: req.statementLines,
            ledgerLines: req.ledgerLines,
            vendorRule: rule,
            warnings: req.warnings,
          });
          const sessionId = req.sessionId || "sess_test_1";
          const now = new Date().toISOString();
          const sess: StoredReconSession = {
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
            createdAt: now,
            updatedAt: now,
          };
          store.saveSession(sess);
          return {
            ok: true as const,
            sessionId,
            result,
            entitlement: usage.entitlement,
            vendorRules: store.listVendorRules(),
          };
        },
        async getSession(sessionId: string) {
          return store.getSession(sessionId);
        },
        async upsertRuleAndRerun(workspaceId: string, patch: LearnedRulePatch, sessionId?: string) {
          const rule = store.upsertVendorRule(patch);
          const sess = sessionId ? store.getSession(sessionId) : null;
          let updatedResult;
          if (sess) {
            updatedResult = reconcileStatementVsLedger({
              vendorName: sess.vendorName,
              currency: sess.currency,
              statementCutoffDate: sess.statementCutoffDate,
              statementLines: sess.statementLines,
              ledgerLines: sess.ledgerLines,
              vendorRule: rule,
            });
            store.saveSession({ ...sess, result: updatedResult });
          }
          return {
            rule,
            updatedResult,
            vendorRules: store.listVendorRules(),
            entitlement: store.getEntitlement(workspaceId),
          };
        },
        async deleteRule(workspaceId: string, ruleId: string) {
          store.deleteVendorRule(ruleId);
          return {
            vendorRules: store.listVendorRules(),
            entitlement: store.getEntitlement(workspaceId),
          };
        },
        async chatAndSteer(req: ChatSteerRpcRequest) {
          const sess = store.getSession(req.sessionId);
          if (!sess) {
            return {
              ok: false,
              error: "Session not found",
              reply: "",
              entitlement: store.getEntitlement(req.workspaceId),
              vendorRules: store.listVendorRules(),
              tokensUsed: 0,
              usedWorkersAi: false,
            };
          }
          const patch = parseVendorRuleIntent(req.message, sess.vendorName);
          let learnedRule;
          let activeResult = sess.result;
          if (patch) {
            learnedRule = store.upsertVendorRule(patch);
            activeResult = reconcileStatementVsLedger({
              vendorName: sess.vendorName,
              currency: sess.currency,
              statementCutoffDate: sess.statementCutoffDate,
              statementLines: sess.statementLines,
              ledgerLines: sess.ledgerLines,
              vendorRule: learnedRule,
            });
            store.saveSession({ ...sess, result: activeResult });
          }
          const copilot = await generateCopilotResponse({
            message: req.message,
            result: activeResult,
            appliedPatch: patch ?? undefined,
            persistedRule: learnedRule,
            ai: aiMock,
            allowAi: true,
          });
          return {
            ok: true,
            reply: copilot.reply,
            learnedRule,
            updatedResult: activeResult,
            entitlement: store.getEntitlement(req.workspaceId),
            vendorRules: store.listVendorRules(),
            tokensUsed: copilot.tokensUsed,
            usedWorkersAi: copilot.usedWorkersAi,
          };
        },
        async saveDisputePacket(packet: DisputePacket) {
          return store.saveDisputePacket(packet);
        },
        async createDisputeFromSession(opts: {
          shareToken: string;
          workspaceId: string;
          sessionId?: string;
          companyName: string;
          contactEmail?: string;
          directResult?: StoredReconSession["result"];
        }) {
          const res = opts.directResult || (opts.sessionId ? store.getSession(opts.sessionId)?.result : undefined);
          if (!res) return null;
          const pkt = buildDisputePacketFromResult({
            shareToken: opts.shareToken,
            workspaceId: opts.workspaceId,
            sessionId: opts.sessionId,
            companyName: opts.companyName,
            contactEmail: opts.contactEmail,
            result: res,
          });
          return store.saveDisputePacket(pkt);
        },
        async getDisputePacket(shareToken: string) {
          return store.getDisputePacket(shareToken);
        },
        async addSupplierResponse(
          shareToken: string,
          input: {
            authorName: string;
            statusTag: SupplierResponseNote["statusTag"];
            message: string;
          }
        ) {
          return store.addSupplierResponse(shareToken, input);
        },
        async applyBillingWebhook(opts: {
          eventId: string;
          provider: "polar" | "dodo";
          eventType: string;
          workspaceId: string;
          customerId?: string;
        }) {
          return store.applyBillingWebhook(opts);
        },
      };
    },
  };

  const envObj = {
    AI: aiMock,
    APP_NAME: "ClearRecon",
    PUBLIC_BASE_URL: "https://clearrecon.pistacks.com",
    PRO_PRICE_MONTHLY_USD: "49",
    DEFAULT_MONTHLY_AI_TOKEN_CAP: "75000",
    RECON_WORKSPACE: doNamespace,
    ...(overrides ?? {}),
  } as unknown as Env;

  const ctx = {
    waitUntil(p: Promise<unknown>) {
      void p;
    },
    passThroughOnException() {},
  } as unknown as ExecutionContext;

  return { env: envObj, ctx };
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

describe("Worker HTTP Routes, Billing Webhooks & Shareable Dispute Packet Flow", () => {
  it("renders /, /sheets-addon, /privacy, /terms, /support, and /api/health with 200 OK", async () => {
    const { env, ctx } = createMockWorkerEnv();
    for (const path of ["/", "/sheets-addon", "/privacy", "/terms", "/support"]) {
      const res = await worker.fetch(new Request(`https://clearrecon.test${path}`), env, ctx);
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain("ClearRecon");
    }

    const health = await worker.fetch(new Request("https://clearrecon.test/api/health"), env, ctx);
    expect(health.status).toBe(200);
    const hJson = (await health.json()) as { ok: boolean };
    expect(hJson.ok).toBe(true);
  });

  it.each(["clearrecon.preps.in", "clearrecon.pistacks.com"])("extracts statement lines via POST /api/v1/extract-statement on %s", async (host) => {
    const { env, ctx } = createMockWorkerEnv();
    const res = await worker.fetch(
      new Request(`https://${host}/api/v1/extract-statement`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Workspace-Id": "ws_ext_1" },
        body: JSON.stringify({ rawText: DEMO_RAW_UNSTRUCTURED_STATEMENT_TEXT }),
      }),
      env,
      ctx
    );

    expect(res.status).toBe(200);
    const data = (await res.json()) as {
      ok: boolean;
      extracted: { lines: unknown[]; balanceEquationVerified: boolean };
    };
    expect(data.ok).toBe(true);
    expect(data.extracted.lines).toHaveLength(11);
    expect(data.extracted.balanceEquationVerified).toBe(true);
  });

  it("runs POST /api/v1/reconcile, steers vendor rules via POST /api/v1/chat, and exports Xero CSV", async () => {
    const { env, ctx } = createMockWorkerEnv();

    const recResp = await worker.fetch(
      new Request("https://clearrecon.test/api/v1/reconcile", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Workspace-Id": "ws_flow_1" },
        body: JSON.stringify({
          vendorName: "DHL Express Global",
          currency: "USD",
          statementCutoffDate: "2026-11-30",
          statementCsv: DEMO_STATEMENT_CSV,
          ledgerCsv: DEMO_XERO_LEDGER_CSV,
        }),
      }),
      env,
      ctx
    );
    expect(recResp.status).toBe(200);
    const recData = (await recResp.json()) as {
      ok: boolean;
      sessionId: string;
      result: { balanceProof: { isPennyExact: boolean; targetGapCents: number } };
    };
    expect(recData.ok).toBe(true);
    expect(recData.result.balanceProof.isPennyExact).toBe(true);
    expect(recData.result.balanceProof.targetGapCents).toBe(258250);

    // Steer rule via /api/v1/chat
    const chatResp = await worker.fetch(
      new Request("https://clearrecon.test/api/v1/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Workspace-Id": "ws_flow_1" },
        body: JSON.stringify({
          sessionId: recData.sessionId,
          message:
            "For vendor DHL, auto-write-off wire fee variances under $15 to Bank Charges and ignore payments dated within 3 days of statement cutoff",
        }),
      }),
      env,
      ctx
    );
    expect(chatResp.status).toBe(200);
    const chatData = (await chatResp.json()) as {
      ok: boolean;
      updatedResult: { summary: { autoWrittenOffCount: number; cutoffExplainedPaymentsCount: number } };
    };
    expect(chatData.ok).toBe(true);
    expect(chatData.updatedResult.summary.autoWrittenOffCount).toBe(1);
    expect(chatData.updatedResult.summary.cutoffExplainedPaymentsCount).toBe(1);

    // Export CSV
    const csvResp = await worker.fetch(
      new Request("https://clearrecon.test/api/v1/export-csv", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Workspace-Id": "ws_flow_1" },
        body: JSON.stringify({ sessionId: recData.sessionId, target: "XERO" }),
      }),
      env,
      ctx
    );
    expect(csvResp.status).toBe(402);
    expect(await csvResp.json()).toMatchObject({ upgrade: { monthlyUsd: 49 } });
  });

  it("creates Shareable Dispute Packet, renders viral HTML page, and logs 1-click supplier response", async () => {
    const { env, ctx } = createMockWorkerEnv();

    const createResp = await worker.fetch(
      new Request("https://clearrecon.test/api/v1/disputes", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Workspace-Id": "ws_disp_1" },
        body: JSON.stringify({
          vendorName: "DHL Express Global",
          companyName: "Acme Manufacturing Ltd",
          statementCsv: DEMO_STATEMENT_CSV,
          ledgerCsv: DEMO_XERO_LEDGER_CSV,
        }),
      }),
      env,
      ctx
    );
    expect(createResp.status).toBe(200);
    const created = (await createResp.json()) as {
      ok: boolean;
      shareToken: string;
      shareUrl: string;
    };
    expect(created.ok).toBe(true);
    expect(created.shareToken).toMatch(/^cr_/);

    // View public HTML packet
    const htmlView = await worker.fetch(
      new Request(`https://clearrecon.test/dispute/${created.shareToken}`),
      env,
      ctx
    );
    expect(htmlView.status).toBe(200);
    const packetHtml = await htmlView.text();
    expect(packetHtml).toContain("Prepared &amp; penny-verified with ClearRecon");
    expect(packetHtml).toContain("INV-00914");

    // Supplier posts 1-click response
    const respondResp = await worker.fetch(
      new Request(`https://clearrecon.test/api/v1/disputes/${created.shareToken}/respond`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          authorName: "DHL Collections",
          statusTag: "PDF_SENT",
          message: "Sent PDF copies for INV-00914 and INV-00918.",
        }),
      }),
      env,
      ctx
    );
    expect(respondResp.status).toBe(200);
    const respondData = (await respondResp.json()) as {
      ok: boolean;
      packet: { supplierResponses: { statusTag: string }[] };
    };
    expect(respondData.packet.supplierResponses).toHaveLength(1);
    expect(respondData.packet.supplierResponses[0].statusTag).toBe("PDF_SENT");
  });

  const granted = {
    customer_id: "customer",
    benefit_id: "a0e4d869-d62e-4e86-9392-dfbf659c447d",
    status: "granted",
    expires_at: null,
  };

  it.each([
    [200, granted, 200],
    [200, { ...granted, expires_at: "2099-01-01T00:00:00Z" }, 200],
    [403, granted, 402],
    [200, { ...granted, benefit_id: "other" }, 402],
    [200, { ...granted, status: "revoked" }, 402],
    [200, { ...granted, expires_at: "2020-01-01T00:00:00Z" }, 402],
    [200, { ...granted, expires_at: "invalid" }, 402],
    [503, granted, 503],
  ] as const)("validates Polar response %i %j before granting Pro", async (status, license, expected) => {
    const { env, ctx } = createMockWorkerEnv();
    const headers = { "X-Workspace-Id": "ws_license", "Content-Type": "application/json" };
    const polar = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json(license, { status }));
    try {
      const response = await worker.fetch(
        new Request("https://clearrecon.test/api/v1/billing/activate-license", {
          method: "POST", headers, body: JSON.stringify({ licenseKey: " CRCN-test " }),
        }), env, ctx
      );
      expect(polar).toHaveBeenCalledWith(
        "https://api.polar.sh/v1/customer-portal/license-keys/validate",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({
            key: "CRCN-test",
            organization_id: "2ac2e0b7-0186-4cc8-bf1c-108d1e3171ab",
            benefit_id: granted.benefit_id,
          }),
        })
      );
      expect(response.status).toBe(expected);
      if (expected === 200) {
        expect(await response.json()).toEqual({ ok: true, workspaceId: "ws_license", plan: "pro" });
      }
      const workspace = await worker.fetch(
        new Request("https://clearrecon.test/api/v1/workspace", { headers }), env, ctx
      );
      expect(await workspace.json()).toMatchObject({
        entitlement: { plan: expected === 200 ? "PRO" : "FREE" },
      });
    } finally {
      polar.mockRestore();
    }
  });

  it.each([
    ["decoded", { product_id: "other", metadata: { workspace_id: "ws_other" } }, { ignored: "other_product" }],
    ["decoded", { external_customer_id: "customer" }, { ignored: "other_product" }],
    ["raw", { product_id: "3d3d32b0-f66f-4bc8-8ace-c9241ff8b1a7" }, { mode: "license_key_activation" }],
  ] as const)("acknowledges signed Polar events with %s whsec_ bytes", async (encoding, data, result) => {
    const secret = "whsec_" + btoa("test-secret");
    const { env, ctx } = createMockWorkerEnv({ POLAR_WEBHOOK_SECRET: secret });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const body = JSON.stringify({ type: "order.paid", data });
    const signature = await computeHmacSha256(
      new TextEncoder().encode(encoding === "raw" ? secret : "test-secret"),
      `msg_test.${timestamp}.${body}`
    );
    const response = await worker.fetch(
      new Request("https://clearrecon.test/api/webhooks/polar", {
        method: "POST", body,
        headers: {
          "webhook-id": "msg_test",
          "webhook-timestamp": timestamp,
          "webhook-signature": "v1,invalid v2,ignored v1," + bytesToBase64(signature),
        },
      }), env, ctx
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, ...result });
  });

  it("enforces 402 paywall on 2nd custom statement and unlocks PRO via HMAC-signed Polar.sh webhook", async () => {
    const testPolarSecret = "polar_test_wh_secret_99123";
    const { env, ctx } = createMockWorkerEnv({ POLAR_WEBHOOK_SECRET: testPolarSecret });

    // 1st custom statement -> 200 OK
    const stmt1 = `Date,Ref,Type,Debit\n2026-11-01,INV-A1,INVOICE,100.00`;
    const led1 = `Date,Ref,Type,Amount\n2026-11-01,INV-A1,INVOICE,100.00`;
    const r1 = await worker.fetch(
      new Request("https://clearrecon.test/api/v1/reconcile", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Workspace-Id": "ws_billing_1" },
        body: JSON.stringify({ vendorName: "Vendor A", statementCsv: stmt1, ledgerCsv: led1 }),
      }),
      env,
      ctx
    );
    expect(r1.status).toBe(200);

    // 2nd distinct custom statement -> 402 Payment Required
    const stmt2 = `Date,Ref,Type,Debit\n2026-11-02,INV-B2,INVOICE,250.00`;
    const led2 = `Date,Ref,Type,Amount\n2026-11-02,INV-B2,INVOICE,250.00`;
    const r2 = await worker.fetch(
      new Request("https://clearrecon.test/api/v1/reconcile", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Workspace-Id": "ws_billing_1" },
        body: JSON.stringify({ vendorName: "Vendor B", statementCsv: stmt2, ledgerCsv: led2 }),
      }),
      env,
      ctx
    );
    expect(r2.status).toBe(402);

    // Forged Polar webhook signature -> 401 Unauthorized
    const webhookBody = JSON.stringify({
      type: "subscription.active",
      data: {
        product_id: "3d3d32b0-f66f-4bc8-8ace-c9241ff8b1a7",
        customer_id: "cust_polar_123",
        metadata: { workspace_id: "ws_billing_1" },
      },
    });
    const forgedResp = await worker.fetch(
      new Request("https://clearrecon.test/api/webhooks/polar", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "webhook-id": "msg_polar_001",
          "webhook-timestamp": String(Math.floor(Date.now() / 1000)),
          "webhook-signature": "v1,forgedsignaturebase64==",
        },
        body: webhookBody,
      }),
      env,
      ctx
    );
    expect(forgedResp.status).toBe(401);

    // Valid Standard Webhooks HMAC-SHA256 Polar signature -> 200 OK & PRO upgrade
    const ts = String(Math.floor(Date.now() / 1000));
    const msgId = "msg_polar_valid_001";
    const sigBytes = await computeHmacSha256(
      new TextEncoder().encode(testPolarSecret),
      `${msgId}.${ts}.${webhookBody}`
    );
    const validSig = `v1,${bytesToBase64(sigBytes)}`;

    const validResp = await worker.fetch(
      new Request("https://clearrecon.test/api/webhooks/polar", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "webhook-id": msgId,
          "webhook-timestamp": ts,
          "webhook-signature": validSig,
        },
        body: webhookBody,
      }),
      env,
      ctx
    );
    expect(validResp.status).toBe(200);
    const whData = (await validResp.json()) as {
      ok: boolean;
      entitlement: { plan: string };
    };
    expect(whData.entitlement.plan).toBe("PRO");

    // Now 2nd distinct custom statement succeeds 200 OK on PRO!
    const r3 = await worker.fetch(
      new Request("https://clearrecon.test/api/v1/reconcile", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Workspace-Id": "ws_billing_1" },
        body: JSON.stringify({ vendorName: "Vendor B", statementCsv: stmt2, ledgerCsv: led2 }),
      }),
      env,
      ctx
    );
    expect(r3.status).toBe(200);
  });

  it("verifies Dodo Payments HMAC-SHA256 webhook activation and cancellation lifecycle", async () => {
    const testDodoSecret = "dodo_test_wh_secret_55443";
    const { env, ctx } = createMockWorkerEnv({ DODO_WEBHOOK_SECRET: testDodoSecret });

    const ts = String(Math.floor(Date.now() / 1000));
    const activateBody = JSON.stringify({
      type: "subscription.active",
      data: {
        customer_id: "dodo_cust_77",
        metadata: { workspace_id: "ws_dodo_1" },
      },
    });
    const activateSig = bytesToBase64(
      await computeHmacSha256(
        new TextEncoder().encode(testDodoSecret),
        `msg_dodo_1.${ts}.${activateBody}`
      )
    );

    const actResp = await worker.fetch(
      new Request("https://clearrecon.test/api/webhooks/dodo", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "webhook-id": "msg_dodo_1",
          "webhook-timestamp": ts,
          "webhook-signature": `v1,${activateSig}`,
        },
        body: activateBody,
      }),
      env,
      ctx
    );
    expect(actResp.status).toBe(200);
    const actData = (await actResp.json()) as { entitlement: { plan: string } };
    expect(actData.entitlement.plan).toBe("PRO");

    // Cancellation downgrades back to FREE
    const cancelBody = JSON.stringify({
      type: "subscription.cancelled",
      data: { metadata: { workspace_id: "ws_dodo_1" } },
    });
    const cancelSig = bytesToBase64(
      await computeHmacSha256(
        new TextEncoder().encode(testDodoSecret),
        `msg_dodo_2.${ts}.${cancelBody}`
      )
    );
    const cancelResp = await worker.fetch(
      new Request("https://clearrecon.test/api/webhooks/dodo", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "webhook-id": "msg_dodo_2",
          "webhook-timestamp": ts,
          "webhook-signature": `v1,${cancelSig}`,
        },
        body: cancelBody,
      }),
      env,
      ctx
    );
    expect(cancelResp.status).toBe(200);
    const cancelData = (await cancelResp.json()) as { entitlement: { plan: string } };
    expect(cancelData.entitlement.plan).toBe("FREE");
  });

  it("supports typed JSON statementLines/ledgerLines on POST /api/v1/reconcile", async () => {
    const { env, ctx } = createMockWorkerEnv();
    const resp = await worker.fetch(
      new Request("https://clearrecon.test/api/v1/reconcile", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Workspace-Id": "ws_json_lines" },
        body: JSON.stringify({
          vendorName: "JSON API Supplier",
          currency: "GBP",
          statementLines: [
            { date: "2026-11-02", reference: "INV-0077", type: "INVOICE", amount: "499.99" },
            { date: "2026-11-05", reference: "INV-0078", type: "INVOICE", amount: "120.01" },
          ],
          ledgerLines: [
            { date: "2026-11-02", reference: "77", type: "INVOICE", amount: "499.99" },
          ],
        }),
      }),
      env,
      ctx
    );

    expect(resp.status).toBe(200);
    const data = (await resp.json()) as {
      ok: boolean;
      result: { currency: string; balanceProof: { missingInvoicesCents: number; isPennyExact: boolean } };
    };
    expect(data.ok).toBe(true);
    expect(data.result.currency).toBe("GBP");
    expect(data.result.balanceProof.missingInvoicesCents).toBe(12001);
    expect(data.result.balanceProof.isPennyExact).toBe(true);
  });

  it("manages vendor rules CRUD via POST /api/v1/rules, GET /api/v1/workspace, and DELETE /api/v1/rules/:id", async () => {
    const { env, ctx } = createMockWorkerEnv();
    const createRule = await worker.fetch(
      new Request("https://clearrecon.test/api/v1/rules", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Workspace-Id": "ws_rules_crud" },
        body: JSON.stringify({
          vendorName: "FedEx Freight",
          maxWriteOffCents: 2000,
          writeOffAccount: "Bank Fees",
          cutoffIgnoreDays: 4,
        }),
      }),
      env,
      ctx
    );
    expect(createRule.status).toBe(200);
    const createdJson = (await createRule.json()) as { rule: { id: string } };
    expect(createdJson.rule.id).toMatch(/^rule_/);

    const statusResp = await worker.fetch(
      new Request("https://clearrecon.test/api/v1/workspace", {
        headers: { "X-Workspace-Id": "ws_rules_crud" },
      }),
      env,
      ctx
    );
    const statusJson = (await statusResp.json()) as { vendorRules: unknown[] };
    expect(statusJson.vendorRules).toHaveLength(1);

    const delResp = await worker.fetch(
      new Request(`https://clearrecon.test/api/v1/rules/${createdJson.rule.id}`, {
        method: "DELETE",
        headers: { "X-Workspace-Id": "ws_rules_crud" },
      }),
      env,
      ctx
    );
    expect(delResp.status).toBe(200);
    const delJson = (await delResp.json()) as { vendorRules: unknown[] };
    expect(delJson.vendorRules).toHaveLength(0);
  });

  it("supports GET /dispute/:token?format=json and returns 404 for unknown dispute token", async () => {
    const { env, ctx } = createMockWorkerEnv();
    const missing = await worker.fetch(
      new Request("https://clearrecon.test/dispute/cr_nonexistenttoken99"),
      env,
      ctx
    );
    expect(missing.status).toBe(404);

    const createResp = await worker.fetch(
      new Request("https://clearrecon.test/api/v1/disputes", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Workspace-Id": "ws_disp_json" },
        body: JSON.stringify({
          vendorName: "DHL Express",
          statementCsv: DEMO_STATEMENT_CSV,
          ledgerCsv: DEMO_XERO_LEDGER_CSV,
        }),
      }),
      env,
      ctx
    );
    const { shareToken } = (await createResp.json()) as { shareToken: string };

    const jsonPacketResp = await worker.fetch(
      new Request(`https://clearrecon.test/dispute/${shareToken}?format=json`),
      env,
      ctx
    );
    expect(jsonPacketResp.status).toBe(200);
    const jsonPacket = (await jsonPacketResp.json()) as {
      ok: boolean;
      packet: { vendorName: string };
    };
    expect(jsonPacket.ok).toBe(true);
    expect(jsonPacket.packet.vendorName).toBe("DHL Express");
  });

  it("fails closed with 503 when webhook secret is unconfigured and rejects stale replay timestamps (>300s)", async () => {
    const { env: unconfiguredEnv, ctx } = createMockWorkerEnv();
    const noSecretResp = await worker.fetch(
      new Request("https://clearrecon.test/api/webhooks/polar", {
        method: "POST",
        body: "{}", headers: { "webhook-signature": "v1,invalid" },
      }),
      unconfiguredEnv,
      ctx
    );
    expect(noSecretResp.status).toBe(503);

    const secret = "replay_test_secret";
    const { env: configuredEnv } = createMockWorkerEnv({ POLAR_WEBHOOK_SECRET: secret });
    const staleTs = String(Math.floor(Date.now() / 1000) - 900); // 15 minutes old
    const body = JSON.stringify({
      type: "subscription.active",
      data: { metadata: { workspace_id: "ws_replay" } },
    });
    const staleSig = bytesToBase64(
      await computeHmacSha256(
        new TextEncoder().encode(secret),
        `msg_stale.${staleTs}.${body}`
      )
    );
    const staleResp = await worker.fetch(
      new Request("https://clearrecon.test/api/webhooks/polar", {
        method: "POST",
        headers: {
          "webhook-id": "msg_stale",
          "webhook-timestamp": staleTs,
          "webhook-signature": `v1,${staleSig}`,
        },
        body,
      }),
      configuredEnv,
      ctx
    );
    expect(staleResp.status).toBe(401);
  });

  it("handles CORS OPTIONS preflight cleanly for Google Sheets Add-on requests", async () => {
    const { env, ctx } = createMockWorkerEnv();
    const opt = await worker.fetch(
      new Request("https://clearrecon.test/api/v1/reconcile", { method: "OPTIONS" }),
      env,
      ctx
    );
    expect(opt.status).toBe(204);
    expect(opt.headers.get("Access-Control-Allow-Origin")).toBe("*");
  });

  it("embeds ops.pistacks.com/beacon.js + 1-click data-ops-report and emits funnel/friction telemetry", async () => {
    const { env } = createMockWorkerEnv();
    const pending: Promise<unknown>[] = [];
    const ctx = {
      waitUntil(p: Promise<unknown>) {
        pending.push(p);
      },
      passThroughOnException() {},
    } as unknown as ExecutionContext;

    const homeRes = await worker.fetch(new Request("https://clearrecon.test/"), env, ctx);
    const homeHtml = await homeRes.text();
    expect(homeHtml).toContain("script.src = 'https://ops.pistacks.com/beacon.js'");
    expect(homeHtml).toContain("document.visibilityState !== 'visible' || document.prerendering");
    expect(homeHtml).not.toContain("data-ops-upgrade");
    expect(homeHtml).toContain("data-ops-report");

    const captured: any[] = [];
    const sentryEnvelopes: string[] = [];
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (urlStr === "https://ops.pistacks.com/v1/ingest") {
        captured.push(JSON.parse(String(init?.body ?? "{}")));
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (urlStr.includes("o4511750465650688.ingest.de.sentry.io/api/4512593906761808/envelope/")) {
        sentryEnvelopes.push(String(init?.body ?? ""));
        return new Response(JSON.stringify({ id: "00000000000000000000000000000000" }), { status: 200 });
      }
      throw new Error("Unexpected outbound request");
    });

    try {
      await worker.fetch(
        new Request("https://clearrecon.pistacks.com/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-ops-telemetry-test": "1",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: "mcp-ops-1",
            method: "tools/call",
            params: {
              name: "reconcile_vendor_statement",
              arguments: {
                vendorName: "Test Supplier",
                statementLines: [{ date: "2026-11-01", reference: "INV-1", type: "INVOICE", amount: "100.00" }],
                ledgerLines: [],
              },
            },
          }),
        }),
        env,
        ctx
      );

      await worker.fetch(
        new Request("https://clearrecon.pistacks.com/api/v1/reconcile", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-ops-telemetry-test": "1",
          },
          body: JSON.stringify({ statementCsv: "", ledgerCsv: "" }),
        }),
        env,
        ctx
      );

      const post = (path: string, body: unknown) => worker.fetch(
        new Request("https://clearrecon.pistacks.com/api/v1/" + path, {
          method: "POST",
          headers: {
            "x-ops-telemetry-test": "1",
            "Content-Type": "application/json",
            "X-Workspace-Id": "ws_ops_test",
          },
          body: JSON.stringify(body),
        }), env, ctx
      );
      expect((await post("extract-statement", { rawText: " " })).status).toBe(400);
      const stages = (route: string) => captured
        .filter(e => e.route === route && e.kind === "funnel")
        .map(e => e.stage);
      expect(stages("/mcp")).toEqual(["mcp_call", "real_run", "own_data_success"]);
      expect(stages("/api/v1/extract-statement")).toEqual([]);
      expect(stages("/api/v1/reconcile")).toEqual([]);
      for (const ledgerCsv of [DEMO_XERO_LEDGER_CSV, DEMO_XERO_LEDGER_CSV.replace("1250.00", "1251.00")]) {
        const response = await post("reconcile", { isDemo: true, statementCsv: DEMO_STATEMENT_CSV, ledgerCsv });
        expect(response.status).toBe(200);
      }
      const blocked = await post("reconcile", {
        statementLines: [{ reference: "BLOCKED", amountCents: 500 }],
      });
      expect(blocked.status).toBe(402);
      expect(stages("/api/v1/reconcile")).toEqual(["sample_run", "real_run", "own_data_success"]);

      await Promise.all(pending);

      expect(captured).toContainEqual(
        expect.objectContaining({
          app: "clearrecon",
          kind: "funnel",
          stage: "mcp_call",
          route: "/mcp",
          context: "reconcile_vendor_statement",
        })
      );
      expect(captured).toContainEqual(
        expect.objectContaining({
          app: "clearrecon",
          kind: "funnel",
          stage: "real_run",
          route: "/api/v1/reconcile",
        })
      );
      expect(captured).not.toContainEqual(
        expect.objectContaining({
          app: "clearrecon",
          kind: "friction",
          route: "/api/v1/reconcile",
          category: "verifier_fail",
          rule: "PARSE_EMPTY_LINES",
        })
      );
      expect(captured).not.toContainEqual(
        expect.objectContaining({
          app: "clearrecon",
          kind: "friction",
          route: "/api/v1/extract-statement",
          category: "verifier_fail",
          rule: "MISSING_RAW_TEXT",
        })
      );
      const sentryEvents = sentryEnvelopes.map(body => JSON.parse(body.split("\n")[2]));
      const sentryRules = sentryEvents.map(ev => ev.tags?.rule).filter(Boolean);
      expect(sentryRules).not.toContain("MISSING_RAW_TEXT");
      expect(sentryRules).not.toContain("PARSE_EMPTY_LINES");
    } finally {
      spy.mockRestore();
    }
  });

  it("returns HTTP 400 for MISSING_RAW_TEXT without probe telemetry while suppressing invalid-row friction and keeping 5xx Sentry capture intact", async () => {
    const { env } = createMockWorkerEnv();
    const checkoutUrl = "https://clearrecon.pistacks.com/checkout/pack19";
    Object.assign(env, { POLAR_CHECKOUT_URL: "https://buy.polar.sh/test-checkout" });
    const pending: Promise<unknown>[] = [];
    const ctx = {
      waitUntil(p: Promise<unknown>) {
        pending.push(p);
      },
      passThroughOnException() {},
    } as unknown as ExecutionContext;

    const opsEvents: any[] = [];
    const sentryEvents: any[] = [];
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (urlStr === "https://ops.pistacks.com/v1/ingest") {
        opsEvents.push(JSON.parse(String(init?.body ?? "{}")));
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (urlStr.includes("o4511750465650688.ingest.de.sentry.io/api/4512593906761808/envelope/")) {
        sentryEvents.push(JSON.parse(String(init?.body ?? "").split("\n")[2]));
        return new Response(JSON.stringify({ id: "00000000000000000000000000000000" }), { status: 200 });
      }
      throw new Error(`Unexpected outbound request: ${urlStr}`);
    });

    try {
      const res = await worker.fetch(
        new Request("https://clearrecon.pistacks.com/api/v1/extract-statement", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-ops-telemetry-test": "1",
          },
          body: JSON.stringify({}),
        }),
        env,
        ctx
      );
      expect(res.status).toBe(400);
      const body = (await res.json()) as { ok: boolean; error: string };
      expect(body.ok).toBe(false);
      expect(body.error).toContain("Missing rawText");
      const minimalExample = { rawText: "2026-03-31 INV-1001 1250.00", defaultCurrency: "USD" };
      expect(body).toMatchObject({
        example: minimalExample,
        repairHint: {
          rule: "MISSING_RAW_TEXT", minimalExample, checkoutUrl,
          wiseB2bInvoiceUrl: "https://clearrecon.pistacks.com/pricing#upgrade-pro",
        },
        proUpgrade: { checkoutUrl, wiseB2bInvoiceEndpoint: "https://clearrecon.pistacks.com/api/v1/lead" },
      });

      const mcpInvalidRes = await worker.fetch(
        new Request("https://clearrecon.pistacks.com/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-ops-telemetry-test": "1",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: "mcp-invalid-1",
            method: "tools/call",
            params: {
              name: "reconcile_vendor_statement",
              arguments: { statementLines: [{ reference: "INV-1", amount: "bad" }] },
            },
          }),
        }),
        env,
        ctx
      );
      expect(mcpInvalidRes.status).toBe(200);

      await Promise.all(pending);

      expect(opsEvents).not.toContainEqual(
        expect.objectContaining({
          app: "clearrecon",
          kind: "friction",
          route: "/api/v1/extract-statement",
          category: "verifier_fail",
          rule: "MISSING_RAW_TEXT",
        })
      );
      expect(opsEvents).not.toContainEqual(
        expect.objectContaining({
          app: "clearrecon",
          kind: "friction",
          route: "/mcp",
          category: "verifier_fail",
          rule: "MCP_PARSE_EMPTY_LINES",
        })
      );
      expect(sentryEvents).toHaveLength(0);

      // Real 5xx / unexpected exceptions still report to Sentry as level=error
      await reportOps(
        {
          app: "clearrecon",
          kind: "error",
          route: "/api/v1/extract-statement",
          errorName: "TypeError",
          message: "Simulated unexpected 5xx failure",
        },
        new Request("https://clearrecon.pistacks.com/api/v1/extract-statement", {
          method: "POST",
          headers: { "x-ops-telemetry-test": "1" },
        })
      );
      expect(sentryEvents).toContainEqual(
        expect.objectContaining({
          level: "error",
          tags: expect.objectContaining({ app: "clearrecon", kind: "error", route: "/api/v1/extract-statement" }),
        })
      );

      // Unit-check shouldReportToSentry rules
      expect(
        shouldReportToSentry({
          app: "clearrecon",
          kind: "friction",
          route: "/api/v1/extract-statement",
          category: "verifier_fail",
          rule: "MISSING_RAW_TEXT",
          message: "empty",
        })
      ).toBe(false);
      expect(
        shouldReportToSentry({
          app: "clearrecon",
          kind: "friction",
          route: "/api/v1/reconcile",
          category: "verifier_fail",
          rule: "PARSE_EMPTY_LINES",
          message: "empty",
        })
      ).toBe(false);
      expect(
        shouldReportToSentry({
          app: "clearrecon",
          kind: "friction",
          route: "/mcp",
          category: "verifier_fail",
          rule: "MCP_PARSE_INVALID_LINES",
          message: "invalid",
        })
      ).toBe(false);
      expect(
        shouldReportToSentry({
          app: "clearrecon",
          kind: "friction",
          route: "/mcp",
          category: "verifier_fail",
          rule: "MCP_INVALID_RECONCILIATION_RESULT",
          message: "invalid",
        })
      ).toBe(false);
      expect(
        shouldReportToSentry({
          app: "clearrecon",
          kind: "friction",
          route: "/",
          category: "client_friction",
          rule: "ANY_CLIENT_RULE",
          message: "client",
        })
      ).toBe(false);
      expect(
        shouldReportToSentry({
          app: "clearrecon",
          kind: "friction",
          route: "/api/v1/reconcile",
          category: "verifier_fail",
          rule: "BALANCE_PROOF_DRIFT",
          message: "drift",
        })
      ).toBe(true);
      expect(
        shouldReportToSentry({
          app: "clearrecon",
          kind: "error",
          route: "/api/v1/reconcile",
          errorName: "Error",
          message: "boom",
        })
      ).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("commercial run telemetry", () => {
  const custom = {
    statementLines: [{ reference: "A17", amountCents: 1234 }],
    ledgerLines: [{ reference: "A17", amountCents: 1234 }],
  };
  const demo = { statementCsv: DEMO_STATEMENT_CSV, ledgerCsv: DEMO_XERO_LEDGER_CSV };
  const success = ["real_run", "own_data_success"];
  const sample = ["sample_run"];
  const mcp = (args: unknown, name = "reconcile_vendor_statement") => ({
    jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args },
  });

  it.each([
    ...Object.entries(DEMO_LEDGERS).map(([key, ledger]) => ({
      label: key + " without demo flag", path: "/api/v1/reconcile",
      body: { statementCsv: key === "tally" ? DEMO_INR_STATEMENT_CSV : DEMO_STATEMENT_CSV, ledgerCsv: ledger.csv },
      expected: sample,
    })),
    { label: "custom lines", path: "/api/v1/reconcile", body: {
      ...custom, workspaceId: "private-workspace", extra: "private-extra",
      statementLines: [{ ...custom.statementLines[0], apiKey: "private-key", description: "Bearer private-token" }],
    }, expected: success },
    ...[true, "true", "1", 1, "yes"].flatMap(isSample => [
      { label: "sample reconciliation " + isSample, path: "/api/v1/reconcile", body: { ...custom, isSample }, expected: sample },
      { label: "sample extraction " + isSample, path: "/api/v1/extract-statement", body: { rawText: "no transactions", isSample }, status: 400, expected: sample },
      { label: "sample MCP " + isSample, path: "/mcp", body: mcp({ ...custom, isSample }), expected: sample },
    ]),
    { label: "sample dispute", path: "/api/v1/disputes", body: {
      ...demo, statementCsv: DEMO_STATEMENT_CSV.replaceAll("00842", "00999"), isSample: "yes",
    }, expected: sample },
    { label: "header sample", path: "/api/v1/reconcile", body: custom, expected: sample, header: true },
    { label: "zero amounts", path: "/api/v1/reconcile", body: { statementLines: [{ amountCents: 0 }] }, expected: [], status: 400 },
    { label: "flagged extraction", path: "/api/v1/extract-statement", body: { isSample: true, rawText: "no transactions" }, status: 400, expected: sample },
    { label: "raw demo", path: "/api/v1/extract-statement", body: { rawText: DEMO_RAW_UNSTRUCTURED_STATEMENT_TEXT }, expected: sample },
    { label: "unbalanced extraction", path: "/api/v1/extract-statement", body: { rawText: DEMO_RAW_UNSTRUCTURED_STATEMENT_TEXT.replace("3,752.50", "3,000.00") }, expected: ["real_run"] },
    { label: "valid extraction", path: "/api/v1/extract-statement", body: { rawText: DEMO_STATEMENT_CSV.replaceAll("00842", "00999") }, expected: success },
    { label: "no extracted lines", path: "/api/v1/extract-statement", body: { rawText: "no transactions" }, status: 400, expected: ["real_run"] },
    { label: "demo MCP", path: "/mcp", body: mcp(demo), expected: sample },
    { label: "MCP error with HTTP 200", path: "/mcp", body: mcp({}), expected: [] },
    { label: "inline summary", path: "/mcp", body: mcp(custom, "summarize_discrepancies"), expected: ["mcp_call", ...success] },
    { label: "real dispute", path: "/api/v1/disputes", body: { ...demo, statementCsv: DEMO_STATEMENT_CSV.replaceAll("00842", "00999") }, expected: success },
    { label: "real MCP", path: "/mcp", body: mcp(custom), expected: ["mcp_call", ...success] },
    { label: "inline dispute", path: "/api/v1/disputes", body: demo, expected: sample },
  ])("$label", async (test) => {
    const { env, ctx } = createMockWorkerEnv({ OPS_EVAL_INGEST_TOKEN: "test" });
    const pending: Promise<unknown>[] = [];
    ctx.waitUntil = promise => { pending.push(promise); };
    const stages: string[] = [];
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      if (url === "https://ops.pistacks.com/v1/ingest") {
        const event = JSON.parse(String(init?.body));
        if (event.kind === "funnel") stages.push(event.stage);
      }
      return new Response();
    });
    try {
      const headers = new Headers({ "x-ops-telemetry-test": "1", "Content-Type": "application/json" });
      if ("header" in test && test.header) headers.set("X-PiStack-Sample", "1");
      const response = await worker.fetch(new Request("https://clearrecon.test" + test.path, {
        method: "POST", headers, body: JSON.stringify(test.body),
      }), env, ctx);
      expect(response.status).toBe("status" in test ? test.status : 200);
      await Promise.all(pending);
      expect(stages).toEqual(test.expected);
      const evals = spy.mock.calls.filter(([url]) => url === "https://ops.pistacks.com/v1/evals/real-runs");
      expect(evals).toHaveLength(stages.includes("real_run") ? 1 : 0);
      if (evals.length) {
        const body = String(evals[0][1]?.body);
        expect(JSON.parse(body).route).toBe(test.path);
        expect(body).not.toMatch(/private-|shareToken|shareUrl|contactEmail/);
      }
    } finally {
      spy.mockRestore();
    }
  });
});

describe("price feedback", () => {
  const submit = (body: string) => {
    const { env, ctx } = createMockWorkerEnv();
    return worker.fetch(new Request("https://clearrecon.test/api/price-feedback", {
      method: "POST", headers: { "Content-Type": "application/json" }, body,
    }), env, ctx);
  };

  it("validates before forwarding and rejects oversized streams", async () => {
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response());
    try {
      for (const input of ["{", "null", "{}", '{"email":"x@y"}', '{"email":"x..y@example.org"}',
        JSON.stringify({ email: "test@example.org", note: "x".repeat(1001) })]) {
        expect((await submit(input)).status).toBe(400);
      }
      expect((await submit("€".repeat(3000))).status).toBe(413);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("pins app and plan and rejects redirects and network failures", async () => {
    const spy = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(null, { status: 202 }))
      .mockResolvedValueOnce(Response.redirect("https://example.org"))
      .mockRejectedValueOnce(new Error("private"));
    try {
      const body = JSON.stringify({ email: "test@example.org", note: "I'd pay $20", app: "override", plan: "override" });
      expect(await (await submit(body)).json()).toEqual({ ok: true });
      const [url, init] = spy.mock.calls[0];
      expect(url).toBe("https://ops.pistacks.com/v1/evals/price-feedback");
      expect(init).toMatchObject({ redirect: "manual", signal: expect.any(AbortSignal), method: "POST" });
      expect(JSON.parse(String(init?.body))).toEqual({
        app: "clearrecon", plan: "pro", email: "test@example.org", note: "I'd pay $20",
        targetPrice: "$20", timestamp: expect.any(String),
      });
      for (let i = 0; i < 2; i++) {
        const response = await submit(body);
        expect(response.status).toBe(502);
        expect(await response.text()).not.toMatch(/private|example.org/);
      }
    } finally {
      spy.mockRestore();
    }
  });
});

describe("real run capture", () => {
  const path = "/api/v1/extract-statement";
  const rawText = "Bearer hidden1, api_key=hidden2, sk-live-hidden3, 4111-1111 1111-1111";
  async function execute(token: string, query = "", headers: Record<string, string> = {}, text = rawText, expectedStatus = 400) {
    const { env, ctx } = createMockWorkerEnv({ OPS_EVAL_INGEST_TOKEN: token });
    const pending: Promise<unknown>[] = [];
    ctx.waitUntil = promise => { pending.push(promise); };
    const spy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
    try {
      const response = await worker.fetch(new Request("https://clearrecon.test" + path + query, {
        method: "POST", headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({ rawText: text }),
      }), env, ctx);
      expect(response.status).toBe(expectedStatus);
      await Promise.all(pending);
      return spy.mock.calls.filter(([url]) => url === "https://ops.pistacks.com/v1/evals/real-runs");
    } finally {
      spy.mockRestore();
    }
  }

  it("requires a token and excludes internal, replay and sample requests", async () => {
    expect(await execute("")).toHaveLength(0);
    for (const marker of ["qa", "preview", "internal"]) {
      expect(await execute("test", "?" + marker + "=1")).toHaveLength(0);
    }
    expect(await execute("test", "?qa=0&preview=0")).toHaveLength(1);
    expect(await execute("test", "", { "X-PiStack-Internal": "1" })).toHaveLength(0);
    expect(await execute("test", "", { "X-PiStack-Sample": "1" })).toHaveLength(0);
  });

  it.each(["true", "1", "yes", "false"])("handles form sample flag %s before capture", async isSample => {
    const { env, ctx } = createMockWorkerEnv({ OPS_EVAL_INGEST_TOKEN: "test" });
    const pending: Promise<unknown>[] = [];
    ctx.waitUntil = promise => { pending.push(promise); };
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response());
    try {
      const csv = "Date,Reference,Amount\n2026-01-01,INV-77,42.00";
      for (const endpoint of ["reconcile", "extract-statement"]) {
        const response = await worker.fetch(new Request("https://clearrecon.test/api/v1/" + endpoint, {
          method: "POST", body: new URLSearchParams({ statementCsv: csv, ledgerCsv: csv, rawText: csv, isSample }),
        }), env, ctx);
        expect(response.status).toBe(200);
      }
      await Promise.all(pending);
      const runs = spy.mock.calls.filter(([url]) => url === "https://ops.pistacks.com/v1/evals/real-runs");
      expect(runs.map(([, init]) => JSON.parse(String(init?.body)).route)).toEqual(
        isSample === "false" ? ["/api/v1/reconcile", path] : []);
    } finally {
      spy.mockRestore();
    }
  });

  it.each([
    "api_key,Ref,Amount\nopaqueValue,A,12",
    "Ref;Password;Amount\r\nA;opaqueValue;12",
    'Ref,Amount,"access_token"\nA,12,opaqueValue',
    "Ref\tAmount\tprivate key\rA\t12\topaqueValue",
    "Ref,Amount,secret",
  ])("withholds credential columns and derived totals for %s", async csv => {
    const calls = await execute("test", "", {}, csv, /[\r\n]/.test(csv) ? 200 : 400);
    const body = String(calls[0][1]?.body);
    expect(body).not.toContain("opaqueValue");
    expect(JSON.parse(body)).toMatchObject({
      inputPayload: { credentialColumn: true }, outputPayload: { redacted: true },
    });
  });

  it("allows only structured metrics and known codes across the serialized run", async () => {
    const { env, ctx } = createMockWorkerEnv({ OPS_EVAL_INGEST_TOKEN: "test" });
    const pending: Promise<unknown>[] = [];
    ctx.waitUntil = promise => { pending.push(promise); };
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response());
    try {
      const pii = "Jane Doe jane@example.org j%40example.org +1 (415) 555-0199";
      const row = { reference: pii, description: pii, phone: 4155550199, [pii]: pii };
      runCapture(new Request("https://clearrecon.test/mcp"), env, ctx, "/mcp")({
        name: "reconcile_vendor_statement", arguments: { vendorName: pii, statementLines: [row], ledgerCsv: pii },
      }, {
        matches: [row], vendorName: pii, summary: { totalStatementLines: 1, ledgerOnlyInvoicesCount: 2, ledgerOnlyCreditsCount: 1, exactMatchesCount: pii },
        balanceProof: { statementClosingCents: 1234, otherAdjustmentsCents: -269, isPennyExact: true, equationText: pii },
      }, [pii], [pii, "EXTRACT_ZERO_LINES"]);
      await Promise.all(pending);
      const body = String(spy.mock.calls[0][1]?.body);
      expect(body).not.toMatch(/jane|doe|example|%40|4155550199|555-0199/i);
      expect(JSON.parse(body)).toMatchObject({
        inputPayload: { arguments: { statementLinesCount: 1, ledgerCsv: "[REDACTED]" } },
        outputPayload: { summary: { totalStatementLines: 1, ledgerOnlyInvoicesCount: 2, ledgerOnlyCreditsCount: 1 }, balanceProof: { statementClosingCents: 1234, otherAdjustmentsCents: -269, isPennyExact: true } },
        warnings: ["[REDACTED]"], errors: ["[REDACTED]", "EXTRACT_ZERO_LINES"],
      });
    } finally {
      spy.mockRestore();
    }
  });

  it("authenticates, scrubs and byte-bounds unverified runs even when ingest fails", async () => {
    const calls = await execute("test", "", {}, rawText + "文".repeat(30000));
    expect(calls).toHaveLength(1);
    const init = calls[0][1];
    expect(init).toMatchObject({ method: "POST", redirect: "manual", headers: { Authorization: "Bearer test" } });
    expect(new Headers(init?.headers).has("X-PiStack-Internal")).toBe(false);
    const body = String(init?.body);
    expect(Buffer.byteLength(body)).toBeLessThan(65536);
    expect(body).not.toMatch(/hidden|4111/);
    expect(body).toContain("[REDACTED]");
    expect(JSON.parse(body)).toMatchObject({
      app: "clearrecon", route: path, runId: expect.any(String), inputPayload: { truncated: true },
      outputPayload: expect.any(Object), warnings: expect.any(Array), errors: ["EXTRACT_ZERO_LINES"],
      durationMs: expect.any(Number), ts: expect.any(String),
    });
  });
});

describe("reconciliation findings and verifier events", () => {
  it.each([false, true])("keeps 27 missing invoices visible (CSV warning %s)", async warning => {
    const { env, ctx } = createMockWorkerEnv();
    const pending: Promise<unknown>[] = [];
    ctx.waitUntil = promise => { pending.push(promise); };
    const events: any[] = [];
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      if (url === "https://ops.pistacks.com/v1/ingest") events.push(JSON.parse(String(init?.body)));
      return new Response();
    });
    try {
      const response = await worker.fetch(new Request("https://clearrecon.pistacks.com/api/v1/reconcile", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-ops-telemetry-test": "1" },
        body: JSON.stringify({
          vendorName: "Test Supplier",
          statementLines: [
            { reference: "PAIRED", amount: "5.00" },
            ...Array.from({ length: 27 }, (_, i) => ({ reference: "BILL-" + i, amount: "10.00" })),
          ],
          ledgerCsv: "Date,Reference,Amount\n2026-11-01,PAIRED,5.00" +
            (warning ? "\n2026-02-30,INVALID,1.00" : ""),
        }),
      }), env, ctx);
      await Promise.all(pending);
      expect(response.status).toBe(200);
      const { result, repairHint } = await response.json() as any;
      expect(result.matches).toHaveLength(1);
      expect(result.unmatched.filter((row: any) => row.kind === "MISSING_IN_LEDGER")).toHaveLength(27);
      expect(result.balanceProof).toMatchObject({ isPennyExact: true, unexplainedDiffCents: 0, missingInvoicesCents: 27000 });
      if (!warning) expect(result.balanceProof.targetGapCents).toBe(27000);
      expect(repairHint).toMatchObject({
        rule: "MISSING_IN_LEDGER",
        recommendedAction: expect.stringContaining("result.unmatched"),
        nextStep: expect.stringContaining("$19 One-Time Pack"),
        checkoutUrl: "https://clearrecon.pistacks.com/checkout/pack19",
        wiseB2bInvoiceUrl: "https://clearrecon.pistacks.com/pricing#upgrade-pro",
        wiseB2bInvoiceEndpoint: "https://clearrecon.pistacks.com/api/v1/lead",
      });
      expect(events.some(e => e.stage === "own_data_success")).toBe(true);
      expect(events.filter(e => e.kind === "friction").map(e => e.rule)).toEqual(warning ? ["CSV_PARSE_WARNING"] : []);
    } finally {
      spy.mockRestore();
    }
  });
});

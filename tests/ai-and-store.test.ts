import { describe, expect, it } from "vitest";
import {
  buildDeterministicCopilotReply,
  generateCopilotResponse,
  parseVendorRuleIntent,
} from "../src/ai/copilot";
import {
  extractStatementDeterministic,
  extractUnstructuredStatement,
} from "../src/ai/extractor";
import {
  buildDisputePacketFromResult,
  WorkspaceStore,
} from "../src/do/workspaceStore";
import { createNodeSqliteStorage } from "./helpers/sqliteMock";
import {
  DEMO_CURRENCY,
  DEMO_CUTOFF_DATE,
  DEMO_RAW_UNSTRUCTURED_STATEMENT_TEXT,
  DEMO_STATEMENT_CSV,
  DEMO_VENDOR_NAME,
  DEMO_XERO_LEDGER_CSV,
} from "../src/engine/demo";
import { parseLedgerCsv, parseStatementCsv } from "../src/engine/parsers";
import { reconcileStatementVsLedger } from "../src/engine/reconcile";

describe("Unstructured Statement Extractor & Balance-Equation Verification", () => {
  it("deterministically extracts all 11 lines from raw DHL statement text and verifies $3,752.50 closing balance", () => {
    const ext = extractStatementDeterministic(DEMO_RAW_UNSTRUCTURED_STATEMENT_TEXT);
    expect(ext.vendorName).toBe("DHL EXPRESS GLOBAL");
    expect(ext.currency).toBe("USD");
    expect(ext.statementCutoffDate).toBe("2026-11-30");
    expect(ext.lines).toHaveLength(11);
    expect(ext.openingBalanceCents).toBe(0);
    expect(ext.extractedClosingBalanceCents).toBe(375250);
    expect(ext.computedClosingBalanceCents).toBe(375250);
    expect(ext.balanceDiscrepancyCents).toBe(0);
    expect(ext.balanceEquationVerified).toBe(true);
  });

  it("extracts statements with trailing Running Balance column without double-counting running totals", () => {
    const withRunningBal = `Vendor: Apex Packaging Ltd | Currency: GBP
Opening Balance: £100.00
05 Nov 2026   INV-201   Invoice   Corrugated boxes    £250.00   £350.00
12 Nov 2026   PMT-88    Payment   Faster Payment     -£150.00   £200.00
Closing Balance Due: £200.00`;

    const ext = extractStatementDeterministic(withRunningBal, "GBP");
    expect(ext.currency).toBe("GBP");
    expect(ext.lines).toHaveLength(2);
    expect(ext.lines[0].amountCents).toBe(25000);
    expect(ext.lines[1].amountCents).toBe(15000);
    expect(ext.computedClosingBalanceCents).toBe(20000);
    expect(ext.balanceEquationVerified).toBe(true);
  });

  it("accepts Workers AI Llama-3.3 extraction when its extracted lines satisfy the closing balance equation", async () => {
    const mockAi = {
      async run() {
        return {
          response: JSON.stringify({
            vendorName: "Cloud Parts Inc",
            currency: "USD",
            statementCutoffDate: "2026-11-30",
            openingBalance: "0.00",
            closingBalance: "300.00",
            lines: [
              { date: "2026-11-04", reference: "INV-1", type: "INVOICE", amount: "450.00" },
              { date: "2026-11-09", reference: "CN-1", type: "CREDIT_NOTE", amount: "150.00" },
            ],
          }),
          usage: { total_tokens: 412 },
        };
      },
    };

    const ext = await extractUnstructuredStatement({
      rawText: "Unstructured email: Hi AP, INV-1 for 450 and credit CN-1 for 150 leaves 300 due.",
      ai: mockAi,
      allowAi: true,
    });

    expect(ext.extractionMethod).toBe("WORKERS_AI_LLAMA_3_3_70B");
    expect(ext.tokensUsed).toBe(412);
    expect(ext.computedClosingBalanceCents).toBe(30000);
    expect(ext.balanceEquationVerified).toBe(true);
  });

  it("preserves already-verified deterministic extraction immediately without letting Workers AI alter or hallucinate lines", async () => {
    const hallucinatingAi = {
      async run() {
        return {
          response: JSON.stringify({
            vendorName: "DHL EXPRESS GLOBAL",
            currency: "USD",
            openingBalance: "0.00",
            closingBalance: "3752.50",
            lines: [
              // Missing 10 lines -> fails closing balance proof!
              { date: "2026-11-03", reference: "INV-00842", type: "INVOICE", amount: "999.99" },
            ],
          }),
          usage: { total_tokens: 280 },
        };
      },
    };

    const ext = await extractUnstructuredStatement({
      rawText: DEMO_RAW_UNSTRUCTURED_STATEMENT_TEXT,
      ai: hallucinatingAi,
      allowAi: true,
    });

    expect(ext.extractionMethod).toBe("DETERMINISTIC_REGEX_PARSER");
    expect(ext.lines).toHaveLength(11);
    expect(ext.balanceEquationVerified).toBe(true);
    expect(ext.tokensUsed).toBe(0);
  });
});

describe("Interactive Exception Co-Pilot & Learned Vendor Rules in SQLite", () => {
  it("parses natural-language wire-fee write-off + statement cutoff rule command accurately", () => {
    const patch = parseVendorRuleIntent(
      "For vendor DHL, auto-write-off wire fee variances under $15 to Bank Charges and ignore payments dated within 3 days of statement cutoff",
      "Default Supplier"
    );

    expect(patch).not.toBeNull();
    expect(patch?.vendorName).toBe("DHL");
    expect(patch?.maxWriteOffCents).toBe(1500);
    expect(patch?.writeOffAccount).toBe("Bank Charges");
    expect(patch?.cutoffIgnoreDays).toBe(3);
  });

  it("parses FX percentage tolerance commands cleanly into basis points", () => {
    const patch = parseVendorRuleIntent(
      "For supplier Maersk Line, allow FX exchange rate variance up to 1.75%",
      "Maersk"
    );
    expect(patch?.fxToleranceBps).toBe(175);
  });

  it("persists learned vendor rule in SQLite WorkspaceStore and auto-resolves $12.50 wire fee + 1-day cutoff payment", () => {
    const store = new WorkspaceStore(createNodeSqliteStorage(), 75_000);
    store.initSchema();

    const patch = parseVendorRuleIntent(
      "For vendor DHL, auto-write-off wire fee variances under $15 to Bank Charges and ignore payments dated within 3 days of statement cutoff",
      DEMO_VENDOR_NAME
    )!;
    const savedRule = store.upsertVendorRule(patch);

    // Fuzzy vendor key match: "DHL" rule automatically matches "DHL Express Global"
    const lookedUp = store.findVendorRule("DHL Express Global");
    expect(lookedUp?.id).toBe(savedRule.id);

    const stmt = parseStatementCsv(DEMO_STATEMENT_CSV, DEMO_CURRENCY);
    const led = parseLedgerCsv(DEMO_XERO_LEDGER_CSV, undefined, DEMO_CURRENCY);
    const res = reconcileStatementVsLedger({
      vendorName: DEMO_VENDOR_NAME,
      currency: DEMO_CURRENCY,
      statementCutoffDate: DEMO_CUTOFF_DATE,
      statementLines: stmt.lines,
      ledgerLines: led.lines,
      vendorRule: lookedUp,
    });

    expect(res.summary.autoWrittenOffCount).toBe(1);
    expect(res.summary.autoWrittenOffCents).toBe(1250);
    expect(res.summary.cutoffExplainedPaymentsCount).toBe(1);
    expect(res.balanceProof.isPennyExact).toBe(true);

    const reply = buildDeterministicCopilotReply("Explain DHL", res, patch, savedRule);
    expect(reply).toContain("Bank Charges");
    expect(reply).toContain("$2,582.50");
  });

  it("grounds Workers AI Co-Pilot answers and falls back deterministically if Workers AI throws", async () => {
    const stmt = parseStatementCsv(DEMO_STATEMENT_CSV, DEMO_CURRENCY);
    const led = parseLedgerCsv(DEMO_XERO_LEDGER_CSV, undefined, DEMO_CURRENCY);
    const res = reconcileStatementVsLedger({
      vendorName: DEMO_VENDOR_NAME,
      statementLines: stmt.lines,
      ledgerLines: led.lines,
    });

    const failingAi = {
      async run() {
        throw new Error("Simulated GPU timeout");
      },
    };
    const fallbackOut = await generateCopilotResponse({
      message: "Why is DHL off by $2,582.50?",
      result: res,
      ai: failingAi,
      allowAi: true,
    });
    expect(fallbackOut.usedWorkersAi).toBe(false);
    expect(fallbackOut.reply).toContain("INV-00914");
  });

  it("enforces Free 1st custom statement entitlement, allows same-statement re-runs, and blocks 2nd distinct statement on FREE", () => {
    const store = new WorkspaceStore(createNodeSqliteStorage(), 5_000);
    store.initSchema();

    // Demo never consumes free custom statement quota
    const demoCheck = store.checkAndRecordStatementUsage({
      workspaceId: "ws_test_1",
      statementFingerprint: "fp_demo",
      isDemo: true,
    });
    expect(demoCheck.allowed).toBe(true);
    expect(demoCheck.entitlement.freeReconsUsed).toBe(0);

    // 1st real custom vendor statement -> allowed
    const firstCustom = store.checkAndRecordStatementUsage({
      workspaceId: "ws_test_1",
      statementFingerprint: "fp_vendor_alpha",
      isDemo: false,
    });
    expect(firstCustom.allowed).toBe(true);
    expect(firstCustom.entitlement.freeReconsUsed).toBe(1);

    // Re-running the same vendor statement fingerprint -> allowed
    const rerunSame = store.checkAndRecordStatementUsage({
      workspaceId: "ws_test_1",
      statementFingerprint: "fp_vendor_alpha",
      isDemo: false,
    });
    expect(rerunSame.allowed).toBe(true);

    // 2nd distinct vendor statement on FREE plan -> blocked (paywall)
    const secondDistinct = store.checkAndRecordStatementUsage({
      workspaceId: "ws_test_1",
      statementFingerprint: "fp_vendor_beta",
      isDemo: false,
    });
    expect(secondDistinct.allowed).toBe(false);
  });

  it("enforces hard monthly AI token cap per workspace in SQLite", () => {
    const store = new WorkspaceStore(createNodeSqliteStorage(), 2_000);
    store.initSchema();

    expect(store.canConsumeAiTokens("ws_cap", 1200)).toBe(true);
    store.recordAiTokensUsed("ws_cap", 1500);
    expect(store.canConsumeAiTokens("ws_cap", 800)).toBe(false);
  });

  it("builds Shareable Supplier Dispute Packet and persists 1-click supplier response notes", () => {
    const store = new WorkspaceStore(createNodeSqliteStorage(), 75_000);
    store.initSchema();

    const stmt = parseStatementCsv(DEMO_STATEMENT_CSV, DEMO_CURRENCY);
    const led = parseLedgerCsv(DEMO_XERO_LEDGER_CSV, undefined, DEMO_CURRENCY);
    const res = reconcileStatementVsLedger({
      vendorName: DEMO_VENDOR_NAME,
      currency: DEMO_CURRENCY,
      statementCutoffDate: DEMO_CUTOFF_DATE,
      statementLines: stmt.lines,
      ledgerLines: led.lines,
    });

    const packet = buildDisputePacketFromResult({
      shareToken: "cr_testpacket12345",
      workspaceId: "ws_1",
      companyName: "Northstar Retail LLC",
      result: res,
    });
    store.saveDisputePacket(packet);

    expect(packet.missingInvoices).toHaveLength(2);
    expect(packet.duplicateCharges).toHaveLength(1);
    expect(packet.unappliedCredits).toHaveLength(1);

    const updated = store.addSupplierResponse("cr_testpacket12345", {
      authorName: "DHL Collections Desk",
      statusTag: "PDF_SENT",
      message: "Emailed PDF copies for INV-00914 and INV-00918; credit memo CN-0099 voids duplicate 842.",
    });

    expect(updated?.supplierResponses).toHaveLength(1);
    expect(updated?.supplierResponses[0].statusTag).toBe("PDF_SENT");
  });
});

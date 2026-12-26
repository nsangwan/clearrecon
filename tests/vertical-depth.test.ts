import fs from "node:fs";
import path from "node:path";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import {
  estimateExtractionReservationTokens,
  extractStatementDeterministic,
  extractUnstructuredStatement,
} from "../src/ai/extractor";
import { generateCopilotResponse } from "../src/ai/copilot";
import {
  boundAgentToolOutput,
  computeSafeAgentSettlementTokens,
  shouldStopForAgentBudget,
} from "../src/agent/ReconAgent";
import { ReconWorkspaceDO } from "../src/do/ReconWorkspaceDO";
import { WorkspaceStore } from "../src/do/workspaceStore";
import { DEMO_STATEMENT_CSV, DEMO_XERO_LEDGER_CSV } from "../src/engine/demo";
import { buildSupplierInquiryEmail } from "../src/engine/inquiryEmail";
import { inferDayFirstFromColumn, normalizeDate } from "../src/engine/normalize";
import { parseLedgerCsv, parseStatementCsv } from "../src/engine/parsers";
import { exportAccountingCsvDetailed, reconcileStatementVsLedger } from "../src/engine/reconcile";
import { buildReconciliationWorkpaperXlsx } from "../src/engine/workpaperXlsx";
import { excelSerialToIsoDate, parseXlsxBuffer } from "../src/engine/xlsxReader";
import worker from "../src/index";
import { createNodeSqliteStorage } from "./helpers/sqliteMock";

function createRealDoEnv() {
  const instances = new Map<string, ReconWorkspaceDO>();
  const env = {
    APP_NAME: "ClearRecon",
    PUBLIC_BASE_URL: "https://clearrecon.pistacks.com",
    DEFAULT_MONTHLY_AI_TOKEN_CAP: "75000",
    POLAR_CHECKOUT_URL: "https://buy.polar.sh/polar_cl_0eh5MwZZx9fTGsSoGMgkKQVzDTNADz4HV7czv0lcTgz",
    RECON_WORKSPACE: {
      getByName(name: string) {
        let inst = instances.get(name);
        if (!inst) {
          const sql = createNodeSqliteStorage();
          const ctx = {
            storage: { sql, getAlarm: async () => null, setAlarm: async () => {} },
            blockConcurrencyWhile: async (fn: () => Promise<void>) => { await fn(); },
          } as unknown as DurableObjectState;
          inst = new ReconWorkspaceDO(ctx, env as unknown as Env);
          instances.set(name, inst);
        }
        return inst;
      },
    },
  } as unknown as Env;
  const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
  return { env, ctx };
}

describe("Pillar 1 — Messy Real-World AP Data & Financial Correctness", () => {
  it("matches same-side net-of-credit ACH settlement (+680 +570 -195 -1055 = 0) with zero variance", () => {
    const stmt = parseStatementCsv(`Date,Ref,Type,Debit,Credit,Currency
2026-11-02,INV-104,INVOICE,680.00,,USD
2026-11-04,INV-105,INVOICE,570.00,,USD
2026-11-05,CM-12,CREDIT_NOTE,,195.00,USD
2026-11-10,ACH-4021,PAYMENT,,1055.00,USD`);
    const res = reconcileStatementVsLedger({
      vendorName: "Acme Freight",
      currency: "USD",
      statementLines: stmt.lines,
      ledgerLines: [],
    });
    expect(res.matches).toHaveLength(1);
    expect(res.matches[0].pass).toBe("PASS_4_SUBSET_SUM_SPLIT");
    expect(res.matches[0].varianceCents).toBe(0);
    expect(res.matches[0].statementNetCents).toBe(0);
    expect(res.unmatched).toHaveLength(0);
    expect(res.balanceProof.isPennyExact).toBe(true);
    const posted = exportAccountingCsvDetailed(res, "XERO", { mode: "POSTING" });
    expect(posted.rowCount).toBe(0);
  });

  it("NEVER cross-source matches opposite-sign -1055 payment against +1055 bills", () => {
    const stmt = parseStatementCsv(`Date,Ref,Type,Amount,Currency\n2026-11-10,ACH-4021,PAYMENT,-1055.00,USD`);
    const led = parseLedgerCsv(`Date,Ref,Type,Amount,Currency\n2026-11-02,INV-104,INVOICE,680.00,USD\n2026-11-04,INV-105,INVOICE,375.00,USD`);
    const res = reconcileStatementVsLedger({
      vendorName: "Acme",
      currency: "USD",
      statementLines: stmt.lines,
      ledgerLines: led.lines,
    });
    expect(res.matches).toHaveLength(0);
    expect(res.balanceProof.isPennyExact).toBe(true);
  });

  it("refuses to auto-allocate ambiguous batch subsets and emits a warning", () => {
    const stmt = parseStatementCsv(`Date,Ref,Type,Amount,Currency\n2026-11-10,ACH-9,PAYMENT,-1000.00,USD`);
    const led = parseLedgerCsv(`Date,Ref,Type,Amount,Currency
2026-11-01,PAY-1,PAYMENT,-600.00,USD
2026-11-02,PAY-2,PAYMENT,-400.00,USD
2026-11-03,PAY-3,PAYMENT,-550.00,USD
2026-11-04,PAY-4,PAYMENT,-450.00,USD`);
    const res = reconcileStatementVsLedger({
      vendorName: "Acme",
      currency: "USD",
      statementLines: stmt.lines,
      ledgerLines: led.lines,
    });
    expect(res.matches).toHaveLength(0);
    expect(res.warnings.some((w) => /Multiple exact/i.test(w))).toBe(true);
  });

  it("enforces independent single-vendor isolation including overlapping names (Alpha vs Alpha Logistics = 0 matches)", () => {
    const stmt = parseStatementCsv(`Date,Ref,Type,Amount,Currency\n2026-11-05,INV-1001,INVOICE,100.00,USD`);
    const led = parseLedgerCsv(`Date,Vendor,Ref,Type,Amount,Currency\n2026-11-05,Alpha Logistics,INV-1001,INVOICE,100.00,USD`);
    const res = reconcileStatementVsLedger({
      vendorName: "Alpha",
      currency: "USD",
      statementLines: stmt.lines,
      ledgerLines: led.lines,
    });
    expect(res.matches).toHaveLength(0);
    expect(res.excludedVendorLines).toHaveLength(1);
    expect(res.balanceProof.ledgerClosingCents).toBe(0);
  });

  it("blocks mixed-currency summation even when both sides share the same two currencies (USD + EUR)", () => {
    const stmt = parseStatementCsv(`Date,Ref,Type,Amount,Currency\n2026-11-05,INV-123,INVOICE,100.00,USD\n2026-11-06,INV-456,INVOICE,100.00,EUR`);
    const led = parseLedgerCsv(`Date,Ref,Type,Amount,Currency\n2026-11-05,INV-123,INVOICE,100.00,USD\n2026-11-06,INV-456,INVOICE,100.00,EUR`);
    const res = reconcileStatementVsLedger({
      vendorName: "Acme",
      currency: "USD",
      statementLines: stmt.lines,
      ledgerLines: led.lines,
    });
    expect(res.balanceProof.ledgerClosingCents).toBe(10000); // Only USD $100, NEVER $200!
    expect(res.summary.readyForSignOff).toBe(false);
    expect(res.warnings.some((w) => /Currency mismatch/i.test(w))).toBe(true);
  });

  it("preserves sparse blank Excel cells without shifting C1 into B1 (B6 regression)", () => {
    const sparseSheet = `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1"><v>1</v></c><c r="B1"/><c r="C1"><v>100</v></c></row></sheetData></worksheet>`;
    const zip = zipSync({
      "xl/workbook.xml": strToU8(`<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>`),
      "xl/_rels/workbook.xml.rels": strToU8(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`),
      "xl/worksheets/sheet1.xml": strToU8(sparseSheet),
    });
    const parsed = parseXlsxBuffer(zip);
    expect(parsed.rows).toEqual([["1", "", "100"]]);
  });

  it("blocks impossible calendar dates (31/02/2026) from Pass 1 exact matching (H8 regression)", () => {
    const stmt = parseStatementCsv(`Date,Ref,Type,Amount,Currency\n31/02/2026,INV-1001,INVOICE,100.00,USD`);
    const led = parseLedgerCsv(`Date,Ref,Type,Amount,Currency\n2026-02-28,INV-1001,INVOICE,100.00,USD`);
    const res = reconcileStatementVsLedger({
      vendorName: "Acme",
      currency: "USD",
      statementLines: stmt.lines,
      ledgerLines: led.lines,
    });
    expect(res.matches).toHaveLength(0);
  });

  it("rejects unknown importId with 400 and prevents sign-off bypass (B1 regression)", async () => {
    const { env, ctx } = createRealDoEnv();
    const res = await worker.fetch(
      new Request("https://clearrecon.pistacks.com/api/v1/reconcile", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Workspace-Id": "ws_b1_test" },
        body: JSON.stringify({
          vendorName: "Acme",
          currency: "USD",
          importId: "imp_does_not_exist",
          statementCsv: "Date,Ref,Amount\n2026-11-01,INV-1,100.00",
          ledgerCsv: "Date,Ref,Amount\n2026-11-01,INV-1,100.00",
        }),
      }),
      env,
      ctx
    );
    expect(res.status).toBe(400);
  });

  it("preserves append-only supplier responses when republishing the same dispute packet (H10 regression)", () => {
    const store = new WorkspaceStore(createNodeSqliteStorage(), 75_000);
    store.initSchema();
    const stmt = parseStatementCsv(DEMO_STATEMENT_CSV);
    const led = parseLedgerCsv(DEMO_XERO_LEDGER_CSV);
    const res = reconcileStatementVsLedger({
      vendorName: "DHL Express Global",
      currency: "USD",
      statementLines: stmt.lines,
      ledgerLines: led.lines,
    });
    const base = {
      shareToken: "cr_keep_resp",
      workspaceId: "ws1",
      vendorName: "DHL Express Global",
      companyName: "AP",
      currency: "USD",
      statementCutoffDate: "2026-11-30",
      statementClosingCents: res.balanceProof.statementClosingCents,
      ledgerClosingCents: res.balanceProof.ledgerClosingCents,
      netGapCents: res.balanceProof.targetGapCents,
      missingInvoices: [],
      duplicateCharges: [],
      unappliedCredits: [],
      paymentsInTransit: [],
      amountVariances: [],
      balanceProof: res.balanceProof,
      supplierResponses: [],
      createdAt: "2026-11-30T00:00:00Z",
      updatedAt: "2026-11-30T00:00:00Z",
    };
    store.saveDisputePacket(base);
    store.addSupplierResponse("cr_keep_resp", {
      authorName: "DHL AR",
      statusTag: "PDF_SENT",
      message: "Sent INV-00914 PDF.",
    });
    // Republish with empty supplierResponses -> must preserve prior response!
    store.saveDisputePacket(base);
    const after = store.getDisputePacket("cr_keep_resp");
    expect(after?.supplierResponses).toHaveLength(1);
    expect(after?.supplierResponses[0].message).toBe("Sent INV-00914 PDF.");
  });

  it("blocks generic Supplier from silently combining multiple distinct vendors (Alpha + Beta)", () => {
    const stmt = parseStatementCsv(`Date,Ref,Type,Amount,Currency\n2026-11-01,INV-1,INVOICE,100.00,USD`);
    const led = parseLedgerCsv(`Date,Vendor,Ref,Type,Amount,Currency\n2026-11-01,Alpha,INV-1,INVOICE,100.00,USD\n2026-11-02,Beta,INV-2,INVOICE,100.00,USD`);
    const res = reconcileStatementVsLedger({
      vendorName: "Supplier",
      currency: "USD",
      statementLines: stmt.lines,
      ledgerLines: led.lines,
    });
    expect(res.matches).toHaveLength(0);
    expect(res.excludedVendorLines).toHaveLength(2);
    expect(res.balanceProof.ledgerClosingCents).toBe(0);
  });

  it("excludes matched payment reversals from posting-ready ERP adjustments", () => {
    const revStmt = [{
      id: "s1", date: "2026-11-05", reference: "CHK-10", normalizedRef: "10",
      type: "PAYMENT" as const, isReversal: true, amountCents: 1000, payableDeltaCents: 1000, currency: "USD",
    }];
    const revLed = [{
      id: "l1", date: "2026-11-05", reference: "CHK-10", normalizedRef: "10",
      type: "PAYMENT" as const, isReversal: true, amountCents: 900, payableDeltaCents: 900, currency: "USD",
    }];
    const res = reconcileStatementVsLedger({
      vendorName: "Acme",
      currency: "USD",
      statementLines: revStmt,
      ledgerLines: revLed,
      vendorRule: {
        id: "r1", vendorKey: "acme", vendorName: "Acme",
        maxWriteOffCents: 500, writeOffAccount: "Bank Charges",
        cutoffIgnoreDays: 0, fxToleranceBps: 0, notes: "", createdAt: "", updatedAt: "",
      },
    });
    const posted = exportAccountingCsvDetailed(res, "XERO", { mode: "POSTING" });
    expect(posted.rowCount).toBe(0);
  });

  it("gates MCP summarize_discrepancies supplied-result erpAdjustmentCsv and rejects dispute sessionId+result mismatch", async () => {
    const { env, ctx } = createRealDoEnv();
    const stmt = parseStatementCsv("Date,Ref,Type,Amount,Currency\n2026-11-01,INV-999,INVOICE,500.00,USD");
    const rawRes = reconcileStatementVsLedger({
      vendorName: "Custom Corp",
      currency: "USD",
      statementLines: stmt.lines,
      ledgerLines: [],
    });
    const mcpRes = await worker.fetch(
      new Request("https://clearrecon.pistacks.com/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "summarize_discrepancies",
            arguments: { reconciliationResult: rawRes, exportFormat: "XERO" },
          },
        }),
      }),
      env,
      ctx
    );
    const mcpJson = (await mcpRes.json()) as { result: { structuredContent: { erpAdjustmentCsv: string | null; erpAdjustmentCsvGated?: boolean } } };
    expect(mcpJson.result.structuredContent.erpAdjustmentCsv).toBeNull();
    expect(mcpJson.result.structuredContent.erpAdjustmentCsvGated).toBe(true);

    const badDispute = await worker.fetch(
      new Request("https://clearrecon.pistacks.com/api/v1/disputes", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Workspace-Id": "ws_d_test" },
        body: JSON.stringify({ sessionId: "sess_123456", result: rawRes }),
      }),
      env,
      ctx
    );
    expect(badDispute.status).toBe(400);
  });

  it("enforces independent single-currency isolation (Alpha USD vs Alpha EUR = 0 matches)", () => {
    const stmt = parseStatementCsv(`Date,Ref,Type,Amount,Currency\n2026-11-05,INV-1001,INVOICE,100.00,USD`);
    const led = parseLedgerCsv(`Date,Vendor,Ref,Type,Amount,Currency\n2026-11-05,Alpha LLC,INV-1001,INVOICE,100.00,EUR`);
    const res = reconcileStatementVsLedger({
      vendorName: "Alpha LLC",
      statementLines: stmt.lines,
      ledgerLines: led.lines,
    });
    expect(res.matches).toHaveLength(0);
    expect(res.warnings.some((w) => /Currency mismatch/i.test(w))).toBe(true);
  });

  it("preserves California check register +43 cent reversal as PAYMENT_REVERSAL (never INVOICE)", () => {
    const caCsv = fs.readFileSync(path.resolve("test/fixtures/registers/ca.csv"), "utf8");
    const parsed = parseLedgerCsv(caCsv);
    const revLine = parsed.lines.find((l) => l.payableDeltaCents === 43);
    expect(revLine).toBeDefined();
    expect(revLine?.type).toBe("PAYMENT");
    expect(revLine?.isReversal).toBe(true);

    const res = reconcileStatementVsLedger({
      vendorName: revLine?.vendorName || "Supplier",
      currency: "USD",
      statementLines: [],
      ledgerLines: [revLine!],
    });
    expect(res.unmatched[0].kind).toBe("PAYMENT_REVERSAL");
    expect(res.unmatched[0].gapContributionCents).toBe(-43);
    expect(res.balanceProof.isPennyExact).toBe(true);
  });

  it("infers UK DD/MM/YYYY consistently across column and rejects invalid calendar dates (31/02/2026)", () => {
    const inf = inferDayFirstFromColumn(["05/11/2026", "25/11/2026"]);
    expect(inf.dayFirst).toBe(true);
    expect(normalizeDate("05/11/2026", inf.dayFirst)).toBe("2026-11-05");
    expect(normalizeDate("31/02/2026", true)).toBe("1970-01-01");

    const parsed = parseStatementCsv(`Date,Ref,Type,Amount,Currency\n05/11/2026,INV-1,INVOICE,100.00,GBP\n25/11/2026,INV-2,INVOICE,200.00,GBP`);
    expect(parsed.lines[0].date).toBe("2026-11-05");
    expect(parsed.lines[1].date).toBe("2026-11-25");
  });

  it("classifies NetSuite Bill Credit -50 as CREDIT_NOTE (-5000 cents) and detects NETSUITE", () => {
    const nsCsv = `Date,Document Number,Transaction Type,Vendor,Amount,Currency\n2026-11-05,BILL-10,Bill,Acme,200.00,USD\n2026-11-06,BC-11,Bill Credit,Acme,-50.00,USD`;
    const parsed = parseLedgerCsv(nsCsv);
    expect(parsed.format).toBe("NETSUITE");
    expect(parsed.lines[1].type).toBe("CREDIT_NOTE");
    expect(parsed.lines[1].payableDeltaCents).toBe(-5000);
  });

  it("preserves transactions across multi-page aging tables and flags NO_SOURCE_CLOSING when closing absent", () => {
    const raw = `STATEMENT OF ACCOUNT — Acme Parts
Page 1 of 2
03 Nov 2026   INV-1-30   Invoice   Current month delivery   $250.00 DR
Current   1-30 Days   31-60 Days   61-90 Days   90+ Days
$250.00   $0.00   $0.00   $0.00   $0.00
Page 2 of 2
10 Nov 2026   INV-200    Invoice   Follow-up shipment       $150.00 DR`;
    const ext = extractStatementDeterministic(raw, "USD");
    expect(ext.lines).toHaveLength(2);
    expect(ext.lines[0].reference).toBe("INV-1-30");
    expect(ext.lines[1].reference).toBe("INV-200");
    expect(ext.sourceVerificationStatus).toBe("NO_SOURCE_CLOSING");
    expect(ext.balanceEquationVerified).toBe(false);
  });

  it("separates post-cutoff December payment from confirmed Nov 30 closing balance", () => {
    const stmt = parseStatementCsv(`Date,Ref,Type,Amount,Currency\n2026-11-10,INV-1,INVOICE,1000.00,USD`);
    const led = parseLedgerCsv(`Date,Ref,Type,Amount,Currency\n2026-11-10,INV-1,INVOICE,1000.00,USD\n2026-12-02,ACH-DEC,PAYMENT,-1000.00,USD`);
    const res = reconcileStatementVsLedger({
      vendorName: "Acme",
      currency: "USD",
      statementCutoffDate: "2026-11-30",
      cutoffProvenance: "USER_CONFIRMED",
      statementLines: stmt.lines,
      ledgerLines: led.lines,
    });
    expect(res.postCutoffItems).toHaveLength(1);
    expect(res.balanceProof.ledgerClosingCents).toBe(100000);
    expect(res.balanceProof.targetGapCents).toBe(0);
    expect(res.balanceProof.isPennyExact).toBe(true);
  });

  it("parses .xlsx workbooks including 1900 serial-60 & 1904 dates and rejects uncached formulas", () => {
    expect(excelSerialToIsoDate(60, false)).toBeNull();
    expect(excelSerialToIsoDate(46326, false)).toBe("2026-10-31");
    expect(excelSerialToIsoDate(1, true)).toBe("1904-01-02");

    const badSheet = `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Amount</t></is></c></row><row r="2"><c r="A2"><f>SUM(B2:B5)</f></c></row></sheetData></worksheet>`;
    const badZip = zipSync({
      "xl/workbook.xml": strToU8(`<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>`),
      "xl/_rels/workbook.xml.rels": strToU8(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`),
      "xl/worksheets/sheet1.xml": strToU8(badSheet),
    });
    expect(() => parseXlsxBuffer(badZip)).toThrow(/formula cell/i);
  });

  it("applies Pass 0 manual matches without double-consumption and single-counts exclusions", () => {
    const stmt = parseStatementCsv(`Date,Ref,Type,Amount,Currency\n2026-11-01,INV-A,INVOICE,500.00,USD\n2026-11-02,BF-2025,INVOICE,200.00,USD`);
    const led = parseLedgerCsv(`Date,Ref,Type,Amount,Currency\n2026-11-01,INV-A,INVOICE,500.00,USD`);
    const firstRun = reconcileStatementVsLedger({
      vendorName: "Acme",
      currency: "USD",
      statementLines: stmt.lines,
      ledgerLines: led.lines,
    });
    const invStmtId = firstRun.matches[0].statementLineIds[0];
    const invLedId = firstRun.matches[0].ledgerLineIds[0];
    const bfId = firstRun.unmatched[0].line.id;

    const withOverrides = reconcileStatementVsLedger({
      vendorName: "Acme",
      currency: "USD",
      statementLines: stmt.lines,
      ledgerLines: led.lines,
      overrides: [
        { id: "ov1", kind: "MANUAL_MATCH", statementLineIds: [invStmtId], ledgerLineIds: [invLedId], note: "Confirmed", createdAt: "2026-11-30T00:00:00Z" },
        { id: "ov2", kind: "EXCLUDE_ITEM", side: "STATEMENT", lineId: bfId, reason: "PRIOR_PERIOD_BF", note: "2025 BF", createdAt: "2026-11-30T00:00:00Z" },
      ],
    });
    expect(withOverrides.matches).toHaveLength(1);
    expect(withOverrides.matches[0].pass).toBe("PASS_0_MANUAL");
    expect(withOverrides.balanceProof.excludedItemsCents).toBe(20000);
    expect(withOverrides.balanceProof.missingInvoicesCents).toBe(0);
    expect(withOverrides.balanceProof.unexplainedDiffCents).toBe(0);
    expect(withOverrides.balanceProof.isPennyExact).toBe(true);
  });
});

describe("Pillar 2 — Workspace Auth, Pending Actions, Revisions & Atomic AI Budget", () => {
  it("enforces HttpOnly workspace auth cookie, blocks unauthorized access, and prevents takeover of populated workspaces", async () => {
    const { env, ctx } = createRealDoEnv();
    const initRes = await worker.fetch(
      new Request("https://clearrecon.pistacks.com/api/v1/workspace/init", {
        method: "POST",
        headers: { Origin: "https://clearrecon.pistacks.com" },
      }),
      env,
      ctx
    );
    expect(initRes.status).toBe(200);
    const setCookie = initRes.headers.get("Set-Cookie") || "";
    expect(setCookie).toContain("__Host-cr_ws=");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("Secure");
    const initJson = (await initRes.json()) as { workspaceId: string; token?: string };
    expect(initJson.token).toBeUndefined(); // Never exposed in JS-readable body!

    // Unauthorized caller cannot read claimed workspace status/rules
    const unauth = await worker.fetch(
      new Request("https://clearrecon.pistacks.com/api/v1/workspace", {
        headers: { "X-Workspace-Id": initJson.workspaceId },
      }),
      env,
      ctx
    );
    expect(unauth.status).toBe(401);

    // Populated unclaimed workspace cannot be claimed solely by supplying its ID
    const store = new WorkspaceStore(createNodeSqliteStorage(), 75_000);
    store.initSchema();
    store.upsertVendorRule({ vendorName: "DHL", maxWriteOffCents: 1500 });
    expect(store.claimWorkspaceAuth("ws_legacy", "fakehash")).toEqual({
      ok: false,
      reason: "POPULATED_UNCLAIMED",
    });
  });

  it("enforces human confirmation flow (PendingAction -> Confirm -> Revision + AuditEvent) and rejects stale/replayed confirmations", async () => {
    const { env, ctx } = createRealDoEnv();
    const recRes = await worker.fetch(
      new Request("https://clearrecon.pistacks.com/api/v1/reconcile", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Workspace-Id": "ws_confirm_test" },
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
    const recData = (await recRes.json()) as { sessionId: string; revision: number; result: { matches: Array<{ matchKey: string; varianceCents: number }> } };
    expect(recData.revision).toBe(1);
    const varMatch = recData.result.matches.find((m) => m.varianceCents !== 0)!;

    const wsStub = env.RECON_WORKSPACE.getByName("ws:ws_confirm_test");
    const prop = await wsStub.proposePendingAction({
      workspaceId: "ws_confirm_test",
      sessionId: recData.sessionId,
      actionType: "APPROVE_VARIANCE",
      payload: {
        matchKey: varMatch.matchKey,
        expectedVarianceCents: varMatch.varianceCents,
        account: "Bank Charges",
        note: "Approved wire fee",
      },
      previewSummary: "Approve $12.50 wire fee to Bank Charges",
      proposedBy: "AGENT",
    });
    expect(prop.ok).toBe(true);
    if (!prop.ok) return;

    // Modified payloadHash rejected with 409
    const badHash = await worker.fetch(
      new Request(`https://clearrecon.pistacks.com/api/v1/sessions/${recData.sessionId}/actions/${prop.action.actionId}/confirm`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Workspace-Id": "ws_confirm_test" },
        body: JSON.stringify({ expectedRevision: 1, payloadHash: "tampered" }),
      }),
      env,
      ctx
    );
    expect(badHash.status).toBe(409);

    // Valid confirmation commits and increments revision to 2
    const okConfirm = await worker.fetch(
      new Request(`https://clearrecon.pistacks.com/api/v1/sessions/${recData.sessionId}/actions/${prop.action.actionId}/confirm`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Workspace-Id": "ws_confirm_test" },
        body: JSON.stringify({ expectedRevision: 1, payloadHash: prop.action.payloadHash }),
      }),
      env,
      ctx
    );
    expect(okConfirm.status).toBe(200);
    const confirmedJson = (await okConfirm.json()) as { revision: number; auditEvents: Array<{ action: string }> };
    expect(confirmedJson.revision).toBe(2);
    expect(confirmedJson.auditEvents.some((e) => e.action === "APPROVE_VARIANCE")).toBe(true);

    // Replay rejected with 409
    const replay = await worker.fetch(
      new Request(`https://clearrecon.pistacks.com/api/v1/sessions/${recData.sessionId}/actions/${prop.action.actionId}/confirm`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Workspace-Id": "ws_confirm_test" },
        body: JSON.stringify({ expectedRevision: 1, payloadHash: prop.action.payloadHash }),
      }),
      env,
      ctx
    );
    expect(replay.status).toBe(409);
  });

  it("prevents concurrent, expired, and late-settled AI budget overspend via atomic reservations", () => {
    const store = new WorkspaceStore(createNodeSqliteStorage(), 3000);
    store.initSchema();
    const now = Date.now();
    const r1 = store.reserveAiTokens("ws_cap", 2000, 1000, now);
    const r2 = store.reserveAiTokens("ws_cap", 2000, 1000, now);
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(false);
    // Direct getEntitlement() after expiry reaps expired reservation and provisionally charges 100% (2000).
    const entAfterExpire = store.getEntitlement("ws_cap", new Date(now + 5000).toISOString());
    expect(entAfterExpire.monthlyAiTokensUsed).toBe(2000);
    // A second 1500 reservation must be rejected because 2000 + 1500 > 3000.
    const rOver = store.reserveAiTokens("ws_cap", 1500, 1000, now + 5000);
    expect(rOver.ok).toBe(false);
    // Late settlement of r1 with actual=2500 reconciles the +500 delta idempotently (not undercounted!).
    if (r1.ok) {
      const entLate = store.settleAiTokens(r1.reservationId, "ws_cap", 2500);
      expect(entLate.monthlyAiTokensUsed).toBe(2500);
      // Duplicate settlement is a no-op
      const entDup = store.settleAiTokens(r1.reservationId, "ws_cap", 2500);
      expect(entDup.monthlyAiTokensUsed).toBe(2500);
    }
  });

  it("rejects foreign-currency manual matches in a USD session and reversal variance approvals", async () => {
    const { env, ctx } = createRealDoEnv();
    // Create a USD session containing both USD and EUR lines + a payment reversal match
    const recRes = await worker.fetch(
      new Request("https://clearrecon.pistacks.com/api/v1/reconcile", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Workspace-Id": "ws_guard_pa" },
        body: JSON.stringify({
          vendorName: "Acme Corp",
          currency: "USD",
          statementCsv:
            "Date,Ref,Type,Amount,Currency,Description\n" +
            "2026-11-01,INV-EUR-1,INVOICE,100.00,EUR,Euro invoice\n" +
            "2026-11-02,REV-1,PAYMENT,50.00,USD,Payment reversal NSF\n",
          ledgerCsv:
            "Date,Vendor,Ref,Type,Amount,Currency,Description\n" +
            "2026-11-01,Acme Corp,INV-EUR-1,INVOICE,100.00,EUR,Euro invoice\n" +
            "2026-11-02,Acme Corp,REV-1,PAYMENT,49.57,USD,Payment reversal NSF\n",
        }),
      }),
      env,
      ctx
    );
    const recJson = (await recRes.json()) as {
      sessionId: string;
      result: {
        statementLines?: Array<{ id: string; reference: string }>;
        matches: Array<{ matchKey: string; statementLines: Array<{ isReversal?: boolean }> }>;
      };
    };
    const ws = env.RECON_WORKSPACE.getByName("ws:ws_guard_pa");
    const sess = await ws.getSession(recJson.sessionId);
    const eurStmt = sess!.statementLines.find((s) => s.reference === "INV-EUR-1")!;
    const eurLed = sess!.ledgerLines.find((l) => l.reference === "INV-EUR-1")!;

    // Two EUR lines in a USD session must be rejected at proposal time!
    const eurProposal = await ws.proposePendingAction({
      workspaceId: "ws_guard_pa",
      sessionId: recJson.sessionId,
      actionType: "MANUAL_MATCH",
      payload: { statementLineIds: [eurStmt.id], ledgerLineIds: [eurLed.id], note: "Force EUR match" },
      previewSummary: "Force EUR match",
      proposedBy: "USER",
    });
    expect(eurProposal.ok).toBe(false);
    if (!eurProposal.ok) {
      expect(eurProposal.error).toContain("settlement currency (USD)");
    }

    // Payment reversal match must be rejected from APPROVE_VARIANCE
    const revMatch = recJson.result.matches.find((m) => m.statementLines.some((s) => s.isReversal));
    if (revMatch) {
      const revProposal = await ws.proposePendingAction({
        workspaceId: "ws_guard_pa",
        sessionId: recJson.sessionId,
        actionType: "APPROVE_VARIANCE",
        payload: { matchKey: revMatch.matchKey, account: "Bank Charges", note: "Write off reversal" },
        previewSummary: "Write off reversal",
        proposedBy: "USER",
      });
      expect(revProposal.ok).toBe(false);
      if (!revProposal.ok) {
        expect(revProposal.error).toContain("Payment reversals");
      }
    }
  });

  it("assigns identical billing fingerprints across MCP and REST including confirmed cutoffs", async () => {
    const { env, ctx } = createRealDoEnv();
    const stmtCsv = "Date,Ref,Type,Amount,Currency\n2026-11-10,INV-123,INVOICE,100.00,USD";
    const ledCsv = "Date,Vendor,Ref,Type,Amount,Currency\n2026-11-10,Alpha,INV-123,INVOICE,100.00,USD";

    // Direction 1: MCP with confirmed cutoff -> REST with identical inputs & cutoff must succeed (200, not 402!)
    const mcp1 = await worker.fetch(
      new Request("https://clearrecon.pistacks.com/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Workspace-Id": "ws_fp_parity_1" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "reconcile_vendor_statement",
            arguments: {
              vendorName: "Alpha",
              currency: "USD",
              statementCutoffDate: "2026-11-30",
              statementCsv: stmtCsv,
              ledgerCsv: ledCsv,
            },
          },
        }),
      }),
      env,
      ctx
    );
    expect(mcp1.status).toBe(200);
    const rest1 = await worker.fetch(
      new Request("https://clearrecon.pistacks.com/api/v1/reconcile", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Workspace-Id": "ws_fp_parity_1" },
        body: JSON.stringify({
          vendorName: "Alpha",
          currency: "USD",
          statementCutoffDate: "2026-11-30",
          statementCsv: stmtCsv,
          ledgerCsv: ledCsv,
        }),
      }),
      env,
      ctx
    );
    expect(rest1.status).toBe(200);

    // Genuinely different confirmed cutoff produces a distinct identity -> 402 on free tier
    const restDiffCutoff = await worker.fetch(
      new Request("https://clearrecon.pistacks.com/api/v1/reconcile", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Workspace-Id": "ws_fp_parity_1" },
        body: JSON.stringify({
          vendorName: "Alpha",
          currency: "USD",
          statementCutoffDate: "2026-12-31",
          statementCsv: stmtCsv,
          ledgerCsv: ledCsv,
        }),
      }),
      env,
      ctx
    );
    expect(restDiffCutoff.status).toBe(402);

    // Direction 2: REST -> MCP with identical inputs & cutoff must succeed
    const rest2 = await worker.fetch(
      new Request("https://clearrecon.pistacks.com/api/v1/reconcile", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Workspace-Id": "ws_fp_parity_2" },
        body: JSON.stringify({
          vendorName: "Alpha",
          currency: "USD",
          statementCutoffDate: "2026-11-30",
          statementCsv: stmtCsv,
          ledgerCsv: ledCsv,
        }),
      }),
      env,
      ctx
    );
    expect(rest2.status).toBe(200);
    const mcp2 = await worker.fetch(
      new Request("https://clearrecon.pistacks.com/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Workspace-Id": "ws_fp_parity_2" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "reconcile_vendor_statement",
            arguments: {
              vendorName: "Alpha",
              currency: "USD",
              statementCutoffDate: "2026-11-30",
              statementCsv: stmtCsv,
              ledgerCsv: ledCsv,
            },
          },
        }),
      }),
      env,
      ctx
    );
    const mcp2Json = (await mcp2.json()) as { result?: { isError?: boolean } };
    expect(mcp2Json.result?.isError).not.toBe(true);
  });

  it("enforces exact Origin on cookie-authenticated mutations", async () => {
    const { env, ctx } = createRealDoEnv();
    const initRes = await worker.fetch(
      new Request("https://clearrecon.pistacks.com/api/v1/workspace/init", { method: "POST" }),
      env,
      ctx
    );
    const setCookie = initRes.headers.get("set-cookie") || "";
    const cookiePair = setCookie.split(";")[0];
    expect(cookiePair).toContain("__Host-cr_ws=");

    // Missing Origin on cookie-authenticated POST must be rejected with 403
    const noOrigin = await worker.fetch(
      new Request("https://clearrecon.pistacks.com/api/v1/reconcile", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookiePair },
        body: JSON.stringify({
          vendorName: "Alpha",
          currency: "USD",
          statementCsv: "Date,Ref,Type,Amount\n2026-11-01,INV-1,INVOICE,100.00",
          ledgerCsv: "Date,Ref,Type,Amount\n2026-11-01,INV-1,INVOICE,100.00",
        }),
      }),
      env,
      ctx
    );
    expect(noOrigin.status).toBe(403);

    // Exact public origin succeeds
    const goodOrigin = await worker.fetch(
      new Request("https://clearrecon.pistacks.com/api/v1/reconcile", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: cookiePair,
          Origin: "https://clearrecon.pistacks.com",
        },
        body: JSON.stringify({
          vendorName: "Alpha",
          currency: "USD",
          statementCsv: "Date,Ref,Type,Amount\n2026-11-01,INV-1,INVOICE,100.00",
          ledgerCsv: "Date,Ref,Type,Amount\n2026-11-01,INV-1,INVOICE,100.00",
        }),
      }),
      env,
      ctx
    );
    expect(goodOrigin.status).toBe(200);
  });

  it("never calls AI on truncated >7500-char statements and preserves provider token usage on malformed JSON/invalid amounts", async () => {
    // B1: Statement > 7,500 chars with offsetting transactions past the 7,500-char mark must NEVER invoke AI on a prefix
    let aiCalledOnLong = false;
    const filler = "Memo line without transactions.\n".repeat(250); // ~8,000 chars
    const longStatement =
      "Vendor Statement\n2026-11-01 INV-1 100.00\n" +
      filler +
      "2026-11-02 INV-2 50.00\n2026-11-03 CM-1 -50.00\nClosing Balance: 100.00\n";
    const longRes = await extractUnstructuredStatement({
      rawText: longStatement,
      defaultCurrency: "USD",
      allowAi: true,
      ai: {
        async run() {
          aiCalledOnLong = true;
          return {
            response: JSON.stringify({
              vendorName: "Test",
              currency: "USD",
              openingBalance: "0.00",
              closingBalance: "100.00",
              lines: [{ date: "2026-11-01", reference: "INV-1", type: "INVOICE", amount: "100.00" }],
            }),
            usage: { total_tokens: 1000 },
          };
        },
      },
    });
    expect(aiCalledOnLong).toBe(false);
    expect(longRes.extractionMethod).not.toBe("WORKERS_AI_LLAMA_3_3_70B");
    expect(longRes.lines).toHaveLength(3);
    expect(longRes.lines.map((l) => l.reference)).toEqual(["INV-1", "INV-2", "CM-1"]);

    // B1: Mixed-format statement with unparsed offsetting prose transactions MUST be marked INCOMPLETE and refuse sign-off!
    const { env, ctx } = createRealDoEnv();
    const proseMixed =
      "Vendor Statement\n2026-11-01 INV-1 100.00\n" +
      filler +
      "Invoice INV-2 for $50.00 dated Nov 2 2026\nCredit Note CM-1 for $50.00 dated Nov 3 2026\nClosing Balance: 100.00\n";
    const extHttp = await worker.fetch(
      new Request("https://clearrecon.pistacks.com/api/v1/extract-statement", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Workspace-Id": "ws_b1_incomplete" },
        body: JSON.stringify({ rawText: proseMixed, currency: "USD" }),
      }),
      env,
      ctx
    );
    const extJson = (await extHttp.json()) as {
      ok: boolean;
      extracted: {
        importId: string;
        sourceVerificationStatus: string;
        balanceEquationVerified: boolean;
        warnings: string[];
        lines: Array<{ date: string; reference: string; type: string; amountCents: number }>;
      };
    };
    expect(extJson.extracted.sourceVerificationStatus).toBe("INCOMPLETE");
    expect(extJson.extracted.balanceEquationVerified).toBe(false);
    expect(extJson.extracted.warnings.some((w) => /incomplete statement coverage/i.test(w))).toBe(true);

    const recIncomplete = await worker.fetch(
      new Request("https://clearrecon.pistacks.com/api/v1/reconcile", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Workspace-Id": "ws_b1_incomplete" },
        body: JSON.stringify({
          vendorName: "TestVendor",
          currency: "USD",
          importId: extJson.extracted.importId,
          statementCsv: "Date,Ref,Type,Amount\n2026-11-01,INV-1,INVOICE,100.00",
          ledgerCsv: "Date,Vendor,Ref,Type,Amount\n2026-11-01,TestVendor,INV-1,INVOICE,100.00",
        }),
      }),
      env,
      ctx
    );
    const recIncJson = (await recIncomplete.json()) as {
      result: { sourceVerification: { status: string; sourceClosingVerified: boolean }; summary: { readyForSignOff?: boolean } };
    };
    expect(recIncJson.result.sourceVerification.status).toBe("INCOMPLETE");
    expect(recIncJson.result.sourceVerification.sourceClosingVerified).toBe(false);
    expect(recIncJson.result.summary.readyForSignOff).toBe(false);

    // H1: Multi-step agent budget exhaustion stops before a second model step when actual bounded context cannot fit OR usage is missing
    expect(shouldStopForAgentBudget([{ toolResults: [{ ok: true }] }], 16000)).toBe(true);
    expect(shouldStopForAgentBudget([{ usage: { totalTokens: 8500 } }], 16000)).toBe(true);
    expect(
      shouldStopForAgentBudget(
        [{ usage: { totalTokens: 7500 }, text: "a".repeat(300), toolResults: [{ data: "x".repeat(900) }] }],
        16000
      )
    ).toBe(true);
    expect(shouldStopForAgentBudget([{ usage: { totalTokens: 5000 } }], 16000)).toBe(false);

    // H1: Partial step usage (step 1 missing usage, step 2 reports 2000) conservatively settles full reservation!
    expect(
      computeSafeAgentSettlementTokens([{ usage: undefined }, { usage: { totalTokens: 2000 } }], 16000)
    ).toBe(16000);
    expect(
      computeSafeAgentSettlementTokens([{ usage: { totalTokens: 1200 } }, { usage: { totalTokens: 800 } }], 16000)
    ).toBe(2000);

    // H1 + M1: Serialized agent tool output stays bounded even with many overrides, rules, and 1,400-char vendorName!
    const hugeToolPayload = {
      ok: true,
      revision: 1,
      vendorName: "V".repeat(1400),
      currency: "USD",
      balanceProof: { unexplainedDiff: "$0.00" },
      overrides: Array.from({ length: 40 }, (_, i) => ({ id: `ov_${i}`, kind: "MANUAL_MATCH", note: "long note ".repeat(8) })),
      vendorRules: Array.from({ length: 40 }, (_, i) => ({ id: `vr_${i}`, vendorName: `Vendor ${i}`, writeOffAccount: "Bank Charges" })),
    };
    const bounded = boundAgentToolOutput(hugeToolPayload);
    expect(new TextEncoder().encode(JSON.stringify(bounded)).length).toBeLessThanOrEqual(1000);

    // B1: Alternative monetary formats (ISO whole USD 50, decimal-comma 50,00 EUR, AND bare whole 50) all trigger INCOMPLETE!
    const usdWholeMixed =
      "Vendor Statement\n2026-11-01 INV-1 100.00\n" +
      "Invoice INV-2 for USD 50 dated Nov 2 2026\nCredit Note CM-1 for USD 50 dated Nov 3 2026\nClosing Balance: 100.00\n";
    const usdWholeRes = extractStatementDeterministic(usdWholeMixed, "USD");
    expect(usdWholeRes.sourceVerificationStatus).toBe("INCOMPLETE");
    expect(usdWholeRes.balanceEquationVerified).toBe(false);

    const eurCommaMixed =
      "Vendor Statement\n2026-11-01 INV-1 100.00\n" +
      "Invoice INV-2 for 50,00 EUR dated Nov 2 2026\nCredit Note CM-1 for 50,00 EUR dated Nov 3 2026\nClosing Balance: 100.00\n";
    const eurCommaRes = extractStatementDeterministic(eurCommaMixed, "EUR");
    expect(eurCommaRes.sourceVerificationStatus).toBe("INCOMPLETE");
    expect(eurCommaRes.balanceEquationVerified).toBe(false);

    const bareWholeMixed =
      "Vendor Statement\n2026-11-01 INV-1 100.00\n" +
      "Invoice INV-2 for 50 dated Nov 2 2026\nCredit Note CM-1 for 50 dated Nov 3 2026\nClosing Balance: 100.00\n";
    const bareWholeRes = extractStatementDeterministic(bareWholeMixed, "USD");
    expect(bareWholeRes.sourceVerificationStatus).toBe("INCOMPLETE");
    expect(bareWholeRes.balanceEquationVerified).toBe(false);

    // B2: Workers AI substituting/duplicating lines (matching count=3 and balance=$100) CANNOT erase INCOMPLETE!
    const aiSubstitutionAttempt = await extractUnstructuredStatement({
      rawText: bareWholeMixed,
      defaultCurrency: "USD",
      allowAi: true,
      ai: {
        async run() {
          return {
            response: JSON.stringify({
              vendorName: "Test",
              currency: "USD",
              openingBalance: "0.00",
              closingBalance: "100.00",
              lines: [
                { date: "2026-11-01", reference: "INV-1", type: "INVOICE", amount: "100.00" },
                { date: "2026-11-01", reference: "INV-1", type: "INVOICE", amount: "100.00" },
                { date: "2026-11-03", reference: "CM-1", type: "CREDIT_NOTE", amount: "100.00" },
              ],
            }),
            usage: { total_tokens: 900 },
          };
        },
      },
    });
    expect(aiSubstitutionAttempt.sourceVerificationStatus).toBe("INCOMPLETE");
    expect(aiSubstitutionAttempt.balanceEquationVerified).toBe(false);
    expect(aiSubstitutionAttempt.tokensUsed).toBe(900);

    // B1 (R10): AI distorting offsetting amounts 10x ($50 -> $500) with matching refs & balance MUST NOT receive VERIFIED!
    const ai10xDistortion = await extractUnstructuredStatement({
      rawText: bareWholeMixed,
      defaultCurrency: "USD",
      allowAi: true,
      ai: {
        async run() {
          return {
            response: JSON.stringify({
              vendorName: "Test",
              currency: "USD",
              openingBalance: "0.00",
              closingBalance: "100.00",
              lines: [
                { date: "2026-11-01", reference: "INV-1", type: "INVOICE", amount: "100.00" },
                { date: "2026-11-02", reference: "INV-2", type: "INVOICE", amount: "500.00" },
                { date: "2026-11-03", reference: "CM-1", type: "CREDIT_NOTE", amount: "500.00" },
              ],
            }),
            usage: { total_tokens: 950 },
          };
        },
      },
    });
    expect(ai10xDistortion.sourceVerificationStatus).toBe("INCOMPLETE");
    expect(ai10xDistortion.tokensUsed).toBe(950);

    // Even when AI returns exact $50 amounts on deterministic INCOMPLETE text, sourceVerificationStatus stays INCOMPLETE (blocks sign-off)!
    const aiExactOnIncomplete = await extractUnstructuredStatement({
      rawText: bareWholeMixed,
      defaultCurrency: "USD",
      allowAi: true,
      ai: {
        async run() {
          return {
            response: JSON.stringify({
              vendorName: "Test",
              currency: "USD",
              openingBalance: "0.00",
              closingBalance: "100.00",
              lines: [
                { date: "2026-11-01", reference: "INV-1", type: "INVOICE", amount: "100.00" },
                { date: "2026-11-02", reference: "INV-2", type: "INVOICE", amount: "50.00" },
                { date: "2026-11-03", reference: "CM-1", type: "CREDIT_NOTE", amount: "50.00" },
              ],
            }),
            usage: { total_tokens: 800 },
          };
        },
      },
    });
    expect(aiExactOnIncomplete.sourceVerificationStatus).toBe("INCOMPLETE");
    expect(aiExactOnIncomplete.tokensUsed).toBe(800);

    // B1 (R11): Already VERIFIED deterministic regex statement is returned immediately without calling AI (blocks amount swap!)
    let aiCalledOnVerifiedRegex = false;
    const verifiedRegexRes = await extractUnstructuredStatement({
      rawText: "Vendor Statement\n2026-11-01 INV-1 100.00\n2026-11-02 INV-2 50.00\nClosing Balance: 150.00\n",
      defaultCurrency: "USD",
      allowAi: true,
      ai: {
        async run() {
          aiCalledOnVerifiedRegex = true;
          return {
            response: JSON.stringify({
              vendorName: "Test",
              currency: "USD",
              openingBalance: "0.00",
              closingBalance: "150.00",
              lines: [
                { date: "2026-11-01", reference: "INV-1", type: "INVOICE", amount: "50.00" },
                { date: "2026-11-02", reference: "INV-2", type: "INVOICE", amount: "100.00" },
              ],
            }),
            usage: { total_tokens: 500 },
          };
        },
      },
    });
    expect(aiCalledOnVerifiedRegex).toBe(false);
    expect(verifiedRegexRes.sourceVerificationStatus).toBe("VERIFIED");
    expect(verifiedRegexRes.lines.map((l) => [l.reference, l.amountCents])).toEqual([
      ["INV-1", 10000],
      ["INV-2", 5000],
    ]);

    // B2-A (R11): Missing source closing balance (NO_SOURCE_CLOSING) cannot be upgraded to VERIFIED by AI-invented closing balance!
    const noClosingRes = await extractUnstructuredStatement({
      rawText: "Vendor Statement\n2026-11-01 INV-1 100.00\n2026-11-02 INV-2 50.00\n",
      defaultCurrency: "USD",
      allowAi: true,
      ai: {
        async run() {
          return {
            response: JSON.stringify({
              vendorName: "Test",
              currency: "USD",
              openingBalance: "0.00",
              closingBalance: "150.00",
              lines: [
                { date: "2026-11-01", reference: "INV-1", type: "INVOICE", amount: "100.00" },
                { date: "2026-11-02", reference: "INV-2", type: "INVOICE", amount: "50.00" },
              ],
            }),
            usage: { total_tokens: 450 },
          };
        },
      },
    });
    expect(noClosingRes.sourceVerificationStatus).toBe("NO_SOURCE_CLOSING");
    expect(noClosingRes.extractedClosingBalanceCents).toBeUndefined();

    // B2-B (R11): Contradictory source closing balance ($175 vs $150 lines) preserves MISMATCH and $175 closing!
    const mismatchRes = await extractUnstructuredStatement({
      rawText: "Vendor Statement\n2026-11-01 INV-1 100.00\n2026-11-02 INV-2 50.00\nClosing Balance: 175.00\n",
      defaultCurrency: "USD",
      allowAi: true,
      ai: {
        async run() {
          return {
            response: JSON.stringify({
              vendorName: "Test",
              currency: "USD",
              openingBalance: "0.00",
              closingBalance: "150.00",
              lines: [
                { date: "2026-11-01", reference: "INV-1", type: "INVOICE", amount: "100.00" },
                { date: "2026-11-02", reference: "INV-2", type: "INVOICE", amount: "50.00" },
              ],
            }),
            usage: { total_tokens: 480 },
          };
        },
      },
    });
    expect(mismatchRes.sourceVerificationStatus).toBe("MISMATCH");
    expect(mismatchRes.extractedClosingBalanceCents).toBe(17500);
    expect(mismatchRes.balanceDiscrepancyCents).toBe(2500);

    // H1 (R12): Explicit $0.00 opening balance cannot be replaced by AI-fabricated $25.00 opening balance!
    const zeroOpenText =
      "Vendor Statement\nOpening Balance: 0.00\n2026-11-01 INV-1 100.00\n2026-11-02 INV-2 50.00\nClosing Balance: 175.00\n";
    const zeroOpenAiRes = await extractUnstructuredStatement({
      rawText: zeroOpenText,
      defaultCurrency: "USD",
      allowAi: true,
      ai: {
        async run() {
          return {
            response: JSON.stringify({
              vendorName: "Test",
              currency: "USD",
              openingBalance: "25.00",
              closingBalance: "175.00",
              lines: [
                { date: "2026-11-01", reference: "INV-1", type: "INVOICE", amount: "100.00" },
                { date: "2026-11-02", reference: "INV-2", type: "INVOICE", amount: "50.00" },
              ],
            }),
            usage: { total_tokens: 490 },
          };
        },
      },
    });
    expect(zeroOpenAiRes.openingBalanceCents).toBe(0);
    expect(zeroOpenAiRes.sourceVerificationStatus).toBe("MISMATCH");
    expect(zeroOpenAiRes.balanceDiscrepancyCents).toBe(2500);

    // B1 (R12): Client-supplied opening balance differing from stored import opening MUST trigger EDITED_AFTER_EXTRACTION & withhold sign-off!
    const extZeroHttp = await worker.fetch(
      new Request("https://clearrecon.pistacks.com/api/v1/extract-statement", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Workspace-Id": "ws_open_tamper" },
        body: JSON.stringify({ rawText: zeroOpenText, currency: "USD" }),
      }),
      env,
      ctx
    );
    const extZeroJson = (await extZeroHttp.json()) as { extracted: { importId: string } };
    const tamperedOpenRec = await worker.fetch(
      new Request("https://clearrecon.pistacks.com/api/v1/reconcile", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Workspace-Id": "ws_open_tamper" },
        body: JSON.stringify({
          vendorName: "TestVendor",
          currency: "USD",
          importId: extZeroJson.extracted.importId,
          statementOpeningCents: 2500,
          ledgerOpeningCents: 2500,
          statementCsv: "Date,Ref,Type,Amount\n2026-11-01,INV-1,INVOICE,100.00\n2026-11-02,INV-2,INVOICE,50.00",
          ledgerCsv: "Date,Vendor,Ref,Type,Amount\n2026-11-01,TestVendor,INV-1,INVOICE,100.00\n2026-11-02,TestVendor,INV-2,INVOICE,50.00",
        }),
      }),
      env,
      ctx
    );
    const tamperedJson = (await tamperedOpenRec.json()) as {
      result: { sourceVerification: { status: string; sourceClosingVerified: boolean }; summary: { readyForSignOff?: boolean } };
    };
    expect(tamperedJson.result.sourceVerification.status).toBe("EDITED_AFTER_EXTRACTION");
    expect(tamperedJson.result.sourceVerification.sourceClosingVerified).toBe(false);
    expect(tamperedJson.result.summary.readyForSignOff).toBe(false);

    // B1 (R13): Dated opening & closing balance lines (ISO and regional dates) MUST NOT capture the year as money!
    const datedIso =
      "Opening Balance as of 2026-11-01: $0.00\n2026-11-02 INV-1 100.00\n2026-11-03 CM-1 -100.00\nClosing Balance as of 2026-11-30: $25.00\n";
    const datedIsoRes = extractStatementDeterministic(datedIso, "USD");
    expect(datedIsoRes.openingBalanceCents).toBe(0);
    expect(datedIsoRes.extractedClosingBalanceCents).toBe(2500);
    expect(datedIsoRes.sourceVerificationStatus).toBe("MISMATCH");
    expect(datedIsoRes.balanceDiscrepancyCents).toBe(2500);

    const datedRegional =
      "Balance B/F (31/12/2025): $120.00\n2026-01-05 INV-1 80.00\nClosing Balance 31/01/2026: $200.00\n";
    const datedRegionalRes = extractStatementDeterministic(datedRegional, "USD");
    expect(datedRegionalRes.openingBalanceCents).toBe(12000);
    expect(datedRegionalRes.extractedClosingBalanceCents).toBe(20000);
    expect(datedRegionalRes.sourceVerificationStatus).toBe("VERIFIED");

    // H1 (R13): Nonzero opening balance difference withholds automatic readyForSignOff even when lines match!
    const openGapRecon = reconcileStatementVsLedger({
      vendorName: "Acme",
      currency: "USD",
      statementOpeningCents: 2500,
      ledgerOpeningCents: 0,
      sourceVerification: {
        status: "VERIFIED",
        sourceClosingVerified: true,
        openingBalanceCents: 2500,
        extractedClosingBalanceCents: 12500,
        computedClosingBalanceCents: 12500,
        discrepancyCents: 0,
      },
      statementLines: parseStatementCsv("Date,Ref,Type,Amount\n2026-11-01,INV-1,INVOICE,100.00").lines,
      ledgerLines: parseLedgerCsv("Date,Vendor,Ref,Type,Amount\n2026-11-01,Acme,INV-1,INVOICE,100.00").lines,
    });
    expect(openGapRecon.balanceProof.targetGapCents).toBe(2500);
    expect(openGapRecon.summary.readyForSignOff).toBe(false);
    expect(openGapRecon.warnings.some((w) => /opening balance difference/i.test(w))).toBe(true);

    // B1 (R14): European, space-separated, and US thousands-separated closing balances preserve full magnitude
    const euCases: Array<{ closing: string; status: string; disc: number }> = [
      { closing: "€1.150,00", status: "MISMATCH", disc: 100000 },
      { closing: "€1 150,00", status: "MISMATCH", disc: 100000 },
      { closing: "1.150,00 EUR", status: "MISMATCH", disc: 100000 },
      { closing: "€150,00", status: "VERIFIED", disc: 0 },
      { closing: "€1,150.00", status: "MISMATCH", disc: 100000 },
    ];
    for (const tc of euCases) {
      const euText = `Vendor Statement\nOpening Balance as of 2026-11-01: €0,00\n2026-11-02 INV-1 150,00\nClosing Balance as of 2026-11-30: ${tc.closing}\n`;
      const euRes = extractStatementDeterministic(euText, "EUR");
      expect(euRes.sourceVerificationStatus).toBe(tc.status);
      expect(euRes.balanceDiscrepancyCents).toBe(tc.disc);
    }

    // End-to-end HTTP extraction -> persisted import -> reconciliation for €1.150,00 closing vs €150 invoice
    const euHttpExt = await worker.fetch(
      new Request("https://clearrecon.pistacks.com/api/v1/extract-statement", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Workspace-Id": "ws_eu_thousands" },
        body: JSON.stringify({
          rawText:
            "Vendor Statement\nOpening Balance as of 2026-11-01: €0,00\n2026-11-02 INV-1 150,00\nClosing Balance as of 2026-11-30: €1.150,00\n",
          currency: "EUR",
        }),
      }),
      env,
      ctx
    );
    const euExtJson = (await euHttpExt.json()) as { extracted: { importId: string; extractedClosingBalanceCents: number } };
    expect(euExtJson.extracted.extractedClosingBalanceCents).toBe(115000);
    const euHttpRec = await worker.fetch(
      new Request("https://clearrecon.pistacks.com/api/v1/reconcile", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Workspace-Id": "ws_eu_thousands" },
        body: JSON.stringify({
          vendorName: "EuroVendor",
          currency: "EUR",
          importId: euExtJson.extracted.importId,
          statementCsv: "Date,Ref,Type,Amount,Currency\n2026-11-02,INV-1,INVOICE,150.00,EUR",
          ledgerCsv: "Date,Vendor,Ref,Type,Amount,Currency\n2026-11-02,EuroVendor,INV-1,INVOICE,150.00,EUR",
        }),
      }),
      env,
      ctx
    );
    const euRecJson = (await euHttpRec.json()) as {
      result: { sourceVerification: { status: string; discrepancyCents: number }; summary: { readyForSignOff?: boolean } };
    };
    expect(euRecJson.result.sourceVerification.status).toBe("MISMATCH");
    expect(euRecJson.result.sourceVerification.discrepancyCents).toBe(100000);
    expect(euRecJson.result.summary.readyForSignOff).toBe(false);

    // B1 (R15): Swiss straight/curly apostrophe opening balances + fail-closed on unparseable labeled opening
    const openingCases: Array<{ opening: string; expectedOpen: number; status: string }> = [
      { opening: "€1'150.00", expectedOpen: 115000, status: "MISMATCH" },
      { opening: "€1’150.00", expectedOpen: 115000, status: "MISMATCH" },
      { opening: "€1.150,00", expectedOpen: 115000, status: "MISMATCH" },
      { opening: "€1 150,00", expectedOpen: 115000, status: "MISMATCH" },
      { opening: "€0,00", expectedOpen: 0, status: "VERIFIED" },
      { opening: "€1_150??", expectedOpen: 0, status: "INCOMPLETE" },
    ];
    for (const oc of openingCases) {
      const txt = `Opening Balance as of 2026-11-01: ${oc.opening}\n2026-11-02 INV-1 150,00\nClosing Balance as of 2026-11-30: €150,00\n`;
      const res = extractStatementDeterministic(txt, "EUR");
      expect(res.openingBalanceCents).toBe(oc.expectedOpen);
      expect(res.sourceVerificationStatus).toBe(oc.status);
    }

    // End-to-end HTTP case: unparseable labeled opening MUST withhold sourceClosingVerified and readyForSignOff!
    const badOpenExt = await worker.fetch(
      new Request("https://clearrecon.pistacks.com/api/v1/extract-statement", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Workspace-Id": "ws_bad_open" },
        body: JSON.stringify({
          rawText:
            "Opening Balance as of 2026-11-01: €1_150??\n2026-11-02 INV-1 150,00\nClosing Balance as of 2026-11-30: €150,00\n",
          currency: "EUR",
        }),
      }),
      env,
      ctx
    );
    const badOpenExtJson = (await badOpenExt.json()) as {
      extracted: { importId: string; sourceVerificationStatus: string };
    };
    expect(badOpenExtJson.extracted.sourceVerificationStatus).toBe("INCOMPLETE");
    const badOpenRec = await worker.fetch(
      new Request("https://clearrecon.pistacks.com/api/v1/reconcile", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Workspace-Id": "ws_bad_open" },
        body: JSON.stringify({
          vendorName: "EuroVendor",
          currency: "EUR",
          importId: badOpenExtJson.extracted.importId,
          statementCsv: "Date,Ref,Type,Amount,Currency\n2026-11-02,INV-1,INVOICE,150.00,EUR",
          ledgerCsv: "Date,Vendor,Ref,Type,Amount,Currency\n2026-11-02,EuroVendor,INV-1,INVOICE,150.00,EUR",
        }),
      }),
      env,
      ctx
    );
    const badOpenRecJson = (await badOpenRec.json()) as {
      result: { sourceVerification: { status: string; sourceClosingVerified: boolean }; summary: { readyForSignOff?: boolean } };
    };
    expect(badOpenRecJson.result.sourceVerification.status).toBe("INCOMPLETE");
    expect(badOpenRecJson.result.sourceVerification.sourceClosingVerified).toBe(false);
    expect(badOpenRecJson.result.summary.readyForSignOff).toBe(false);

    // B1 (R16): Malformed opening/closing preceding a valid CSV table MUST return INCOMPLETE & withhold sign-off!
    const badCsvOpen = "Opening Balance: €1_150??\nDate,Ref,Amount\n2026-11-02,INV-1,150.00\n,Closing Balance,150.00\n";
    const badCsvOpenRes = extractStatementDeterministic(badCsvOpen, "EUR");
    expect(badCsvOpenRes.sourceVerificationStatus).toBe("INCOMPLETE");
    expect(badCsvOpenRes.balanceEquationVerified).toBe(false);

    const badCsvClose = "Date,Ref,Amount\n2026-11-02,INV-1,150.00\nClosing Balance: €1_150??\n";
    let badCsvCloseRejectedOrIncomplete = false;
    try {
      const badCsvCloseRes = extractStatementDeterministic(badCsvClose, "EUR");
      badCsvCloseRejectedOrIncomplete =
        badCsvCloseRes.sourceVerificationStatus === "INCOMPLETE" && !badCsvCloseRes.balanceEquationVerified;
    } catch {
      badCsvCloseRejectedOrIncomplete = true;
    }
    expect(badCsvCloseRejectedOrIncomplete).toBe(true);

    // B2 (R16): Repeated grouping spaces parse full amount (115000); invalid intervening chars (_ / ?) fail closed (INCOMPLETE)!
    const twoSpaceRes = extractStatementDeterministic(
      "Opening Balance: €0,00\n2026-11-02 INV-1 150,00\nClosing Balance: €1  150,00\n",
      "EUR"
    );
    expect(twoSpaceRes.extractedClosingBalanceCents).toBe(115000);
    expect(twoSpaceRes.sourceVerificationStatus).toBe("MISMATCH");

    for (const badClose of ["€1_150,00", "€1?150,00"]) {
      const r = extractStatementDeterministic(
        `Opening Balance: €0,00\n2026-11-02 INV-1 150,00\nClosing Balance: ${badClose}\n`,
        "EUR"
      );
      expect(r.sourceVerificationStatus).toBe("INCOMPLETE");
      expect(r.balanceEquationVerified).toBe(false);
    }

    // B1 (R17): Negative balance polarity preserved for leading minus, parentheses, and CR notation
    const negClose = extractStatementDeterministic(
      "Opening Balance: €0,00\n2026-11-02 INV-1 150,00\nClosing Balance: -€150,00\n",
      "EUR"
    );
    expect(negClose.extractedClosingBalanceCents).toBe(-15000);
    expect(negClose.sourceVerificationStatus).toBe("MISMATCH");
    expect(negClose.balanceDiscrepancyCents).toBe(-30000);

    const negOpen = extractStatementDeterministic(
      "Opening Balance: -€150.00\n2026-11-02 INV-1 150.00\nClosing Balance: €0.00\n",
      "EUR"
    );
    expect(negOpen.openingBalanceCents).toBe(-15000);
    expect(negOpen.sourceVerificationStatus).toBe("VERIFIED");

    // B2 (R17): Explicit Closing Balance takes precedence over later Total Due; conflicting or sticky-malformed labels -> INCOMPLETE; identical duplicates pass
    const explicitVsDue = extractStatementDeterministic(
      "Opening Balance: €0,00\n2026-11-02 INV-1 150,00\nClosing Balance: €175,00\nTotal Due: €150,00\n",
      "EUR"
    );
    expect(explicitVsDue.extractedClosingBalanceCents).toBe(17500);
    expect(explicitVsDue.sourceVerificationStatus).toBe("MISMATCH");

    const conflictingClose = extractStatementDeterministic(
      "Opening Balance: €0,00\n2026-11-02 INV-1 150,00\nClosing Balance: €175,00\nClosing Balance: €150,00\n",
      "EUR"
    );
    expect(conflictingClose.sourceVerificationStatus).toBe("INCOMPLETE");

    const stickyMalformedClose = extractStatementDeterministic(
      "Opening Balance: €0,00\n2026-11-02 INV-1 150,00\nClosing Balance: €1_150??\nTotal Due: €150,00\n",
      "EUR"
    );
    expect(stickyMalformedClose.sourceVerificationStatus).toBe("INCOMPLETE");

    const duplicateIdenticalClose = extractStatementDeterministic(
      "Opening Balance: €0,00\n2026-11-02 INV-1 150,00\nClosing Balance: €150,00\nClosing Balance: €150,00\n",
      "EUR"
    );
    expect(duplicateIdenticalClose.sourceVerificationStatus).toBe("VERIFIED");

    const conflictingOpen = extractStatementDeterministic(
      "Opening Balance: €0,00\nOpening Balance: €25,00\n2026-11-02 INV-1 150,00\nClosing Balance: €150,00\n",
      "EUR"
    );
    expect(conflictingOpen.sourceVerificationStatus).toBe("INCOMPLETE");

    // B1 (R18): CSV summary parsing preserves CR polarity as negative (-15000 -> rejects mismatch against +150 invoice, accepts balanced -150 credit!)
    expect(() =>
      parseStatementCsv("Date,Reference,Amount\n2026-11-02,INV-1,150.00\n,Closing Balance,150.00 CR", "EUR")
    ).toThrow(/closing balance/i);
    const csvCrBalanced = parseStatementCsv(
      "Date,Reference,Type,Amount\n2026-11-02,CM-1,CREDIT_NOTE,150.00\n,Closing Balance,,150.00 CR",
      "EUR"
    );
    expect(csvCrBalanced.extractedClosingBalanceCents).toBe(-15000);
    const csvCrOpen = parseStatementCsv("Date,Reference,Amount\n,Opening Balance,150.00 CR\n2026-11-02,INV-1,150.00", "EUR");
    expect(csvCrOpen.openingBalanceCents).toBe(-15000);

    // B2 (R18): XLSX import with conflicting Closing Balances persists hasIncompleteWarnings=true -> INCOMPLETE & readyForSignOff=false!
    const conflictSheetXml = `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Date</t></is></c><c r="B1" t="inlineStr"><is><t>Reference</t></is></c><c r="C1" t="inlineStr"><is><t>Amount</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>2026-11-05</t></is></c><c r="B2" t="inlineStr"><is><t>INV-EUR-1</t></is></c><c r="C2"><v>150.00</v></c></row><row r="3"><c r="B3" t="inlineStr"><is><t>Closing Balance</t></is></c><c r="C3"><v>175.00</v></c></row><row r="4"><c r="B4" t="inlineStr"><is><t>Closing Balance</t></is></c><c r="C4"><v>150.00</v></c></row></sheetData></worksheet>`;
    const conflictXlsx = zipSync({
      "xl/workbook.xml": strToU8(`<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>`),
      "xl/_rels/workbook.xml.rels": strToU8(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`),
      "xl/worksheets/sheet1.xml": strToU8(conflictSheetXml),
    });
    const conflictImp = await worker.fetch(
      new Request("https://clearrecon.pistacks.com/api/v1/import-file?currency=EUR", {
        method: "POST",
        headers: { "X-Workspace-Id": "ws_xlsx_conflict" },
        body: conflictXlsx,
      }),
      env,
      ctx
    );
    const conflictImpJson = (await conflictImp.json()) as { importId: string; csvText: string };
    const conflictRec = await worker.fetch(
      new Request("https://clearrecon.pistacks.com/api/v1/reconcile", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Workspace-Id": "ws_xlsx_conflict" },
        body: JSON.stringify({
          vendorName: "EuroVendor",
          currency: "EUR",
          importId: conflictImpJson.importId,
          statementCsv: conflictImpJson.csvText,
          ledgerCsv: "Date,Vendor,Reference,Amount,Currency\n2026-11-05,EuroVendor,INV-EUR-1,150.00,EUR",
        }),
      }),
      env,
      ctx
    );
    const conflictRecJson = (await conflictRec.json()) as {
      result: { sourceVerification: { status: string; sourceClosingVerified: boolean }; summary: { readyForSignOff?: boolean } };
    };
    expect(conflictRecJson.result.sourceVerification.status).toBe("INCOMPLETE");
    expect(conflictRecJson.result.sourceVerification.sourceClosingVerified).toBe(false);
    expect(conflictRecJson.result.summary.readyForSignOff).toBe(false);

    // Identical repeated Closing Balance in XLSX remains VERIFIED!
    const dupSheetXml = conflictSheetXml.replace("<v>175.00</v>", "<v>150.00</v>");
    const dupXlsx = zipSync({
      "xl/workbook.xml": strToU8(`<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>`),
      "xl/_rels/workbook.xml.rels": strToU8(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`),
      "xl/worksheets/sheet1.xml": strToU8(dupSheetXml),
    });
    const dupImp = await worker.fetch(
      new Request("https://clearrecon.pistacks.com/api/v1/import-file?currency=EUR", {
        method: "POST",
        headers: { "X-Workspace-Id": "ws_xlsx_dup" },
        body: dupXlsx,
      }),
      env,
      ctx
    );
    const dupImpJson = (await dupImp.json()) as { importId: string; csvText: string };
    const dupRec = await worker.fetch(
      new Request("https://clearrecon.pistacks.com/api/v1/reconcile", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Workspace-Id": "ws_xlsx_dup" },
        body: JSON.stringify({
          vendorName: "EuroVendor",
          currency: "EUR",
          importId: dupImpJson.importId,
          statementCsv: dupImpJson.csvText,
          ledgerCsv: "Date,Vendor,Reference,Amount,Currency\n2026-11-05,EuroVendor,INV-EUR-1,150.00,EUR",
        }),
      }),
      env,
      ctx
    );
    const dupRecJson = (await dupRec.json()) as {
      result: { sourceVerification: { status: string; sourceClosingVerified: boolean }; summary: { readyForSignOff?: boolean } };
    };
    expect(dupRecJson.result.sourceVerification.status).toBe("VERIFIED");
    expect(dupRecJson.result.summary.readyForSignOff).toBe(true);

    // B1 (R19): Pre-header control totals in XLSX (above transaction header) MUST be enforced!
    const makeSheetXlsx = (rowsXml: string) =>
      zipSync({
        "xl/workbook.xml": strToU8(`<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>`),
        "xl/_rels/workbook.xml.rels": strToU8(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`),
        "xl/worksheets/sheet1.xml": strToU8(`<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rowsXml}</sheetData></worksheet>`),
      });
    const runXlsxFlow = async (wsId: string, xlsxBytes: Uint8Array) => {
      const imp = await worker.fetch(
        new Request("https://clearrecon.pistacks.com/api/v1/import-file?currency=EUR", {
          method: "POST",
          headers: { "X-Workspace-Id": wsId },
          body: xlsxBytes,
        }),
        env,
        ctx
      );
      const impJson = (await imp.json()) as { importId?: string; csvText: string };
      const rec = await worker.fetch(
        new Request("https://clearrecon.pistacks.com/api/v1/reconcile", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Workspace-Id": wsId },
          body: JSON.stringify({
            vendorName: "EuroVendor",
            currency: "EUR",
            importId: impJson.importId,
            statementCsv: impJson.csvText,
            ledgerCsv: "Date,Vendor,Reference,Amount,Currency\n2026-11-05,EuroVendor,INV-EUR-1,150.00,EUR",
          }),
        }),
        env,
        ctx
      );
      return { status: rec.status, body: (await rec.json()) as { result?: { sourceVerification?: { status: string; sourceClosingVerified: boolean }; summary?: { readyForSignOff?: boolean } } } };
    };

    // Case 1: €175 closing above header, €150 closing below -> INCOMPLETE & sign-off withheld
    const preCloseConflict = await runXlsxFlow(
      "ws_pre_close_conflict",
      makeSheetXlsx(
        `<row r="1"><c r="B1" t="inlineStr"><is><t>Closing Balance</t></is></c><c r="C1"><v>175.00</v></c></row>` +
        `<row r="2"><c r="A2" t="inlineStr"><is><t>Date</t></is></c><c r="B2" t="inlineStr"><is><t>Reference</t></is></c><c r="C2" t="inlineStr"><is><t>Amount</t></is></c></row>` +
        `<row r="3"><c r="A3" t="inlineStr"><is><t>2026-11-05</t></is></c><c r="B3" t="inlineStr"><is><t>INV-EUR-1</t></is></c><c r="C3"><v>150.00</v></c></row>` +
        `<row r="4"><c r="B4" t="inlineStr"><is><t>Closing Balance</t></is></c><c r="C4"><v>150.00</v></c></row>`
      )
    );
    expect(preCloseConflict.body.result?.sourceVerification?.status).toBe("INCOMPLETE");
    expect(preCloseConflict.body.result?.summary?.readyForSignOff).toBe(false);

    // Case 2: €25 opening above header, €150 invoice, €150 closing -> rejected (400) or MISMATCH (never VERIFIED!)
    const preOpenMismatch = await runXlsxFlow(
      "ws_pre_open_mismatch",
      makeSheetXlsx(
        `<row r="1"><c r="B1" t="inlineStr"><is><t>Opening Balance</t></is></c><c r="C1"><v>25.00</v></c></row>` +
        `<row r="2"><c r="A2" t="inlineStr"><is><t>Date</t></is></c><c r="B2" t="inlineStr"><is><t>Reference</t></is></c><c r="C2" t="inlineStr"><is><t>Amount</t></is></c></row>` +
        `<row r="3"><c r="A3" t="inlineStr"><is><t>2026-11-05</t></is></c><c r="B3" t="inlineStr"><is><t>INV-EUR-1</t></is></c><c r="C3"><v>150.00</v></c></row>` +
        `<row r="4"><c r="B4" t="inlineStr"><is><t>Closing Balance</t></is></c><c r="C4"><v>150.00</v></c></row>`
      )
    );
    expect(preOpenMismatch.status === 400 || preOpenMismatch.body.result?.summary?.readyForSignOff === false).toBe(true);

    // Case 3: Unreadable opening above header -> INCOMPLETE & sign-off withheld
    const preOpenBad = await runXlsxFlow(
      "ws_pre_open_bad",
      makeSheetXlsx(
        `<row r="1"><c r="B1" t="inlineStr"><is><t>Opening Balance</t></is></c><c r="C1" t="inlineStr"><is><t>€1_150??</t></is></c></row>` +
        `<row r="2"><c r="A2" t="inlineStr"><is><t>Date</t></is></c><c r="B2" t="inlineStr"><is><t>Reference</t></is></c><c r="C2" t="inlineStr"><is><t>Amount</t></is></c></row>` +
        `<row r="3"><c r="A3" t="inlineStr"><is><t>2026-11-05</t></is></c><c r="B3" t="inlineStr"><is><t>INV-EUR-1</t></is></c><c r="C3"><v>150.00</v></c></row>` +
        `<row r="4"><c r="B4" t="inlineStr"><is><t>Closing Balance</t></is></c><c r="C4"><v>150.00</v></c></row>`
      )
    );
    expect(preOpenBad.body.result?.sourceVerification?.status).toBe("INCOMPLETE");
    expect(preOpenBad.body.result?.summary?.readyForSignOff).toBe(false);

    // B1 (R20): Multi-column account summary pre-header rows associate each label strictly with its own value cell!
    // Repro A: Opening Balance,25.00,Past Due,0.00 -> must NOT take 0.00 from Past Due!
    const multiColOpen = await runXlsxFlow(
      "ws_multi_open",
      makeSheetXlsx(
        `<row r="1"><c r="A1" t="inlineStr"><is><t>Opening Balance</t></is></c><c r="B1"><v>25.00</v></c><c r="C1" t="inlineStr"><is><t>Past Due</t></is></c><c r="D1"><v>0.00</v></c></row>` +
        `<row r="2"><c r="A2" t="inlineStr"><is><t>Date</t></is></c><c r="B2" t="inlineStr"><is><t>Reference</t></is></c><c r="C2" t="inlineStr"><is><t>Amount</t></is></c></row>` +
        `<row r="3"><c r="A3" t="inlineStr"><is><t>2026-11-05</t></is></c><c r="B3" t="inlineStr"><is><t>INV-EUR-1</t></is></c><c r="C3"><v>150.00</v></c></row>` +
        `<row r="4"><c r="B4" t="inlineStr"><is><t>Closing Balance</t></is></c><c r="C4"><v>150.00</v></c></row>`
      )
    );
    expect(multiColOpen.status === 400 || multiColOpen.body.result?.summary?.readyForSignOff === false).toBe(true);

    // Repro B: Closing Balance,175.00,Total Due,150.00 + footer Closing Balance,150.00 -> conflicting explicit closings -> INCOMPLETE!
    const multiColCloseConflict = await runXlsxFlow(
      "ws_multi_close_conflict",
      makeSheetXlsx(
        `<row r="1"><c r="A1" t="inlineStr"><is><t>Closing Balance</t></is></c><c r="B1"><v>175.00</v></c><c r="C1" t="inlineStr"><is><t>Total Due</t></is></c><c r="D1"><v>150.00</v></c></row>` +
        `<row r="2"><c r="A2" t="inlineStr"><is><t>Date</t></is></c><c r="B2" t="inlineStr"><is><t>Reference</t></is></c><c r="C2" t="inlineStr"><is><t>Amount</t></is></c></row>` +
        `<row r="3"><c r="A3" t="inlineStr"><is><t>2026-11-05</t></is></c><c r="B3" t="inlineStr"><is><t>INV-EUR-1</t></is></c><c r="C3"><v>150.00</v></c></row>` +
        `<row r="4"><c r="B4" t="inlineStr"><is><t>Closing Balance</t></is></c><c r="C4"><v>150.00</v></c></row>`
      )
    );
    expect(multiColCloseConflict.body.result?.sourceVerification?.status).toBe("INCOMPLETE");
    expect(multiColCloseConflict.body.result?.summary?.readyForSignOff).toBe(false);

    // Repro C: Opening Balance,€1_150??,Past Due,0.00 -> malformed opening MUST NOT be masked by Past Due 0.00!
    const multiColBadOpen = await runXlsxFlow(
      "ws_multi_bad_open",
      makeSheetXlsx(
        `<row r="1"><c r="A1" t="inlineStr"><is><t>Opening Balance</t></is></c><c r="B1" t="inlineStr"><is><t>€1_150??</t></is></c><c r="C1" t="inlineStr"><is><t>Past Due</t></is></c><c r="D1"><v>0.00</v></c></row>` +
        `<row r="2"><c r="A2" t="inlineStr"><is><t>Date</t></is></c><c r="B2" t="inlineStr"><is><t>Reference</t></is></c><c r="C2" t="inlineStr"><is><t>Amount</t></is></c></row>` +
        `<row r="3"><c r="A3" t="inlineStr"><is><t>2026-11-05</t></is></c><c r="B3" t="inlineStr"><is><t>INV-EUR-1</t></is></c><c r="C3"><v>150.00</v></c></row>` +
        `<row r="4"><c r="B4" t="inlineStr"><is><t>Closing Balance</t></is></c><c r="C4"><v>150.00</v></c></row>`
      )
    );
    expect(multiColBadOpen.body.result?.sourceVerification?.status).toBe("INCOMPLETE");
    expect(multiColBadOpen.body.result?.summary?.readyForSignOff).toBe(false);

    // Positive control: Opening Balance,0.00,Closing Balance,150.00 on the same row -> VERIFIED & readyForSignOff=true!
    const multiColValid = await runXlsxFlow(
      "ws_multi_valid",
      makeSheetXlsx(
        `<row r="1"><c r="A1" t="inlineStr"><is><t>Opening Balance</t></is></c><c r="B1"><v>0.00</v></c><c r="C1" t="inlineStr"><is><t>Closing Balance</t></is></c><c r="D1"><v>150.00</v></c></row>` +
        `<row r="2"><c r="A2" t="inlineStr"><is><t>Date</t></is></c><c r="B2" t="inlineStr"><is><t>Reference</t></is></c><c r="C2" t="inlineStr"><is><t>Amount</t></is></c></row>` +
        `<row r="3"><c r="A3" t="inlineStr"><is><t>2026-11-05</t></is></c><c r="B3" t="inlineStr"><is><t>INV-EUR-1</t></is></c><c r="C3"><v>150.00</v></c></row>`
      )
    );
    expect(multiColValid.body.result?.sourceVerification?.status).toBe("VERIFIED");
    expect(multiColValid.body.result?.summary?.readyForSignOff).toBe(true);

    // B1 (R21): Separate CR/DR polarity cells & label-attached CR/DR preserved; contradictory DR+CR -> INCOMPLETE
    // Repro A: Closing Balance,150.00,CR -> -15000 vs +15000 invoice -> rejected (400) / sign-off false!
    const sepCr = await runXlsxFlow(
      "ws_sep_cr",
      makeSheetXlsx(
        `<row r="1"><c r="A1" t="inlineStr"><is><t>Closing Balance</t></is></c><c r="B1"><v>150.00</v></c><c r="C1" t="inlineStr"><is><t>CR</t></is></c></row>` +
        `<row r="2"><c r="A2" t="inlineStr"><is><t>Date</t></is></c><c r="B2" t="inlineStr"><is><t>Reference</t></is></c><c r="C2" t="inlineStr"><is><t>Amount</t></is></c></row>` +
        `<row r="3"><c r="A3" t="inlineStr"><is><t>2026-11-05</t></is></c><c r="B3" t="inlineStr"><is><t>INV-EUR-1</t></is></c><c r="C3"><v>150.00</v></c></row>`
      )
    );
    expect(sepCr.status === 400 || sepCr.body.result?.summary?.readyForSignOff === false).toBe(true);

    // Repro B: Closing Balance CR,150.00 -> -15000 vs +15000 invoice -> rejected (400) / sign-off false!
    const labelCr = await runXlsxFlow(
      "ws_label_cr",
      makeSheetXlsx(
        `<row r="1"><c r="A1" t="inlineStr"><is><t>Closing Balance CR</t></is></c><c r="B1"><v>150.00</v></c></row>` +
        `<row r="2"><c r="A2" t="inlineStr"><is><t>Date</t></is></c><c r="B2" t="inlineStr"><is><t>Reference</t></is></c><c r="C2" t="inlineStr"><is><t>Amount</t></is></c></row>` +
        `<row r="3"><c r="A3" t="inlineStr"><is><t>2026-11-05</t></is></c><c r="B3" t="inlineStr"><is><t>INV-EUR-1</t></is></c><c r="C3"><v>150.00</v></c></row>`
      )
    );
    expect(labelCr.status === 400 || labelCr.body.result?.summary?.readyForSignOff === false).toBe(true);

    // Positive control: Closing Balance,150.00,DR -> +15000 matches +15000 invoice -> VERIFIED!
    const sepDr = await runXlsxFlow(
      "ws_sep_dr",
      makeSheetXlsx(
        `<row r="1"><c r="A1" t="inlineStr"><is><t>Closing Balance</t></is></c><c r="B1"><v>150.00</v></c><c r="C1" t="inlineStr"><is><t>DR</t></is></c></row>` +
        `<row r="2"><c r="A2" t="inlineStr"><is><t>Date</t></is></c><c r="B2" t="inlineStr"><is><t>Reference</t></is></c><c r="C2" t="inlineStr"><is><t>Amount</t></is></c></row>` +
        `<row r="3"><c r="A3" t="inlineStr"><is><t>2026-11-05</t></is></c><c r="B3" t="inlineStr"><is><t>INV-EUR-1</t></is></c><c r="C3"><v>150.00</v></c></row>`
      )
    );
    expect(sepDr.body.result?.sourceVerification?.status).toBe("VERIFIED");
    expect(sepDr.body.result?.summary?.readyForSignOff).toBe(true);

    // Negative control: Contradictory Closing Balance DR,150.00,CR -> INCOMPLETE & sign-off false!
    const contraPol = await runXlsxFlow(
      "ws_contra_pol",
      makeSheetXlsx(
        `<row r="1"><c r="A1" t="inlineStr"><is><t>Closing Balance DR</t></is></c><c r="B1"><v>150.00</v></c><c r="C1" t="inlineStr"><is><t>CR</t></is></c></row>` +
        `<row r="2"><c r="A2" t="inlineStr"><is><t>Date</t></is></c><c r="B2" t="inlineStr"><is><t>Reference</t></is></c><c r="C2" t="inlineStr"><is><t>Amount</t></is></c></row>` +
        `<row r="3"><c r="A3" t="inlineStr"><is><t>2026-11-05</t></is></c><c r="B3" t="inlineStr"><is><t>INV-EUR-1</t></is></c><c r="C3"><v>150.00</v></c></row>`
      )
    );
    expect(contraPol.body.result?.sourceVerification?.status).toBe("INCOMPLETE");
    expect(contraPol.body.result?.summary?.readyForSignOff).toBe(false);

    // B1/B2/M1 (R22): Unified pre-header & table-summary balance resolver parity matrix
    const r22Cases: Array<{
      id: string;
      balanceRowXml: string;
      txnAmount: string;
      expected: "VERIFIED" | "INCOMPLETE" | "REJECT_OR_NO_SIGNOFF";
    }> = [
      {
        id: "inline_cr",
        balanceRowXml: `<c r="A_R" t="inlineStr"><is><t>Closing Balance: 150.00</t></is></c><c r="B_R" t="inlineStr"><is><t>CR</t></is></c>`,
        txnAmount: "150.00",
        expected: "REJECT_OR_NO_SIGNOFF",
      },
      {
        id: "inline_dr_cr_contra",
        balanceRowXml: `<c r="A_R" t="inlineStr"><is><t>Closing Balance: 150.00 DR</t></is></c><c r="B_R" t="inlineStr"><is><t>CR</t></is></c>`,
        txnAmount: "150.00",
        expected: "INCOMPLETE",
      },
      {
        id: "adj_dr_cr_contra",
        balanceRowXml: `<c r="A_R" t="inlineStr"><is><t>Closing Balance</t></is></c><c r="B_R"><v>150.00</v></c><c r="C_R" t="inlineStr"><is><t>DR</t></is></c><c r="D_R" t="inlineStr"><is><t>CR</t></is></c>`,
        txnAmount: "150.00",
        expected: "INCOMPLETE",
      },
      {
        id: "unrelated_cr_not_inherited",
        balanceRowXml: `<c r="A_R" t="inlineStr"><is><t>Closing Balance</t></is></c><c r="B_R"><v>150.00</v></c><c r="C_R" t="inlineStr"><is><t>Other Credit</t></is></c><c r="D_R"><v>20.00</v></c><c r="E_R" t="inlineStr"><is><t>CR</t></is></c>`,
        txnAmount: "-150.00",
        expected: "REJECT_OR_NO_SIGNOFF",
      },
      {
        id: "inline_dr_valid",
        balanceRowXml: `<c r="A_R" t="inlineStr"><is><t>Closing Balance: 150.00</t></is></c><c r="B_R" t="inlineStr"><is><t>DR</t></is></c>`,
        txnAmount: "150.00",
        expected: "VERIFIED",
      },
      // B1/M1 (R23): Balance Due, Total Amount Due, and Statement Balance use the exact same shared resolver in BOTH positions
      {
        id: "balance_due_cr",
        balanceRowXml: `<c r="A_R" t="inlineStr"><is><t>Balance Due</t></is></c><c r="B_R"><v>150.00</v></c><c r="C_R" t="inlineStr"><is><t>CR</t></is></c>`,
        txnAmount: "150.00",
        expected: "REJECT_OR_NO_SIGNOFF",
      },
      {
        id: "total_amount_due_cr",
        balanceRowXml: `<c r="A_R" t="inlineStr"><is><t>Total Amount Due CR</t></is></c><c r="B_R"><v>150.00</v></c>`,
        txnAmount: "150.00",
        expected: "REJECT_OR_NO_SIGNOFF",
      },
      {
        id: "balance_due_dr_cr_contra",
        balanceRowXml: `<c r="A_R" t="inlineStr"><is><t>Balance Due DR</t></is></c><c r="B_R"><v>150.00</v></c><c r="C_R" t="inlineStr"><is><t>CR</t></is></c>`,
        txnAmount: "150.00",
        expected: "INCOMPLETE",
      },
      {
        id: "statement_balance_valid",
        balanceRowXml: `<c r="A_R" t="inlineStr"><is><t>Statement Balance</t></is></c><c r="B_R"><v>150.00</v></c>`,
        txnAmount: "150.00",
        expected: "VERIFIED",
      },
      // B1 (R24): Foreign-currency control totals (prefix USD 150, suffix 150 USD, separate USD cell) MUST NOT verify EUR statement!
      {
        id: "foreign_ccy_prefix",
        balanceRowXml: `<c r="A_R" t="inlineStr"><is><t>Closing Balance</t></is></c><c r="B_R" t="inlineStr"><is><t>USD 150.00</t></is></c>`,
        txnAmount: "150.00",
        expected: "INCOMPLETE",
      },
      {
        id: "foreign_ccy_suffix",
        balanceRowXml: `<c r="A_R" t="inlineStr"><is><t>Closing Balance</t></is></c><c r="B_R" t="inlineStr"><is><t>150.00 USD</t></is></c>`,
        txnAmount: "150.00",
        expected: "INCOMPLETE",
      },
      {
        id: "foreign_ccy_cell",
        balanceRowXml: `<c r="A_R" t="inlineStr"><is><t>Closing Balance</t></is></c><c r="B_R"><v>150.00</v></c><c r="C_R" t="inlineStr"><is><t>USD</t></is></c>`,
        txnAmount: "150.00",
        expected: "INCOMPLETE",
      },
      {
        id: "matching_ccy_prefix",
        balanceRowXml: `<c r="A_R" t="inlineStr"><is><t>Closing Balance</t></is></c><c r="B_R" t="inlineStr"><is><t>EUR 150.00</t></is></c>`,
        txnAmount: "150.00",
        expected: "VERIFIED",
      },
      // B2 (R24): Contradictory DR/CR indicators inside a single label cell MUST fail closed as INCOMPLETE!
      {
        id: "single_label_dr_cr",
        balanceRowXml: `<c r="A_R" t="inlineStr"><is><t>Closing Balance DR CR</t></is></c><c r="B_R"><v>150.00</v></c>`,
        txnAmount: "150.00",
        expected: "INCOMPLETE",
      },
      {
        id: "single_label_cr_dr",
        balanceRowXml: `<c r="A_R" t="inlineStr"><is><t>Closing Balance CR DR</t></is></c><c r="B_R"><v>150.00</v></c>`,
        txnAmount: "150.00",
        expected: "INCOMPLETE",
      },
      // B1 (R25): Adjacent ISO codes without whitespace (USD150.00, 150.00USD), non-whitelist ISO codes (SEK, CNY), and standalone symbol (£)
      {
        id: "foreign_ccy_no_space_prefix",
        balanceRowXml: `<c r="A_R" t="inlineStr"><is><t>Closing Balance</t></is></c><c r="B_R" t="inlineStr"><is><t>USD150.00</t></is></c>`,
        txnAmount: "150.00",
        expected: "INCOMPLETE",
      },
      {
        id: "foreign_ccy_no_space_suffix",
        balanceRowXml: `<c r="A_R" t="inlineStr"><is><t>Closing Balance</t></is></c><c r="B_R" t="inlineStr"><is><t>150.00USD</t></is></c>`,
        txnAmount: "150.00",
        expected: "INCOMPLETE",
      },
      {
        id: "foreign_ccy_sek",
        balanceRowXml: `<c r="A_R" t="inlineStr"><is><t>Closing Balance</t></is></c><c r="B_R"><v>150.00</v></c><c r="C_R" t="inlineStr"><is><t>SEK</t></is></c>`,
        txnAmount: "150.00",
        expected: "INCOMPLETE",
      },
      {
        id: "foreign_ccy_cny",
        balanceRowXml: `<c r="A_R" t="inlineStr"><is><t>Closing Balance</t></is></c><c r="B_R"><v>150.00</v></c><c r="C_R" t="inlineStr"><is><t>CNY</t></is></c>`,
        txnAmount: "150.00",
        expected: "INCOMPLETE",
      },
      {
        id: "foreign_ccy_pound_cell",
        balanceRowXml: `<c r="A_R" t="inlineStr"><is><t>Closing Balance</t></is></c><c r="B_R"><v>150.00</v></c><c r="C_R" t="inlineStr"><is><t>£</t></is></c>`,
        txnAmount: "150.00",
        expected: "INCOMPLETE",
      },
    ];
    for (const pos of ["pre", "footer"] as const) {
      for (const tc of r22Cases) {
        const headerRow = `<row r="${pos === "pre" ? 2 : 1}"><c r="A${pos === "pre" ? 2 : 1}" t="inlineStr"><is><t>Date</t></is></c><c r="B${pos === "pre" ? 2 : 1}" t="inlineStr"><is><t>Reference</t></is></c><c r="C${pos === "pre" ? 2 : 1}" t="inlineStr"><is><t>Amount</t></is></c></row>`;
        const txnRowNum = pos === "pre" ? 3 : 2;
        const txnRow = `<row r="${txnRowNum}"><c r="A${txnRowNum}" t="inlineStr"><is><t>2026-11-05</t></is></c><c r="B${txnRowNum}" t="inlineStr"><is><t>INV-EUR-1</t></is></c><c r="C${txnRowNum}"><v>${tc.txnAmount}</v></c></row>`;
        const balRowNum = pos === "pre" ? 1 : 3;
        const balRow = `<row r="${balRowNum}">${tc.balanceRowXml.replaceAll("_R", String(balRowNum))}</row>`;
        const rowsXml = pos === "pre" ? balRow + headerRow + txnRow : headerRow + txnRow + balRow;
        const imp = await worker.fetch(
          new Request("https://clearrecon.pistacks.com/api/v1/import-file?currency=EUR", {
            method: "POST",
            headers: { "X-Workspace-Id": `ws_r22_${pos}_${tc.id}` },
            body: makeSheetXlsx(rowsXml),
          }),
          env,
          ctx
        );
        const impJson = (await imp.json()) as { importId?: string; csvText: string };
        const rec = await worker.fetch(
          new Request("https://clearrecon.pistacks.com/api/v1/reconcile", {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Workspace-Id": `ws_r22_${pos}_${tc.id}` },
            body: JSON.stringify({
              vendorName: "EuroVendor",
              currency: "EUR",
              importId: impJson.importId,
              statementCsv: impJson.csvText,
              ledgerCsv: `Date,Vendor,Reference,Amount,Currency\n2026-11-05,EuroVendor,INV-EUR-1,${tc.txnAmount},EUR`,
            }),
          }),
          env,
          ctx
        );
        const recJson = (await rec.json()) as {
          result?: { sourceVerification?: { status: string }; summary?: { readyForSignOff?: boolean } };
        };
        if (tc.expected === "VERIFIED") {
          expect(rec.status).toBe(200);
          expect(recJson.result?.sourceVerification?.status).toBe("VERIFIED");
          expect(recJson.result?.summary?.readyForSignOff).toBe(true);
        } else if (tc.expected === "INCOMPLETE") {
          expect(recJson.result?.sourceVerification?.status).toBe("INCOMPLETE");
          expect(recJson.result?.summary?.readyForSignOff).toBe(false);
        } else {
          expect(rec.status === 400 || recJson.result?.summary?.readyForSignOff === false).toBe(true);
        }
      }
    }

    // M1 (R25): Explicitly exercise the mapped Currency column separated from Amount by a Memo column!
    for (const mappedCcy of ["USD", "SEK", "CNY", "£"]) {
      const sepColXlsx = makeSheetXlsx(
        `<row r="1"><c r="A1" t="inlineStr"><is><t>Date</t></is></c><c r="B1" t="inlineStr"><is><t>Reference</t></is></c><c r="C1" t="inlineStr"><is><t>Amount</t></is></c><c r="D1" t="inlineStr"><is><t>Memo</t></is></c><c r="E1" t="inlineStr"><is><t>Currency</t></is></c></row>` +
        `<row r="2"><c r="A2" t="inlineStr"><is><t>2026-11-05</t></is></c><c r="B2" t="inlineStr"><is><t>INV-EUR-1</t></is></c><c r="C2"><v>150.00</v></c><c r="D2" t="inlineStr"><is><t>Invoice</t></is></c><c r="E2" t="inlineStr"><is><t>EUR</t></is></c></row>` +
        `<row r="3"><c r="B3" t="inlineStr"><is><t>Closing Balance</t></is></c><c r="C3"><v>150.00</v></c><c r="D3" t="inlineStr"><is><t>Summary</t></is></c><c r="E3" t="inlineStr"><is><t>${mappedCcy}</t></is></c></row>`
      );
      const sepRes = await runXlsxFlow(`ws_mapped_ccy_${mappedCcy.replace(/\W/g, "sym")}`, sepColXlsx);
      expect(sepRes.body.result?.sourceVerification?.status).toBe("INCOMPLETE");
      expect(sepRes.body.result?.summary?.readyForSignOff).toBe(false);
    }

    // B1 (R26): Parenthesized non-whitelist currencies in balance labels (SEK, CNY) AND aligned pre-header Currency column!
    for (const pos of ["pre", "footer"] as const) {
      for (const lbl of ["Closing Balance (SEK)", "Closing Balance (CNY)"]) {
        const hdr = `<row r="${pos === "pre" ? 2 : 1}"><c r="A${pos === "pre" ? 2 : 1}" t="inlineStr"><is><t>Date</t></is></c><c r="B${pos === "pre" ? 2 : 1}" t="inlineStr"><is><t>Reference</t></is></c><c r="C${pos === "pre" ? 2 : 1}" t="inlineStr"><is><t>Amount</t></is></c></row>`;
        const tR = pos === "pre" ? 3 : 2;
        const txn = `<row r="${tR}"><c r="A${tR}" t="inlineStr"><is><t>2026-11-05</t></is></c><c r="B${tR}" t="inlineStr"><is><t>INV-EUR-1</t></is></c><c r="C${tR}"><v>150.00</v></c></row>`;
        const bR = pos === "pre" ? 1 : 3;
        const bal = `<row r="${bR}"><c r="B${bR}" t="inlineStr"><is><t>${lbl}</t></is></c><c r="C${bR}"><v>150.00</v></c></row>`;
        const r = await runXlsxFlow(`ws_r26_${pos}_${lbl.replace(/\W/g, "_")}`, makeSheetXlsx(pos === "pre" ? bal + hdr + txn : hdr + txn + bal));
        expect(r.body.result?.sourceVerification?.status).toBe("INCOMPLETE");
        expect(r.body.result?.summary?.readyForSignOff).toBe(false);
      }
    }
    // Pre-header aligned separated Currency column (Summary, USD)
    const preAlignedUsd = await runXlsxFlow(
      "ws_r26_pre_aligned_usd",
      makeSheetXlsx(
        `<row r="1"><c r="B1" t="inlineStr"><is><t>Closing Balance</t></is></c><c r="C1"><v>150.00</v></c><c r="D1" t="inlineStr"><is><t>Summary</t></is></c><c r="E1" t="inlineStr"><is><t>USD</t></is></c></row>` +
        `<row r="2"><c r="A2" t="inlineStr"><is><t>Date</t></is></c><c r="B2" t="inlineStr"><is><t>Reference</t></is></c><c r="C2" t="inlineStr"><is><t>Amount</t></is></c><c r="D2" t="inlineStr"><is><t>Memo</t></is></c><c r="E2" t="inlineStr"><is><t>Currency</t></is></c></row>` +
        `<row r="3"><c r="A3" t="inlineStr"><is><t>2026-11-05</t></is></c><c r="B3" t="inlineStr"><is><t>INV-EUR-1</t></is></c><c r="C3"><v>150.00</v></c><c r="D3" t="inlineStr"><is><t>Invoice</t></is></c><c r="E3" t="inlineStr"><is><t>EUR</t></is></c></row>`
      )
    );
    expect(preAlignedUsd.body.result?.sourceVerification?.status).toBe("INCOMPLETE");
    expect(preAlignedUsd.body.result?.summary?.readyForSignOff).toBe(false);

    // B2 (R26): Transaction amount USD150.00 contradicting EUR row Currency column MUST be rejected (400), never VERIFIED!
    const txnCcyConflict = await runXlsxFlow(
      "ws_r26_txn_ccy_conflict",
      makeSheetXlsx(
        `<row r="1"><c r="A1" t="inlineStr"><is><t>Date</t></is></c><c r="B1" t="inlineStr"><is><t>Reference</t></is></c><c r="C1" t="inlineStr"><is><t>Amount</t></is></c><c r="D1" t="inlineStr"><is><t>Memo</t></is></c><c r="E1" t="inlineStr"><is><t>Currency</t></is></c></row>` +
        `<row r="2"><c r="A2" t="inlineStr"><is><t>2026-11-05</t></is></c><c r="B2" t="inlineStr"><is><t>INV-EUR-1</t></is></c><c r="C2" t="inlineStr"><is><t>USD150.00</t></is></c><c r="D2" t="inlineStr"><is><t>Invoice</t></is></c><c r="E2" t="inlineStr"><is><t>EUR</t></is></c></row>` +
        `<row r="3"><c r="B3" t="inlineStr"><is><t>Closing Balance</t></is></c><c r="C3" t="inlineStr"><is><t>EUR 150.00</t></is></c></row>`
      )
    );
    expect(txnCcyConflict.status).toBe(400);
    // And on ledger side too:
    expect(() =>
      parseLedgerCsv("Date,Vendor,Reference,Amount,Currency\n2026-11-05,EuroVendor,INV-EUR-1,USD150.00,EUR", undefined, "EUR")
    ).toThrow(/conflicts with Currency column/i);

    // B1 (R27): Unparenthesized ISO codes (Closing Balance SEK, CNY) & dollar-prefix symbols (Closing Balance (A$)) fail closed!
    for (const lbl of ["Closing Balance SEK", "Closing Balance CNY", "Closing Balance (A$)"]) {
      const r = await runXlsxFlow(
        `ws_r27_${lbl.replace(/\W/g, "_")}`,
        makeSheetXlsx(
          `<row r="1"><c r="A1" t="inlineStr"><is><t>Date</t></is></c><c r="B1" t="inlineStr"><is><t>Reference</t></is></c><c r="C1" t="inlineStr"><is><t>Amount</t></is></c></row>` +
          `<row r="2"><c r="A2" t="inlineStr"><is><t>2026-11-05</t></is></c><c r="B2" t="inlineStr"><is><t>INV-EUR-1</t></is></c><c r="C2"><v>150.00</v></c></row>` +
          `<row r="3"><c r="B3" t="inlineStr"><is><t>${lbl}</t></is></c><c r="C3"><v>150.00</v></c></row>`
        )
      );
      expect(r.body.result?.sourceVerification?.status).toBe("INCOMPLETE");
      expect(r.body.result?.summary?.readyForSignOff).toBe(false);
    }

    // B2 (R27): Foreign-currency AP ledger opening balances (USD25.00 or mapped USD column) MUST be rejected!
    expect(() =>
      parseLedgerCsv(
        "Date,Vendor,Reference,Amount,Currency\n,EuroVendor,Opening Balance,USD25.00,USD\n2026-11-05,EuroVendor,INV-EUR-1,150.00,EUR",
        undefined,
        "EUR"
      )
    ).toThrow(/Invalid ledger opening balance/i);
    expect(() =>
      parseLedgerCsv(
        "Date,Vendor,Reference,Amount,Currency\n,EuroVendor,Opening Balance,25.00,USD\n2026-11-05,EuroVendor,INV-EUR-1,150.00,EUR",
        undefined,
        "EUR"
      )
    ).toThrow(/Invalid ledger opening balance/i);
    // Matching EUR ledger opening balance succeeds cleanly:
    const validEurLed = parseLedgerCsv(
      "Date,Vendor,Reference,Amount,Currency\n,EuroVendor,Opening Balance,25.00,EUR\n2026-11-05,EuroVendor,INV-EUR-1,150.00,EUR",
      undefined,
      "EUR"
    );
    expect(validEurLed.openingBalanceCents).toBe(2500);

    // B1 (R28): Square-bracketed [USD] and lowercase (usd) balance labels fail closed as INCOMPLETE!
    for (const lbl of ["Closing Balance [USD]", "Closing Balance (usd)"]) {
      const r = await runXlsxFlow(
        `ws_r28_${lbl.replace(/\W/g, "_")}`,
        makeSheetXlsx(
          `<row r="1"><c r="A1" t="inlineStr"><is><t>Date</t></is></c><c r="B1" t="inlineStr"><is><t>Reference</t></is></c><c r="C1" t="inlineStr"><is><t>Amount</t></is></c></row>` +
          `<row r="2"><c r="A2" t="inlineStr"><is><t>2026-11-05</t></is></c><c r="B2" t="inlineStr"><is><t>INV-EUR-1</t></is></c><c r="C2"><v>150.00</v></c></row>` +
          `<row r="3"><c r="B3" t="inlineStr"><is><t>${lbl}</t></is></c><c r="C3"><v>150.00</v></c></row>`
        )
      );
      expect(r.body.result?.sourceVerification?.status).toBe("INCOMPLETE");
      expect(r.body.result?.summary?.readyForSignOff).toBe(false);
    }

    // B2 (R28): Another vendor's opening balance in AP ledger MUST NOT contribute to selected vendor's opening balance!
    const otherVendorLed = parseLedgerCsv(
      "Date,Vendor,Reference,Amount,Currency\n,OtherVendor,Opening Balance,25.00,EUR\n2026-11-05,EuroVendor,INV-EUR-1,150.00,EUR",
      undefined,
      "EUR",
      "EuroVendor"
    );
    expect(otherVendorLed.openingBalanceCents).toBe(0);

    // B3 (R28): AP ledger Opening Balance in Debit column reduces payable (-2500), Credit column increases payable (+2500)!
    const debitOpenLed = parseLedgerCsv(
      "Date,Vendor,Reference,Debit,Credit,Currency\n,EuroVendor,Opening Balance,25.00,,EUR\n2026-11-05,EuroVendor,INV-EUR-1,,150.00,EUR",
      undefined,
      "EUR",
      "EuroVendor"
    );
    expect(debitOpenLed.openingBalanceCents).toBe(-2500);
    const creditOpenLed = parseLedgerCsv(
      "Date,Vendor,Reference,Debit,Credit,Currency\n,EuroVendor,Opening Balance,,25.00,EUR\n2026-11-05,EuroVendor,INV-EUR-1,,150.00,EUR",
      undefined,
      "EUR",
      "EuroVendor"
    );
    expect(creditOpenLed.openingBalanceCents).toBe(2500);

    // B1 (R29): Omitted or generic "Supplier" vendor MUST NOT attach OtherVendor's opening balance to EuroVendor!
    const omittedVendorLed = parseLedgerCsv(
      "Date,Vendor,Reference,Amount,Currency\n,OtherVendor,Opening Balance,25.00,EUR\n2026-11-05,EuroVendor,INV-EUR-1,150.00,EUR",
      undefined,
      "EUR"
    );
    expect(omittedVendorLed.openingBalanceCents).toBe(0);
    const genericVendorLed = parseLedgerCsv(
      "Date,Vendor,Reference,Amount,Currency\n,OtherVendor,Opening Balance,25.00,EUR\n2026-11-05,EuroVendor,INV-EUR-1,150.00,EUR",
      undefined,
      "EUR",
      "Supplier"
    );
    expect(genericVendorLed.openingBalanceCents).toBe(0);

    // B1 (R30): Multi-opening ledger (OtherVendor 40 + EuroVendor 25 + EuroVendor invoice 150) retains EuroVendor's 2500
    // across omitted, generic "Supplier", and explicit "EuroVendor" selection, and rejects conflicting EuroVendor openings!
    const bothOpeningsCsv =
      "Date,Vendor,Reference,Amount,Currency\n,OtherVendor,Opening Balance,40.00,EUR\n,EuroVendor,Opening Balance,25.00,EUR\n2026-11-05,EuroVendor,INV-EUR-1,150.00,EUR";
    expect(parseLedgerCsv(bothOpeningsCsv, undefined, "EUR").openingBalanceCents).toBe(2500);
    expect(parseLedgerCsv(bothOpeningsCsv, undefined, "EUR", "Supplier").openingBalanceCents).toBe(2500);
    expect(parseLedgerCsv(bothOpeningsCsv, undefined, "EUR", "EuroVendor").openingBalanceCents).toBe(2500);

    const conflictingTargetOpeningsCsv =
      "Date,Vendor,Reference,Amount,Currency\n,OtherVendor,Opening Balance,40.00,EUR\n,EuroVendor,Opening Balance,25.00,EUR\n,EuroVendor,Opening Balance,30.00,EUR\n2026-11-05,EuroVendor,INV-EUR-1,150.00,EUR";
    expect(() => parseLedgerCsv(conflictingTargetOpeningsCsv, undefined, "EUR")).toThrow(/Conflicting opening balances/i);

    // B2 (R29): Zero-filled Debit/Credit columns pick the nonzero column properly!
    const zeroDrNonzeroCr = parseLedgerCsv(
      "Date,Vendor,Reference,Debit,Credit,Currency\n,EuroVendor,Opening Balance,0.00,25.00,EUR\n2026-11-05,EuroVendor,INV-EUR-1,0.00,150.00,EUR",
      undefined,
      "EUR",
      "EuroVendor"
    );
    expect(zeroDrNonzeroCr.openingBalanceCents).toBe(2500);
    const nonzeroDrZeroCr = parseLedgerCsv(
      "Date,Vendor,Reference,Debit,Credit,Currency\n,EuroVendor,Opening Balance,25.00,0.00,EUR\n2026-11-05,EuroVendor,INV-EUR-1,0.00,150.00,EUR",
      undefined,
      "EUR",
      "EuroVendor"
    );
    expect(nonzeroDrZeroCr.openingBalanceCents).toBe(-2500);

    // B3 (R29): Lowercase unbracketed foreign currency labels (Closing Balance sek / cny) fail closed as INCOMPLETE!
    for (const lbl of ["Closing Balance sek", "Closing Balance cny"]) {
      const r = await runXlsxFlow(
        `ws_r29_${lbl.replace(/\W/g, "_")}`,
        makeSheetXlsx(
          `<row r="1"><c r="A1" t="inlineStr"><is><t>Date</t></is></c><c r="B1" t="inlineStr"><is><t>Reference</t></is></c><c r="C1" t="inlineStr"><is><t>Amount</t></is></c></row>` +
          `<row r="2"><c r="A2" t="inlineStr"><is><t>2026-11-05</t></is></c><c r="B2" t="inlineStr"><is><t>INV-EUR-1</t></is></c><c r="C2"><v>150.00</v></c></row>` +
          `<row r="3"><c r="B3" t="inlineStr"><is><t>${lbl}</t></is></c><c r="C3"><v>150.00</v></c></row>`
        )
      );
      expect(r.body.result?.sourceVerification?.status).toBe("INCOMPLETE");
      expect(r.body.result?.summary?.readyForSignOff).toBe(false);
    }

    // H2: Legacy copilot preserves provider-reported tokensUsed even on whitespace/empty response
    const dummyRes = reconcileStatementVsLedger({
      vendorName: "Alpha",
      currency: "USD",
      statementLines: parseStatementCsv("Date,Ref,Type,Amount\n2026-11-01,INV-1,INVOICE,100.00").lines,
      ledgerLines: parseLedgerCsv("Date,Vendor,Ref,Type,Amount\n2026-11-01,Alpha,INV-1,INVOICE,100.00").lines,
    });
    const legacyEmpty = await generateCopilotResponse({
      message: "Summarize balance",
      result: dummyRes,
      allowAi: true,
      ai: {
        async run() {
          return { response: "   ", usage: { total_tokens: 987 } };
        },
      },
    });
    expect(legacyEmpty.tokensUsed).toBe(987);
    expect(legacyEmpty.usedWorkersAi).toBe(false);

    // H2: Malformed JSON from Workers AI still preserves provider-reported tokensUsed (never 0!)
    const malformedRes = await extractUnstructuredStatement({
      rawText: "Vendor Statement\nInvoice INV-99 for $200.00 dated Nov 5 2026\nClosing Balance: 200.00",
      defaultCurrency: "USD",
      allowAi: true,
      ai: {
        async run() {
          return { response: "{ invalid json !!!", usage: { total_tokens: 3100 } };
        },
      },
    });
    expect(malformedRes.tokensUsed).toBe(3100);

    // H2: Invalid monetary amount throwing inside parser still preserves provider-reported tokensUsed
    const badAmountRes = await extractUnstructuredStatement({
      rawText: "Vendor Statement\nInvoice INV-99 for $200.00 dated Nov 5 2026\nClosing Balance: 200.00",
      defaultCurrency: "USD",
      allowAi: true,
      ai: {
        async run() {
          return {
            response: JSON.stringify({
              vendorName: "Test",
              currency: "USD",
              openingBalance: "0.00",
              closingBalance: "200.00",
              lines: [{ date: "2026-11-05", reference: "INV-99", type: "INVOICE", amount: "0.00" }],
            }),
            usage: { total_tokens: 2450 },
          };
        },
      },
    });
    expect(badAmountRes.tokensUsed).toBe(2450);

    // H1: Shared conservative reservation prevents near-cap AI execution from exceeding monthly cap
    const store = new WorkspaceStore(createNodeSqliteStorage(), 2000);
    store.initSchema();
    const reserveNeeded = estimateExtractionReservationTokens("Vendor Statement\nINV-1 100.00");
    expect(reserveNeeded).toBeGreaterThan(2000);
    const nearCap = store.reserveAiTokens("ws_near_cap", reserveNeeded);
    expect(nearCap.ok).toBe(false);
  });

  it("preserves EUR XLSX import provenance without false EDITED_AFTER_EXTRACTION", async () => {
    const { env, ctx } = createRealDoEnv();
    const sheetXml = `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Date</t></is></c><c r="B1" t="inlineStr"><is><t>Reference</t></is></c><c r="C1" t="inlineStr"><is><t>Amount</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>2026-11-05</t></is></c><c r="B2" t="inlineStr"><is><t>INV-EUR-1</t></is></c><c r="C2"><v>150.00</v></c></row></sheetData></worksheet>`;
    const xlsxBytes = zipSync({
      "xl/workbook.xml": strToU8(`<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>`),
      "xl/_rels/workbook.xml.rels": strToU8(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`),
      "xl/worksheets/sheet1.xml": strToU8(sheetXml),
    });
    const impRes = await worker.fetch(
      new Request("https://clearrecon.pistacks.com/api/v1/import-file?currency=EUR", {
        method: "POST",
        headers: { "X-Workspace-Id": "ws_eur_xlsx" },
        body: xlsxBytes,
      }),
      env,
      ctx
    );
    const impJson = (await impRes.json()) as { ok: boolean; importId?: string; csvText: string };
    expect(impJson.ok).toBe(true);
    expect(impJson.importId).toBeTruthy();

    const recRes = await worker.fetch(
      new Request("https://clearrecon.pistacks.com/api/v1/reconcile", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Workspace-Id": "ws_eur_xlsx" },
        body: JSON.stringify({
          vendorName: "EuroVendor",
          currency: "EUR",
          importId: impJson.importId,
          statementCsv: impJson.csvText,
          ledgerCsv: "Date,Reference,Amount,Currency\n2026-11-05,INV-EUR-1,150.00,EUR",
        }),
      }),
      env,
      ctx
    );
    const recJson = (await recRes.json()) as { result: { sourceVerification: { status: string } } };
    expect(recJson.result.sourceVerification.status).not.toBe("EDITED_AFTER_EXTRACTION");
  });

  it("preserves MCP multi-vendor ambiguity regardless of row order", async () => {
    const { env, ctx } = createRealDoEnv();
    const callMcp = async (ledgerCsv: string) => {
      const r = await worker.fetch(
        new Request("https://clearrecon.pistacks.com/mcp", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Workspace-Id": "ws_mcp_mv" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "reconcile_vendor_statement",
              arguments: {
                currency: "USD",
                statementCsv: "Date,Ref,Type,Amount,Currency\n2026-11-01,INV-1,INVOICE,100.00,USD",
                ledgerCsv,
              },
            },
          }),
        }),
        env,
        ctx
      );
      return ((await r.json()) as { result: { structuredContent: { matches: unknown[]; excludedVendorLines: unknown[] } } }).result.structuredContent;
    };
    const r1 = await callMcp("Date,Vendor,Ref,Type,Amount,Currency\n2026-11-01,Alpha,INV-1,INVOICE,100.00,USD\n2026-11-02,Beta,INV-2,INVOICE,100.00,USD");
    const r2 = await callMcp("Date,Vendor,Ref,Type,Amount,Currency\n2026-11-02,Beta,INV-2,INVOICE,100.00,USD\n2026-11-01,Alpha,INV-1,INVOICE,100.00,USD");
    expect(r1.matches).toHaveLength(0);
    expect(r2.matches).toHaveLength(0);
    expect(r1.excludedVendorLines).toHaveLength(2);
    expect(r2.excludedVendorLines).toHaveLength(2);
  });
});

describe("Pillar 3 — Formula-Live XLSX Workpaper, Posting vs Review CSV & Safe EML", () => {
  it("generates a valid 4-tab OOXML .xlsx with live Excel formulas, cached values, and empty-sheet safety", () => {
    const stmt = parseStatementCsv(DEMO_STATEMENT_CSV);
    const led = parseLedgerCsv(DEMO_XERO_LEDGER_CSV);
    const res = reconcileStatementVsLedger({
      vendorName: "DHL Express Global",
      currency: "USD",
      statementCutoffDate: "2026-11-30",
      statementLines: stmt.lines,
      ledgerLines: led.lines,
    });
    const xlsx = buildReconciliationWorkpaperXlsx(res, { revision: 2 });
    const files = unzipSync(xlsx);
    expect(Object.keys(files)).toContain("xl/workbook.xml");
    expect(Object.keys(files)).toContain("xl/worksheets/sheet1.xml");
    expect(Object.keys(files)).toContain("xl/worksheets/sheet2.xml");
    expect(Object.keys(files)).toContain("xl/worksheets/sheet3.xml");
    expect(Object.keys(files)).toContain("xl/worksheets/sheet4.xml");

    const wbXml = strFromU8(files["xl/workbook.xml"]);
    expect(wbXml).toContain('fullCalcOnLoad="1"');
    expect(wbXml).toContain('name="Tie-Out Summary"');
    expect(wbXml).toContain('name="Exceptions"');
    expect(wbXml).toContain('name="Matched"');
    expect(wbXml).toContain('name="Audit Trail"');

    const summaryXml = strFromU8(files["xl/worksheets/sheet1.xml"]);
    expect(summaryXml).toContain("<f>ROUND(B6-B7,2)</f><v>2582.5</v>");
    expect(summaryXml).toContain("<f>ROUND(B8-B13,2)</f><v>0</v>");
    expect(summaryXml).toContain("SUMIF(&apos;Exceptions&apos;!");

    // Round-trip read through our own xlsxReader
    const parsedBack = parseXlsxBuffer(xlsx, { sheetName: "Tie-Out Summary" });
    expect(parsedBack.rows.some((r) => r[0] === "Supplier" && r[1] === "DHL Express Global")).toBe(true);

    // Empty-exceptions workpaper has no reversed ranges (e.g. H2:H1)
    const cleanRes = reconcileStatementVsLedger({
      vendorName: "Clean Vendor",
      currency: "USD",
      statementLines: parseStatementCsv("Date,Ref,Amount\n2026-11-01,INV-1,100.00").lines,
      ledgerLines: parseLedgerCsv("Date,Ref,Amount\n2026-11-01,INV-1,100.00").lines,
    });
    const cleanXlsx = unzipSync(buildReconciliationWorkpaperXlsx(cleanRes));
    expect(strFromU8(cleanXlsx["xl/worksheets/sheet1.xml"])).not.toMatch(/\$2:\$1/);
  });

  it("strictly separates POSTING vs REVIEW CSVs, neutralizes formula injection, and rejects 404 before credit redemption", async () => {
    const stmt = parseStatementCsv(`Date,Ref,Type,Amount,Currency,Description\n2026-11-01,=CMD(),INVOICE,100.00,USD,Unapproved bill`);
    const res = reconcileStatementVsLedger({
      vendorName: "Vendor",
      currency: "USD",
      statementLines: stmt.lines,
      ledgerLines: [],
    });
    const posting = exportAccountingCsvDetailed(res, "QUICKBOOKS_ONLINE", { mode: "POSTING" });
    expect(posting.rowCount).toBe(0);
    expect(posting.excludedUnapprovedCount).toBe(1);

    const review = exportAccountingCsvDetailed(res, "QUICKBOOKS_ONLINE", { mode: "REVIEW" });
    expect(review.rowCount).toBe(1);
    expect(review.csv).toContain("'=CMD()"); // Neutralized CSV formula injection!

    // 404 session on /api/v1/export-csv does NOT burn a pack credit
    const { env, ctx } = createRealDoEnv();
    const wsStub = env.RECON_WORKSPACE.getByName("ws:ws_credit_safe");
    await wsStub.grantPackCredit({ orderKey: "pack19:ord_1", grantedAt: Date.now() });
    const missing = await worker.fetch(
      new Request("https://clearrecon.pistacks.com/api/v1/export-csv", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Workspace-Id": "ws_credit_safe" },
        body: JSON.stringify({ sessionId: "sess_nonexistent_123", target: "XERO" }),
      }),
      env,
      ctx
    );
    expect(missing.status).toBe(404);
    const statusAfter = await wsStub.getStatus("ws_credit_safe");
    expect(statusAfter.entitlement.packCreditsRemaining).toBe(1);
  });

  it("generates safe RFC-5322 .eml inquiry draft with header-injection stripping and UTF-8 subject", () => {
    const stmt = parseStatementCsv(DEMO_STATEMENT_CSV);
    const led = parseLedgerCsv(DEMO_XERO_LEDGER_CSV);
    const res = reconcileStatementVsLedger({
      vendorName: "Müller\r\nBcc: evil@attacker.test",
      currency: "USD",
      statementCutoffDate: "2026-11-30",
      statementLines: stmt.lines,
      ledgerLines: led.lines,
    });
    const draft = buildSupplierInquiryEmail(res, { shareUrl: "https://clearrecon.pistacks.com/dispute/cr_abc123" });
    expect(draft.emlContent).toContain("X-Unsent: 1\r\n");
    expect(draft.emlContent).toContain("Subject: =?UTF-8?B?");
    expect(draft.emlContent).not.toMatch(/\r\nBcc:/i);
    expect(draft.plainText).toContain("INV-00914");
    expect(draft.plainText).toContain("https://clearrecon.pistacks.com/dispute/cr_abc123");
  });

  it("deduplicates dual-format Workers AI SSE chunks (workers-ai-provider@4.0.1 bug)", async () => {
    const { deduplicateWorkersAiSseLine } = await import("../src/agent/ReconAgent");
    const dualText =
      'data: {"response":"Hello","choices":[{"delta":{"content":"Hello"}}]}';
    const cleanedText = JSON.parse(deduplicateWorkersAiSseLine(dualText).slice(6));
    expect(cleanedText.response).toBeUndefined();
    expect(cleanedText.choices[0].delta.content).toBe("Hello");

    const dualNumeric =
      'data: {"response":485,"choices":[{"delta":{"content":"485"}}]}';
    const cleanedNumeric = JSON.parse(deduplicateWorkersAiSseLine(dualNumeric).slice(6));
    expect(cleanedNumeric.response).toBeUndefined();
    expect(cleanedNumeric.choices[0].delta.content).toBe("485");

    const dualTool =
      'data: {"tool_calls":[{"id":"c1","function":{"name":"propose_approve_variance","arguments":"{}"}}],"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"propose_approve_variance","arguments":"{}"}}]}}]}';
    const cleanedTool = JSON.parse(deduplicateWorkersAiSseLine(dualTool).slice(6));
    expect(cleanedTool.tool_calls).toBeUndefined();
    expect(cleanedTool.choices[0].delta.tool_calls).toHaveLength(1);

    const nativeOnly = 'data: {"response":"OnlyNative"}';
    expect(deduplicateWorkersAiSseLine(nativeOnly)).toBe(nativeOnly);
    expect(deduplicateWorkersAiSseLine("data: [DONE]")).toBe("data: [DONE]");
  });
});

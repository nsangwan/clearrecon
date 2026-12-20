import { describe, expect, it } from "vitest";
import { extractStatementDeterministic, parseLedgerInput } from "../src/ai/extractor";
import { parseMoneyToCents } from "../src/engine/money";
import { parseLedgerCsv, parseStatementCsv } from "../src/engine/parsers";
import { reconcileStatementVsLedger, type ReconcileInput } from "../src/engine/reconcile";
import worker from "../src/index";

function createMinimalEnv(): Env {
  return {
    RECON_WORKSPACE: {
      getByName: () => ({
        consumeStatement: async () => ({ allowed: true }),
        checkAiBudget: async () => ({
          allowed: false,
          entitlement: { plan: "free", monthlyTokensUsed: 0, monthlyTokenCap: 75000 },
        }),
        recordAiUsage: async () => ({ plan: "free", monthlyTokensUsed: 0, monthlyTokenCap: 75000 }),
        runReconciliation: async (input: ReconcileInput) => ({
          ok: true,
          sessionId: "sess_test",
          result: reconcileStatementVsLedger(input),
          entitlement: { plan: "free" },
          vendorRules: [],
        }),
      }),
    },
  } as unknown as Env;
}

const noopCtx = { waitUntil() {} } as unknown as ExecutionContext;

async function callMcp(args: unknown, name = "reconcile_vendor_statement") {
  const request = new Request("https://clearrecon.pistacks.com/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const response = await worker.fetch(request, createMinimalEnv(), noopCtx);
  expect(response.status).toBe(200);
  return (await response.json()) as any;
}

describe("CSV parser fixes (Description/Address column collisions, headerless & EU formats)", () => {
  it("does not misclassify Description as Credit ('cr') or Address as Debit ('dr')", () => {
    const stmtCsv = [
      "Date,Vendor Address,Reference,Description,Amount",
      '2026-03-31,123 Main St,INV-1001,Consulting services,"$1,250.00"',
      "2026-04-02,123 Main St,CN-1002,Credit memo for March,-$200.00",
    ].join("\n");

    const parsed = parseStatementCsv(stmtCsv, "USD");
    expect(parsed.lines).toHaveLength(2);
    expect(parsed.lines[0]).toMatchObject({
      reference: "INV-1001",
      type: "INVOICE",
      amountCents: 125000,
      payableDeltaCents: 125000,
    });
    expect(parsed.lines[1]).toMatchObject({
      reference: "CN-1002",
      type: "CREDIT_NOTE",
      amountCents: 20000,
      payableDeltaCents: -20000,
    });
  });

  it("parses multi-line headerless CSV and formatted single-line CSV/TSV", () => {
    const twoCol = 'INV-1001,"$1,250.00"\nINV-1002,"$800.50"';
    const threeCol = '2026-03-31,INV-1001,"USD 1,250.00"\n2026-04-02,PMT-2001,"($250.00)"';
    const singleTsv = "2026-03-31\tINV-1001\t€1.250,50";

    expect(parseStatementCsv(twoCol).lines).toMatchObject([
      { reference: "INV-1001", payableDeltaCents: 125000 },
      { reference: "INV-1002", payableDeltaCents: 80050 },
    ]);
    expect(parseLedgerCsv(twoCol).lines).toMatchObject([
      { reference: "INV-1001", payableDeltaCents: 125000 },
      { reference: "INV-1002", payableDeltaCents: 80050 },
    ]);
    expect(parseStatementCsv(threeCol).lines).toMatchObject([
      { date: "2026-03-31", reference: "INV-1001", payableDeltaCents: 125000 },
      { date: "2026-04-02", reference: "PMT-2001", payableDeltaCents: -25000 },
    ]);
    expect(parseStatementCsv(singleTsv, "EUR").lines).toMatchObject([
      { date: "2026-03-31", reference: "INV-1001", payableDeltaCents: 125050 },
    ]);
  });

  it("detects European semicolon-delimited CSV with comma decimals", () => {
    const euCsv = [
      "Date;Reference;Description;Amount",
      "2026-03-31;INV-1001;Beratung;1.250,50",
      "2026-04-01;INV-1002;Versand;500,00",
    ].join("\n");

    const stmt = parseStatementCsv(euCsv, "EUR");
    expect(stmt.lines).toMatchObject([
      { reference: "INV-1001", amountCents: 125050, payableDeltaCents: 125050 },
      { reference: "INV-1002", amountCents: 50000, payableDeltaCents: 50000 },
    ]);
    const extracted = extractStatementDeterministic(euCsv, "EUR");
    expect(extracted.lines).toHaveLength(2);
    expect(extracted.computedClosingBalanceCents).toBe(175050);
  });

  it("falls back to Balance column on open-item statements and respects Dr/Cr suffixes", () => {
    const openItemCsv = "Date,Invoice Number,Balance\n2026-03-31,INV-900,1450.00";
    expect(parseStatementCsv(openItemCsv).lines).toMatchObject([
      { reference: "INV-900", payableDeltaCents: 145000 },
    ]);

    const drCrStmt = "Date,Reference,Amount\n2026-03-31,INV-900,1450.00 Dr\n2026-04-02,PMT-1,450.00 Cr";
    expect(parseStatementCsv(drCrStmt).lines).toMatchObject([
      { reference: "INV-900", type: "INVOICE", payableDeltaCents: 145000 },
      { reference: "PMT-1", type: "PAYMENT", payableDeltaCents: -45000 },
    ]);

    const dueDateOpenItem = "Invoice Date,Due Date,Invoice Number,Balance\n2026-03-31,2026-04-30,INV-901,1450.00";
    expect(parseStatementCsv(dueDateOpenItem).lines).toMatchObject([
      { reference: "INV-901", type: "INVOICE", payableDeltaCents: 145000 },
    ]);

    const drCrGenericLedger = "Date,Reference,Amount\n2026-03-31,INV-900,1450.00 Cr\n2026-04-02,REF-901,450.00 Dr";
    expect(parseLedgerCsv(drCrGenericLedger).lines).toMatchObject([
      { reference: "INV-900", type: "INVOICE", payableDeltaCents: 145000 },
      { reference: "REF-901", type: "PAYMENT", payableDeltaCents: -45000 },
    ]);

    const longSpaceCell = `INV-902,+${" ".repeat(200)}1!`;
    expect(parseStatementCsv(longSpaceCell).lines).toEqual([]);
  });
});

describe("Money & unstructured text parser edge cases", () => {
  it("parses currency-prefixed parentheses and multi-dot European thousands", () => {
    expect(parseMoneyToCents("USD (1,234.56)")).toBe(-123456);
    expect(parseMoneyToCents("$(1,234.56)")).toBe(-123456);
    expect(parseMoneyToCents("1.234.567")).toBe(123456700);
  });

  it("extracts whole-dollar, 1-decimal, EU-decimal, and colon/dash unstructured lines", () => {
    const raw = [
      "2026-03-31 INV-1001 Consulting services $1,250",
      "2026-04-01 INV-1002 Freight 1250.5",
      "2026-04-02 INV-1003 EU Fee €1.250,50",
      "INV-1004: $300.00",
      "INV-1005 - USD 200.00",
    ].join("\n");

    const ext = extractStatementDeterministic(raw, "USD");
    expect(ext.lines.map((l) => [l.reference, l.payableDeltaCents])).toEqual([
      ["INV-1001", 125000],
      ["INV-1002", 125050],
      ["INV-1003", 125050],
      ["INV-1004", 30000],
      ["INV-1005", 20000],
    ]);

    const led = parseLedgerInput("INV-1004: 300.00 Cr\nPMT-1: 100.00 Dr");
    expect(led.lines.map((l) => [l.reference, l.payableDeltaCents])).toEqual([
      ["INV-1004", 30000],
      ["PMT-1", -10000],
    ]);

    const withVersionAndIp = [
      "2026-03-31 Software License v2.0.1",
      "2026-03-31 Server IP 10.0.0.1",
      "2026-03-31 INV-1006 Hosting $500.00",
    ].join("\n");
    const safeExt = extractStatementDeterministic(withVersionAndIp, "USD");
    expect(safeExt.lines.map((l) => [l.reference, l.payableDeltaCents])).toEqual([
      ["INV-1006", 50000],
    ]);
  });
});

describe("MCP structured row normalization, camelCase aliases & stringified arguments", () => {
  it("normalizes CSV-style capitalized/spaced JSON keys and preserves debit/credit over Balance", async () => {
    const body = await callMcp({
      statementRows: [
        { Date: "2026-03-31", "Invoice Number": "INV-42", "Total Amount": "$1,250.00" },
        { Date: "2026-04-01", Reference: "PMT-1", Credit: "250.00", Balance: "1000.00" },
      ],
      ledgerRows: [
        { "Invoice Date": "2026-03-31", invoiceNumber: "INV-42", totalAmount: "1,250.00", Debit: "", Credit: "" },
        { postingDate: "2026-04-01", docRef: "PMT-1", debitAmount: "250.00", Balance: "1000.00" },
      ],
    });
    expect(body.error).toBeUndefined();
    expect(body.result.structuredContent).toMatchObject({
      unmatched: [],
      balanceProof: { isPennyExact: true, statementClosingCents: 100000, ledgerClosingCents: 100000 },
    });
  });

  it("handles Dr/Cr suffixes in JSON amount fields accurately for statement vs ledger", async () => {
    const body = await callMcp({
      statementLines: [
        { reference: "INV-10", amount: "1,000.00 Dr" },
        { reference: "PMT-10", amount: "400.00 Cr" },
      ],
      ledgerLines: [
        { reference: "INV-10", amount: "1,000.00 Cr" },
        { reference: "PMT-10", amount: "400.00 Dr" },
      ],
    });
    expect(body.error).toBeUndefined();
    expect(body.result.structuredContent).toMatchObject({
      unmatched: [],
      balanceProof: { isPennyExact: true, statementClosingCents: 60000, ledgerClosingCents: 60000 },
    });
  });

  it("accepts CSV string or string-array lines in statementLines/ledgerLines and JSON in statementRawText", async () => {
    const csvInLines = await callMcp({
      statementLines: "Date,Reference,Description,Amount\n2026-03-31,INV-77,Hosting,450.00",
      ledgerLines: ["2026-03-31 INV-77 450.00"],
    });
    expect(csvInLines.error).toBeUndefined();
    expect(csvInLines.result.structuredContent.balanceProof).toMatchObject({
      isPennyExact: true,
      statementClosingCents: 45000,
      ledgerClosingCents: 45000,
    });

    const jsonInRaw = await callMcp({
      statementRawText: JSON.stringify([{ reference: "INV-77", amount: "450.00" }]),
      ledgerRawText: JSON.stringify([{ reference: "INV-77", amount: "450.00" }]),
    });
    expect(jsonInRaw.error).toBeUndefined();
    expect(jsonInRaw.result.structuredContent.unmatched).toEqual([]);
  });

  it("parses JSON-stringified MCP params.arguments and stringified reconciliationResult", async () => {
    const rec = await callMcp(
      JSON.stringify({
        statementLines: [{ reference: "INV-55", amount: "99.50" }],
        ledgerLines: [{ reference: "INV-55", amount: "99.50" }],
      })
    );
    expect(rec.error).toBeUndefined();
    const recText = rec.result.content[0].text;

    const summary = await callMcp({ reconciliationResult: recText }, "summarize_discrepancies");
    expect(summary.error).toBeUndefined();
    expect(summary.result.structuredContent.isPennyExact).toBe(true);

    const broken = await callMcp("{not-json");
    expect(broken.error).toMatchObject({
      code: -32602,
      data: { repairHint: { rule: "MCP_PARSE_INVALID_LINES" } },
    });
  });
});

describe("REST /api/v1/extract-statement & /api/v1/reconcile normalization", () => {
  it.each([
    { headers: { "Content-Type": "application/json" }, body: JSON.stringify({ raw_text: "2026-03-31 INV-101 500.00", currency: "EUR" }), expectedCcy: "EUR" },
    { headers: { "Content-Type": "application/json" }, body: JSON.stringify({ statementText: "2026-03-31 INV-101 500.00" }), expectedCcy: "USD" },
    { headers: { "Content-Type": "application/json" }, body: JSON.stringify({ data: { text: "2026-03-31 INV-101 500.00" } }), expectedCcy: "USD" },
    { headers: { "Content-Type": "text/plain" }, body: "2026-03-31 INV-101 500.00", expectedCcy: "USD" },
  ])("extracts statement on /api/v1/extract-statement for %j", async ({ headers, body, expectedCcy }) => {
    const req = new Request("https://clearrecon.pistacks.com/api/v1/extract-statement", {
      method: "POST",
      headers,
      body,
    });
    const res = await worker.fetch(req, createMinimalEnv(), noopCtx);
    expect(res.status).toBe(200);
    const json = (await res.json()) as any;
    expect(json.ok).toBe(true);
    expect(json.extracted.currency).toBe(expectedCcy);
    expect(json.extracted.lines).toMatchObject([{ reference: "INV-101", amountCents: 50000 }]);
  });

  it("returns 400 with minimal example on invalid JSON or empty /api/v1/extract-statement", async () => {
    for (const body of ["{broken", "{}"]) {
      const req = new Request("https://clearrecon.pistacks.com/api/v1/extract-statement", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
      const res = await worker.fetch(req, createMinimalEnv(), noopCtx);
      expect(res.status).toBe(400);
      const json = (await res.json()) as any;
      expect(json.ok).toBe(false);
      expect(json.example).toMatchObject({ rawText: expect.any(String) });
    }
  });

  it("unwraps payload wrapper on /api/v1/reconcile and returns example on empty lines", async () => {
    const okReq = new Request("https://clearrecon.pistacks.com/api/v1/reconcile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        payload: {
          statementCsv: "Date,Reference,Description,Amount\n2026-03-31,INV-1,Freight,300.00",
          ledgerRows: [{ Date: "2026-03-31", Reference: "INV-1", Amount: "$300.00" }],
        },
      }),
    });
    const okRes = await worker.fetch(okReq, createMinimalEnv(), noopCtx);
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toMatchObject({
      ok: true,
      result: { unmatched: [], balanceProof: { isPennyExact: true, statementClosingCents: 30000 } },
    });

    const emptyReq = new Request("https://clearrecon.pistacks.com/api/v1/reconcile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    const emptyRes = await worker.fetch(emptyReq, createMinimalEnv(), noopCtx);
    expect(emptyRes.status).toBe(400);
    expect(await emptyRes.json()).toMatchObject({
      ok: false,
      example: { statementLines: [expect.any(Object)], ledgerLines: [expect.any(Object)] },
    });
  });
});

import { describe, expect, it } from "vitest";
import { handleClearReconMcpPost } from "../src/mcp/server";
import { DEMO_STATEMENT_CSV, DEMO_XERO_LEDGER_CSV } from "../src/engine/demo";
import type { OpsEventPayload } from "../src/opsTelemetry";

async function call(name: string, args: unknown, capture?: import("../src/runEval").CaptureRun) {
  const events: OpsEventPayload[] = [];
  const request = new Request("https://clearrecon.test/mcp", {
    method: "POST",
    body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: args } }),
  });
  const response = await handleClearReconMcpPost(request, {} as Env, event => events.push(event), undefined, capture);
  expect(response.status).toBe(200);
  const stages = events.flatMap(event => event.kind === "funnel" ? [event.stage] : []);
  return { body: JSON.parse(JSON.stringify(response.body)), stages, events };
}

describe("MCP input repair", () => {
  const reconcile = "reconcile_vendor_statement";
  const summarize = "summarize_discrepancies";
  const fields = ["statementCsv | statementRawText | statementLines", "ledgerCsv | ledgerLines"];

  const rows = [{ reference: "INV-1", amountCents: 7319 }];
  it("counts a successful MCP run with missing invoices without verifier friction", async () => {
    const { body, events, stages } = await call(reconcile, { statementLines: rows, ledgerLines: [] });
    expect(body.result.structuredContent.unmatched[0].kind).toBe("MISSING_IN_LEDGER");
    expect(stages).toContain("mcp_call");
    expect(events.filter(event => event.kind === "friction")).toEqual([]);
  });

  it.each([reconcile, summarize])("returns a ledger repair hint for %s without ledger rows", async name => {
    const { body } = await call(name, { statementLines: rows, ledgerCsv: "Date,Reference,Amount" });
    expect(body.result).toBeUndefined();
    expect(body.error).toMatchObject({ code: -32602, data: { repairHint: {
      recommendedAction: expect.stringMatching(/ledger.*Date.*Amount/),
      checkoutUrl: expect.stringContaining("/checkout/pack19"), wiseB2bInvoiceUrl: expect.any(String),
    } } });
  });

  it("passes the underlying summary and balance metrics to eval capture for MCP summaries", async () => {
    let captured: unknown;
    await call(summarize, {
      statementLines: rows, ledgerLines: [{ reference: "INV-9999", amount: "2.69" }],
    }, (_, output) => { captured = output; });
    expect(captured).toMatchObject({
      summary: { ledgerOnlyInvoicesCount: 1, ledgerOnlyCreditsCount: 0 },
      balanceProof: { otherAdjustmentsCents: -269 },
    });
  });

  it("reports the CSV warning when a balanced MCP run also has missing invoices", async () => {
    const { body, events } = await call(reconcile, {
      statementLines: rows,
      ledgerCsv: "Date,Reference,Amount\n2026-02-30,INVALID,1.00",
    });
    expect(body.result.structuredContent.unmatched[0].kind).toBe("MISSING_IN_LEDGER");
    expect(events.filter(event => event.kind === "friction")).toMatchObject([
      { rule: "CSV_PARSE_WARNING", message: expect.stringContaining("1 parse warning(s), isPennyExact=true") },
    ]);
  });

  it.each([
    { rows: [], transactions: rows, ledger: rows },
    { statementLines: "[]", transactions: { statement: rows, ledger: rows } },
    { lines: { rows: [], transactions: rows }, ledger: rows },
    { lines: {}, csv: "Reference,Amount\nINV-1,73.19", ledger: rows },
    { input: {}, payload: { statement: rows, ledger: rows } },
    { input: "{}", payload: rows, ledger: rows },
    { rows: {}, transactions: rows, ledger: rows },
    { rows: [], payload: { rows, ledger: rows } },
    { rows: "[]", transactions: JSON.stringify({ statement: rows, ledger: rows }) },
    { payload: { lines: { statement: rows, ledger: rows } } },
    { lines: { transactions: rows }, ledger: rows },
  ])("keeps both sides of %j", async args => {
    const { body } = await call(reconcile, JSON.stringify(args));
    expect(body.result.structuredContent.matches).toHaveLength(1);
    expect(body.result.structuredContent.balanceProof).toMatchObject({ statementClosingCents: 7319, ledgerClosingCents: 7319 });
  });

  it("rejects an incomplete second row behind an empty alias", async () => {
    const { body } = await call(reconcile, { rows: [], transactions: [...rows, { reference: "INV-2" }], ledger: rows });
    expect(body.error.code).toBe(-32602);
    const nested = await call(reconcile, { statementLines: "[]", transactions: {
      statement: [{ reference: "INV-2" }], ledger: rows,
    } });
    expect(nested.body.error.code).toBe(-32602);
  });

  it.each(["", "{}"])("repairs invalid envelope %j with a runnable request", async body => {
    const post = (text: string) => handleClearReconMcpPost(new Request("https://clearrecon.test/mcp", {
      method: "POST", body: text,
    }), {} as Env);
    const res = await post(body);
    expect(res.status).toBe(400);
    const hint = JSON.parse(JSON.stringify(res.body)).error.data.repairHint;
    expect(hint).toMatchObject({
      checkoutUrl: "https://clearrecon.pistacks.com/checkout/pack19",
      wiseB2bInvoiceUrl: "https://clearrecon.pistacks.com/pricing#upgrade-pro",
    });
    for (const text of [JSON.stringify(hint.minimalExample), JSON.stringify(JSON.stringify(hint.minimalExample))]) {
      expect((await post(text)).body).toMatchObject({ result: { isError: false } });
    }
  });

  it.each([{ lines: rows }, { input: rows }, { data: { csv: "Date,Reference,Amount\n2026-03-31,INV-1,73.19" } }]
    .map(args => ({ args })))("recovers statement input $args", async ({ args }) => {
    const { body } = await call(reconcile, args);
    expect(body.result.structuredContent.balanceProof.statementClosingCents).toBe(7319);
  });

  it.each([
    [reconcile, {}, "MCP_PARSE_EMPTY_LINES"],
    [reconcile, { statementLine: [], ledgerCsv: " " }, "MCP_PARSE_EMPTY_LINES"],
    [reconcile, { statementLines: [null] }, "MCP_PARSE_INVALID_LINES"],
    [reconcile, { ledgerLines: [{ amount: {} }] }, "MCP_PARSE_INVALID_LINES"],
    [summarize, {}, "MCP_PARSE_EMPTY_LINES"],
    [summarize, { reconciliationResult: { balanceProof: {} } }, "MCP_INVALID_RECONCILIATION_RESULT"],
    [reconcile, { ledgerCsv: "bad,csv" }, "MCP_PARSE_EMPTY_LINES"],
  ] as const)("repairs %s with %j", async (name, args, rule) => {
    const { body, stages, events } = await call(name, args);
    expect(stages).toEqual([]);
    const friction = events.filter(event => event.kind === "friction");
    expect(friction).toEqual([]);
    expect(body).toMatchObject({ id: 7, error: { code: -32602 } });
    const hint = body.error.data.repairHint;
    expect(hint).toMatchObject({
      rule,
      missingOrInvalidFields: name === summarize ? ["reconciliationResult", ...fields] : fields,
      recommendedAction: expect.stringContaining('decimal amount, e.g. "1250.00"'),
      minimalExample: { isSample: true, statementLines: [{ reference: "INV-1001", amount: "1250.00" }] },
    });

    const retry = await call(reconcile, hint.minimalExample);
    expect(retry.stages).toEqual(["sample_run"]);
    const result = retry.body.result.structuredContent;
    expect(result.balanceProof.isPennyExact).toBe(true);
    expect(result.matches).toHaveLength(1);
    expect(result.unmatched).toEqual([]);
    if (name === summarize) {
      const summary = await call(name, { reconciliationResult: result });
      expect(summary.body.result.structuredContent.isPennyExact).toBe(true);
      expect(summary.stages).toEqual(["mcp_call"]);
    }
  });

  it.each([reconcile, summarize])("distinguishes samples from own data for %s", async name => {
    const invoice = { reference: "AP-47", amountCents: 5720 };
    const rows = { statementLines: [invoice], ledgerLines: [invoice] };
    const demo = { statementCsv: DEMO_STATEMENT_CSV, ledgerCsv: DEMO_XERO_LEDGER_CSV };
    expect((await call(name, demo)).stages).toEqual(["sample_run"]);
    expect((await call(name, { ...rows, isSample: true })).stages).toEqual(["sample_run"]);
    expect((await call(name, rows)).stages).toEqual(["mcp_call", "real_run", "own_data_success"]);
  });
});

describe("MCP row recovery", () => {
  const tool = "reconcile_vendor_statement";
  const row = { reference: "INV-89", amount: "73.19" };
  const csv = "Reference,Amount\nINV-89,73.19";
  it.each([
    { bankRows: [{ ref: row.reference, txnAmount: row.amount }], apRows: [row] },
    { bank_rows: JSON.stringify([row]), ap_rows: csv },
    { statement: { rows: [row] }, ledger: JSON.stringify([row]) },
    { data: [row], ledger: csv },
    { statement: csv, data: JSON.stringify([row]) },
    { data: { rows: { statement: [row], ledger: [row] } } },
    { rows: JSON.stringify({ bankRows: [row], apRows: [row] }) },
    { rows: { bankRows: [{ amount: 99 }], apRows: [row], statementOpening: 999 }, statement: [row] },
    { statement: [{ ...row, debit: " ", credit: null, amountCents: "" }],
      ledger: [{ reference: row.reference, amount: "", credit: row.amount }] },
    { statement: [{ ref: row.reference, "Transaction Amount": row.amount }], ledger: [row] },
  ])("matches supplied cents for %j", async args => {
    const { body } = await call(tool, args);
    expect(body.result.structuredContent).toMatchObject({
      matches: [expect.anything()], unmatched: [],
      balanceProof: { statementClosingCents: 7319, ledgerClosingCents: 7319 },
    });
  });

  it.each([
    { rows: { bankRows: [{ reference: "private@example.org" }] } },
    { data: [{ amountCents: 0, transactionAmount: 123 }] },
    { statement: [{ debit: 0, credit: 0, amount: 123 }] },
    { bankRows: "Reference,Amount", apRows: [] },
    JSON.parse('{"rows":{"__proto__":{"bankRows":[{"amount":99}]},"constructor":{"prototype":{"amount":99}},"apRows":[]}}'),
  ])("never manufactures a line for %j", async args => {
    const { body, events } = await call(tool, args);
    expect(body.error.data.repairHint.rule).toBe("MCP_PARSE_EMPTY_LINES");
    expect(JSON.stringify(events)).not.toContain("private@example.org");
    expect(Object.prototype).not.toHaveProperty("amount");
  });

  it("rejects oversize arrays and malformed money without partial results", async () => {
    for (const data of [Array(10001).fill({}), [{ amount: [] }]]) {
      const { body } = await call(tool, { data, ledger: [row] });
      expect(body.error.data.repairHint.rule).toBe("MCP_PARSE_INVALID_LINES");
    }
  });

  it("keeps caller-controlled tool names and formats out of telemetry", async () => {
    const value = "private@example.org";
    for (const { events } of [await call(value, {}), await call(tool, { bankRows: [row], forceLedgerFormat: value })]) {
      expect(JSON.stringify(events)).not.toContain(value);
    }
  });
});

import { describe, expect, it } from "vitest";
import { extractStatementDeterministic, parseLedgerInput } from "../src/ai/extractor";
import { normalizeReconciliationArgs } from "../src/engine/inputs";
import { parseLedgerCsv, parseStatementCsv } from "../src/engine/parsers";
import { reconcileStatementVsLedger, type ReconcileInput } from "../src/engine/reconcile";
import worker from "../src/index";
import { CLEARRECON_MCP_TOOLS } from "../src/mcp/server";

const csv = "Reference,Amount\nINV-42,125.09";
const text = "2026-03-31 INV-42 125.09";
const rows = [{ invoice_number: "INV-42", amount_cents: 12509 }];
const markdown = "| Reference | Amount |\n|:---|---:|\n| INV-42 | 125.09 |";

async function call(args: unknown, name = "reconcile_vendor_statement") {
  const request = new Request("https://clearrecon.pistacks.com/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const env = { RECON_WORKSPACE: { getByName: () => ({ consumeStatement: async () => ({ allowed: true }) }) } };
  const response = await worker.fetch(request, env as unknown as Env, { waitUntil() {} } as unknown as ExecutionContext);
  expect(response.status).toBe(200);
  return await response.json() as any;
}

describe("reconciliation input normalization", () => {
  it("keeps canonical values including zero and normalizes options", () => {
    expect(normalizeReconciliationArgs({
      statementLines: [{ reference: "A", ref: "B", amountCents: 0, amount_cents: 3 }],
      statement_lines: rows, vendorName: "First", vendor_name: "Second",
      is_sample: true, max_write_off_cents: 20, write_off_account: "Fees", cutoff_ignore_days: 2,
    })).toMatchObject({
      statementLines: [{ reference: "A", amountCents: 0 }], vendorName: "First",
      isSample: true, maxWriteOffCents: 20, writeOffAccount: "Fees", cutoffIgnoreDays: 2,
    });
  });

  it.each([
    ["statementOpening", "ledgerOpening", "maxWriteOff"],
    ["statement_opening", "ledger_opening", "max_write_off"],
  ])("converts decimal options including %s once", (statement, ledger, limit) => {
    const options = { [statement]: "(1,250.25)", [ledger]: 0.29, [limit]: "5.015" };
    expect(normalizeReconciliationArgs(options)).toMatchObject({
      statementOpeningCents: -125025, ledgerOpeningCents: 29, maxWriteOffCents: 502,
    });
    expect(normalizeReconciliationArgs({
      ...options, statementOpeningCents: 0, ledger_opening_cents: 1, maxWriteOffCents: 0,
    })).toMatchObject({ statementOpeningCents: 0, ledgerOpeningCents: 1, maxWriteOffCents: 0 });
  });

  it("ignores inherited aliases and treats prototype keys as data", () => {
    const row = Object.create({ total: 42, invoiceNo: "inherited" });
    const input = JSON.parse('{"__proto__":{"ledger_rows":[{}]},"statement_rows":[{"__proto__":{"amount":1}}]}');
    input.statement_rows.push(row);
    const args = normalizeReconciliationArgs(input);
    expect(args.ledgerLines).toBeUndefined();
    for (const item of args.statementLines as any[]) {
      expect(Object.getPrototypeOf(item)).toBeNull();
      expect(item.amount).toBeUndefined();
      expect(item.reference).toBeUndefined();
    }
    expect(() => normalizeReconciliationArgs({ statement: Object.create({ entries: rows }) })).toThrow();
  });

  it("preserves bracketed CSV headers and explicit lines over JSON in CSV", () => {
    const statementCsv = "[Reference],Amount\nINV-42,125.09";
    expect(normalizeReconciliationArgs({ statementCsv, ledgerLines: rows, ledgerCsv: "[null]" }))
      .toMatchObject({ statementCsv, ledgerLines: [{ amountCents: 12509 }] });
  });

  it.each([csv, markdown, "INV-42,125.09", "2026-03-31,INV-42,125.09"])("reads %s", input => {
    for (const parsed of [parseLedgerCsv(input), parseStatementCsv(input), extractStatementDeterministic(input)]) {
      expect(parsed.lines).toMatchObject([{ reference: "INV-42", amountCents: 12509 }]);
    }
  });

  it("uses AP signs and keeps thousands and cents in plain text", () => {
    const result = parseLedgerInput("Opening Balance 50.01 Cr\n2026-03-31 INV-1 1,234.56 Cr\n2026-04-01 TX-2 12.34 Dr");
    expect(result.openingBalanceCents).toBe(5001);
    expect(result.lines).toMatchObject([
      { id: "led-1", payableDeltaCents: 123456 }, { id: "led-2", payableDeltaCents: -1234 },
    ]);
  });

  it("advertises aliases on both tools", () => {
    for (const tool of CLEARRECON_MCP_TOOLS) {
      expect(tool.inputSchema.properties).toMatchObject({
        statement_lines: { type: ["array", "string"], items: { properties: { invoice_number: {}, amount_cents: {} } } },
        statement_rows: { items: { properties: { total: {}, amount_due: {}, invoiceNo: {}, voucher_no: {} } } },
        ap_rows: {}, statement_opening: {}, ledgerOpening: {}, max_write_off: {},
        ledger_raw_text: {}, supplierStatement: {}, ap_ledger: {}, is_sample: {},
      });
    }
  });
});

describe("POST /mcp reconciliation", () => {
  it.each([
    { statement: { entries: [{ invoiceNo: "INV-42", total: "125.09" }] },
      ledger: { invoices: [{ voucher_no: "INV-42", amount_due: 125.09 }] } },
    { statement_rows: [{ invoice_no: "INV-42", net_amount: "125.09" }],
      ap_rows: [{ doc_number: "INV-42", gross_amount: 125.09 }] },
    { vendor_rows: [{ docNumber: "INV-42", total_amount: "125.09" }],
      ledger_rows: [{ document_number: "INV-42", value: 125.09 }] },
    { supplier_lines: [{ bill_number: "INV-42", balance: "125.09" }],
      ap_lines: [{ bill_id: "INV-42", invoice_amount: 125.09 }] },
    { statement: { items: [{ number: "INV-42", amountDue: "125.09" }] },
      ledger: { records: [{ ref: "INV-42", balance: 999, credit: "125.09" }] } },
    { supplier_csv: csv, ap_csv: csv },
    { statementCsv: "  " + JSON.stringify(rows), ledgerCsv: JSON.stringify({ data: rows }) },
    { statement: JSON.stringify({ invoices: rows }), ledger: JSON.stringify(rows) },
    { statementLines: [{ ref: "INV-42", amountCents: 12509, total: 999 }],
      ledgerLines: [{ ref: "INV-42", amount: "125.09", amount_due: 999 }] },
    { statement_csv: csv, ledger_csv: csv, vendor_name: "Supply Co" },
    { statement: text, ledger: text },
    { statement: "Invoice INV-42 125.09", ledger: "Bill INV-42 125.09" },
    { statement_text: text, ledger_text: text },
    { statement_lines: rows, ledger_lines: rows },
    { statementLines: JSON.stringify(rows), ledgerLines: JSON.stringify(rows) },
    { statementRawText: text, ledgerCsv: text },
    { statement_raw_text: text, ledger_raw_text: text + " Cr" },
    { supplierStatement: { rows }, apLedger: { transactions: rows } },
    { supplier_statement: markdown, ap_ledger: markdown },
    { statement: rows, transactions: rows },
    { rows, ledger: rows },
    { statementText: "INV-42 125.09", ledgerRawText: "INV-42 125.09" },
  ])("matches %j exactly", async args => {
    const body = await call(args);
    expect(body.error).toBeUndefined();
    const result = body.result.structuredContent;
    if ("vendor_name" in args) expect(result.vendorName).toBe("Supply Co");
    expect(result.unmatched).toEqual([]);
    expect(result.matches).toMatchObject([{
      statementLines: [{ reference: "INV-42", payableDeltaCents: 12509 }],
      ledgerLines: [{ reference: "INV-42", payableDeltaCents: 12509 }],
    }]);
    expect(result.balanceProof).toMatchObject({ isPennyExact: true, targetGapCents: 0 });
  });

  it("uses decimal balances with wrapped rows on both tools", async () => {
    const args = {
      statementCsv: JSON.stringify({ entries: [{ invoiceNo: 42, total: "125.09" }] }),
      ledger: { data: [{ voucher_no: 42, net_amount: 125.09 }] },
      statement_opening: "0.29", ledgerOpening: 0.29,
    };
    expect((await call(args)).result.structuredContent.balanceProof).toMatchObject({
      statementClosingCents: 12538, ledgerClosingCents: 12538,
    });
    expect((await call(args, "summarize_discrepancies")).result.structuredContent.isPennyExact).toBe(true);
  });

  it("preserves row details, balances, format and summary inputs", async () => {
    const date = "2026-03-31";
    const body = await call({
      statement_lines: [{ invoice_id: 42, doc_date: date, credit_amount: "0.29" }],
      ledger_lines: [{ doc_ref: "42", posting_date: date, debit_amount: "0.29", vendor_name: "Supply Co" }],
      statement_opening_cents: 100, ledger_opening_cents: 100,
      force_ledger_format: "TALLY", statement_cutoff_date: "2026-04-01",
    });
    const result = body.result.structuredContent;
    expect(result).toMatchObject({
      vendorName: "Supply Co", detectedLedgerFormat: "TALLY", statementCutoffDate: "2026-04-01",
      balanceProof: { statementClosingCents: 71, ledgerClosingCents: 71 },
      matches: [{ statementLines: [{ date, reference: "42" }], ledgerLines: [{ date, reference: "42" }] }],
    });
    const summary = await call({ reconciliation_result: result, export_format: "XERO" }, "summarize_discrepancies");
    expect(summary.result.structuredContent).toMatchObject({ isPennyExact: true, exportTarget: "XERO" });
  });

  it.each([{}, { statement_lines: "[]", ledger_raw_text: " " }, { ledger: "Total 123.45" }])(
    "returns a runnable repair for %j", async args => {
      const { error } = await call(args);
      expect(error).toMatchObject({ code: -32602, data: { isError: true, repairHint: { rule: "MCP_PARSE_EMPTY_LINES" } } });
      expect(error.message).toContain("ledger_raw_text");
      const example = JSON.parse(error.message.split("\n").at(-1));
      expect((await call(example)).result.structuredContent.matches).toHaveLength(1);
    }
  );

  it.each(["[broken", "{}", [{ amount_cents: 1.23 }], [{ amount_cents: Number.MAX_SAFE_INTEGER + 1 }]])(
    "rejects invalid rows %j", async input => {
      const { error } = await call({ statement_lines: input });
      expect(error.data.repairHint.rule).toBe("MCP_PARSE_INVALID_LINES");
    }
  );
});

it("uses the shared row and ledger text parsers on POST /api/v1/reconcile", async () => {
  const env = {
    RECON_WORKSPACE: {
      getByName: () => ({
        runReconciliation: async (input: ReconcileInput) => ({
          ok: true, result: reconcileStatementVsLedger(input),
        }),
      }),
    },
  } as unknown as Env;
  const request = new Request("https://clearrecon.pistacks.com/api/v1/reconcile", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      statement_lines: JSON.stringify([{ ...rows[0], vendor_name: "Supply Co" }]),
      ledger_raw_text: text,
    }),
  });
  const response = await worker.fetch(request, env, { waitUntil() {} } as unknown as ExecutionContext);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    result: {
      vendorName: "Supply Co", unmatched: [],
      matches: [{ statementNetCents: 12509, ledgerNetCents: 12509 }],
    },
  });
});

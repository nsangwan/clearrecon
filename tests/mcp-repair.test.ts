import { describe, expect, it } from "vitest";
import { handleClearReconMcpPost } from "../src/mcp/server";
import { DEMO_STATEMENT_CSV, DEMO_XERO_LEDGER_CSV } from "../src/engine/demo";
import type { OpsEventPayload } from "../src/opsTelemetry";

async function call(name: string, args: unknown) {
  const events: OpsEventPayload[] = [];
  const request = new Request("https://clearrecon.test/mcp", {
    method: "POST",
    body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: args } }),
  });
  const response = await handleClearReconMcpPost(request, {} as Env, event => events.push(event));
  expect(response.status).toBe(200);
  const stages = events.flatMap(event => event.kind === "funnel" ? [event.stage] : []);
  return { body: JSON.parse(JSON.stringify(response.body)), stages, events };
}

describe("MCP input repair", () => {
  const reconcile = "reconcile_vendor_statement";
  const summarize = "summarize_discrepancies";
  const fields = ["statementCsv | statementRawText | statementLines", "ledgerCsv | ledgerLines"];

  it.each([
    [reconcile, {}, "MCP_PARSE_EMPTY_LINES", false],
    [reconcile, { statementLine: [], ledgerCsv: " " }, "MCP_PARSE_EMPTY_LINES", false],
    [reconcile, { statementLines: [null] }, "MCP_PARSE_INVALID_LINES"],
    [reconcile, { ledgerLines: [{ amount: {} }] }, "MCP_PARSE_INVALID_LINES"],
    [summarize, {}, "MCP_PARSE_EMPTY_LINES", false],
    [summarize, { reconciliationResult: { balanceProof: {} } }, "MCP_INVALID_RECONCILIATION_RESULT"],
    [reconcile, { ledgerCsv: "bad,csv" }, "MCP_PARSE_EMPTY_LINES", true],
  ] as const)("repairs %s with %j", async (name, args, rule, reportsFriction = true) => {
    const { body, stages, events } = await call(name, args);
    expect(stages).toEqual(["mcp_call"]);
    const friction = events.filter(event => event.kind === "friction");
    expect(friction).toEqual(reportsFriction ? [expect.objectContaining({ rule })] : []);
    expect(body).toMatchObject({ id: 7, error: { code: -32602 } });
    const hint = body.error.data.repairHint;
    expect(hint).toMatchObject({
      rule,
      missingOrInvalidFields: name === summarize ? ["reconciliationResult", ...fields] : fields,
      recommendedAction: expect.stringContaining('decimal amount, e.g. "1250.00"'),
      minimalExample: { isSample: true, statementLines: [{ reference: "INV-1001", amount: "1250.00" }] },
    });

    const retry = await call(reconcile, hint.minimalExample);
    expect(retry.stages).toEqual(["mcp_call", "sample_run"]);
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
    expect((await call(name, demo)).stages).toEqual(["mcp_call", "sample_run"]);
    expect((await call(name, { ...rows, isSample: true })).stages).toEqual(["mcp_call", "sample_run"]);
    expect((await call(name, rows)).stages).toEqual(["mcp_call", "real_run", "own_data_success"]);
  });
});

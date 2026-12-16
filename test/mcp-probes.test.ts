import { describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { handleClearReconMcpPost } from "../src/mcp/server";
import { OPS_INGEST_URL, type OpsEventPayload } from "../src/opsTelemetry";

const reconcile = "reconcile_vendor_statement";
const summarize = "summarize_discrepancies";
const rows = [{ reference: "INV-42", amountCents: 1234 }];
const lines = { statementLines: rows, ledgerLines: rows };

function request(name?: string, args?: unknown) {
  return new Request("https://clearrecon.test/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-ops-telemetry-test": "1" },
    body: JSON.stringify({
      jsonrpc: "2.0", id: "probe", method: name ? "tools/call" : "tools/list",
      params: { name, arguments: args },
    }),
  });
}

async function call(name?: string, args?: unknown) {
  const events: OpsEventPayload[] = [];
  const response = await handleClearReconMcpPost(request(name, args), {} as Env, event => events.push(event));
  return { body: JSON.parse(JSON.stringify(response.body)), events };
}

describe.each([reconcile, summarize])("%s", name => {
  it.each([
    undefined, null, {}, { vendorName: "Probe", unrelated: true }, { data: {} },
    { statement: { rows: [] }, ledger_raw_text: "  " }, { statement_lines: "[]", ledgerCsv: null },
  ])("returns runnable guidance without friction for %j", async args => {
    const { body, events } = await call(name, args);
    expect(events).toEqual([expect.objectContaining({ kind: "funnel", stage: "mcp_call" })]);
    expect(body).toMatchObject({ jsonrpc: "2.0", id: "probe", error: { code: -32602 } });
    const example = body.error.data.repairHint.minimalExample;
    expect(body.error.message).toContain(JSON.stringify(example));
    expect((await call(name, example)).body.result.isError).toBe(false);
  });

  it.each([
    { input: lines }, { data: lines }, { payload: lines },
    { statement: { rows }, ledger: { rows } },
    { input: { data: { payload: { statement_lines: rows, ap_ledger: { transactions: rows } } } } },
  ])("normalizes %j before checking for data", async args => {
    const { body, events } = await call(name, { ...args, isSample: true });
    expect(body.result.structuredContent).toMatchObject(name === reconcile
      ? { matches: [expect.anything()], unmatched: [] }
      : { isPennyExact: true });
    expect(events).toEqual([
      expect.objectContaining({ stage: "mcp_call" }), expect.objectContaining({ stage: "sample_run" }),
    ]);
  });

  it.each([{ statementCsv: "Reference,Amount\nINV,unknown" }, { payload: { ledger_csv: "unreadable" } },
    { statementLines: [{ amountCents: 0 }] }])("reports supplied but unusable data %j", async args => {
    const { body, events } = await call(name, args);
    const rule = "MCP_PARSE_EMPTY_LINES";
    expect(body.error).toMatchObject({ code: -32602, data: { repairHint: { rule, minimalExample: { isSample: true } } } });
    expect(events.filter(event => event.kind === "friction")).toEqual([expect.objectContaining({ rule })]);
  });
});

it("publishes the repair example and accepts its result inside a summary wrapper", async () => {
  const tools = (await call()).body.result.tools;
  const description = tools.find((tool: { name: string }) => tool.name === reconcile).description;
  const example = JSON.parse(description.split("\n").at(-1));
  expect(example).toEqual((await call(reconcile, {})).body.error.data.repairHint.minimalExample);
  const result = (await call(reconcile, example)).body.result.structuredContent;
  const summary = await call(summarize, { data: { reconciliation_result: result } });
  expect(summary.body.result.structuredContent.isPennyExact).toBe(true);
});

it.each([reconcile, summarize])("POST /mcp only forwards parse friction for real failures from %s", async name => {
  const events: OpsEventPayload[] = [];
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil(task: Promise<unknown>) { pending.push(task); } } as ExecutionContext;
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    if (url === OPS_INGEST_URL) events.push(JSON.parse(String(init?.body)));
    return new Response();
  });
  async function post(args: unknown) {
    const response = await worker.fetch(request(name, args), {} as Env, ctx);
    await Promise.all(pending);
    expect(response.status).toBe(200);
    return response.json();
  }
  try {
    expect(await post({})).toMatchObject({ error: { code: -32602, data: { repairHint: {
      minimalExample: { statementLines: [expect.anything()], ledgerLines: [expect.anything()] },
    } } } });
    expect(events).toEqual([expect.objectContaining({ stage: "mcp_call" })]);
    for (const args of [{ input: lines }, { statement: { rows }, ledger: { rows } }]) {
      expect(await post(args)).toMatchObject({ result: { isError: false } });
    }
    expect(events.some(event => event.kind === "friction")).toBe(false);
    const rule = "MCP_PARSE_EMPTY_LINES";
    expect(await post({ statementCsv: "bad,csv" })).toMatchObject({
      error: { code: -32602, data: { repairHint: { rule } } },
    });
    expect(events.filter(event => event.kind === "friction")).toEqual([expect.objectContaining({ rule, route: "/mcp" })]);
  } finally {
    spy.mockRestore();
  }
});

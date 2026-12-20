import { describe, expect, it } from "vitest";
import registry from "../server.json";
import { reconcileStatementVsLedger, type ReconcileInput } from "../src/engine/reconcile";
import worker from "../src/index";
import { handleClearReconMcpPost } from "../src/mcp/server";
import type { OpsEventPayload } from "../src/opsTelemetry";

const POLAR_LIVE_TEST_URL = "https://buy.polar.sh/polar_cl_0eh5MwZZx9fTGsSoGMgkKQVzDTNADz4HV7czv0lcTgz";

function createTestEnv(polarCheckoutUrl: string = POLAR_LIVE_TEST_URL): Env {
  return {
    APP_NAME: "ClearRecon",
    PUBLIC_BASE_URL: "https://clearrecon.pistacks.com",
    PRO_PRICE_MONTHLY_USD: "49",
    DEFAULT_MONTHLY_AI_TOKEN_CAP: "75000",
    POLAR_CHECKOUT_URL: polarCheckoutUrl,
    RECON_WORKSPACE: {
      getByName: () => ({
        checkAiBudget: async () => ({
          allowed: false,
          entitlement: { plan: "free", monthlyTokensUsed: 0, monthlyTokenCap: 75000 },
        }),
        recordAiUsage: async () => ({ plan: "free", monthlyTokensUsed: 0, monthlyTokenCap: 75000 }),
        runReconciliation: async (input: ReconcileInput) => ({
          ok: true,
          sessionId: "sess_hardening_test",
          result: reconcileStatementVsLedger(input),
          entitlement: { plan: "free" },
          vendorRules: [],
        }),
      }),
    },
  } as unknown as Env;
}

const noopCtx = { waitUntil() {} } as unknown as ExecutionContext;

async function callMcpRaw(body: unknown, env: Env = createTestEnv()) {
  const events: OpsEventPayload[] = [];
  const request = new Request("https://clearrecon.pistacks.com/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  const res = await handleClearReconMcpPost(request, env, (e) => events.push(e));
  return { status: res.status, body: JSON.parse(JSON.stringify(res.body)), events };
}

describe("GET & HEAD /.well-known/mcp/server-card.json", () => {
  it("serves HTTP 200 application/json with CORS headers, tools, and validated Polar URL", async () => {
    const env = createTestEnv();
    const getRes = await worker.fetch(
      new Request("https://clearrecon.pistacks.com/.well-known/mcp/server-card.json", { method: "GET" }),
      env,
      noopCtx
    );
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("Content-Type")).toContain("application/json");
    expect(getRes.headers.get("Access-Control-Allow-Origin")).toBe("*");

    const card = (await getRes.json()) as any;
    expect(card.serverInfo).toMatchObject({
      name: registry.name,
      title: registry.title,
      version: registry.version,
      websiteUrl: "https://clearrecon.pistacks.com",
    });
    expect(card.mcpEndpoint).toBe("https://clearrecon.pistacks.com/mcp");
    expect(card.transport).toEqual({
      type: "streamable-http",
      endpoint: "https://clearrecon.pistacks.com/mcp",
    });
    expect(card.capabilities).toEqual({ tools: { listChanged: false } });
    expect(card.discovery).toEqual({
      mcpManifest: "https://clearrecon.pistacks.com/.well-known/mcp.json",
      serverCard: "https://clearrecon.pistacks.com/.well-known/mcp/server-card.json",
      llmsTxt: "https://clearrecon.pistacks.com/llms.txt",
    });
    expect(card.pricing).toMatchObject({
      proPlan: "ClearRecon Pro ($49/mo)",
      checkoutUrl: POLAR_LIVE_TEST_URL,
      pricingUrl: "https://clearrecon.pistacks.com/pricing",
      wiseB2bInvoiceUrl: "https://clearrecon.pistacks.com/pricing#upgrade-pro",
      wiseB2bInvoiceEndpoint: "https://clearrecon.pistacks.com/api/v1/lead",
    });
    expect(card.tools.map((t: any) => t.name)).toEqual([
      "reconcile_vendor_statement",
      "summarize_discrepancies",
    ]);

    const headRes = await worker.fetch(
      new Request("https://clearrecon.pistacks.com/.well-known/mcp/server-card.json", { method: "HEAD" }),
      env,
      noopCtx
    );
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("Content-Type")).toBe(getRes.headers.get("Content-Type"));
    expect(headRes.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(headRes.body).toBeNull();
    expect(await headRes.text()).toBe("");
  });

  it("falls back to canonical pricing URL when POLAR_CHECKOUT_URL is invalid", async () => {
    const env = createTestEnv("https://evil.example.com/fake");
    const res = await worker.fetch(
      new Request("https://clearrecon.pistacks.com/.well-known/mcp/server-card.json"),
      env,
      noopCtx
    );
    const card = (await res.json()) as any;
    expect(card.pricing.checkoutUrl).toBe("https://clearrecon.pistacks.com/pricing#upgrade-pro");
  });
});

describe("GET /llms.txt discovery & pricing links", () => {
  it("surfaces /mcp, /.well-known/mcp/server-card.json, validated Polar URL, and Wise B2B upgrade routes", async () => {
    const env = createTestEnv();
    const res = await worker.fetch(new Request("https://clearrecon.pistacks.com/llms.txt"), env, noopCtx);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain("https://clearrecon.pistacks.com/mcp");
    expect(text).toContain("https://clearrecon.pistacks.com/.well-known/mcp/server-card.json");
    expect(text).toContain(POLAR_LIVE_TEST_URL);
    expect(text).toContain("https://clearrecon.pistacks.com/pricing#upgrade-pro");
    expect(text).toContain("https://clearrecon.pistacks.com/api/v1/lead");
  });
});

describe("MCP tools/list examples, Polar upgrade URLs, and prototype-safe normalization", () => {
  it("publishes valid first-try copy-pasteable JSON examples on both MCP tools", async () => {
    const listRes = await callMcpRaw({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(listRes.status).toBe(200);
    const tools = listRes.body.result.tools as Array<{ name: string; description: string; inputSchema: object }>;
    expect(tools).toHaveLength(2);

    for (const tool of tools) {
      const exampleJson = tool.description.split("\n").at(-1);
      expect(exampleJson).toBeTruthy();
      const parsedExample = JSON.parse(exampleJson!);
      expect(tool.inputSchema).toMatchObject({
        examples: [parsedExample],
        description: expect.stringContaining("nonzero"),
        properties: { bankRows: {}, apRows: {} },
      });
      const callRes = await callMcpRaw({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: tool.name, arguments: parsedExample },
      });
      expect(callRes.body.error).toBeUndefined();
      expect(callRes.body.result.isError).toBe(false);
      expect(callRes.body.result.structuredContent.proUpgrade.checkoutUrl).toBe(POLAR_LIVE_TEST_URL);
    }
  });

  it("includes both actionable JSON example and validated Polar upgrade URL on /mcp errors", async () => {
    const res = await callMcpRaw({
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: { name: "reconcile_vendor_statement", arguments: {} },
    });
    expect(res.body.error.code).toBe(-32602);
    expect(res.body.error.message).toContain(POLAR_LIVE_TEST_URL);
    expect(res.body.error.data.proUpgrade.checkoutUrl).toBe(POLAR_LIVE_TEST_URL);
    expect(res.body.error.data.repairHint).toMatchObject({
      rule: "MCP_PARSE_EMPTY_LINES",
      checkoutUrl: POLAR_LIVE_TEST_URL,
      wiseB2bInvoiceUrl: "https://clearrecon.pistacks.com/pricing#upgrade-pro",
    });
    const exampleFromMsg = JSON.parse(res.body.error.message.split("\n").at(-1));
    expect(exampleFromMsg).toEqual(res.body.error.data.repairHint.minimalExample);
  });

  it("accepts double-stringified JSON arguments, nested wrappers, sibling params, and array-of-JSON-string rows", async () => {
    const payload = {
      statement_rows: [{ invoice_number: "INV-2026-1", total: "420.00" }],
      ap_ledger: { ledger_rows: [{ bill_number: "INV-2026-1", amount: "420.00" }] },
    };

    // Double-stringified params.arguments
    const doubleStr = await callMcpRaw({
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: { name: "reconcile_vendor_statement", arguments: JSON.stringify(JSON.stringify(payload)) },
    });
    expect(doubleStr.body.error).toBeUndefined();
    expect(doubleStr.body.result.structuredContent.balanceProof.isPennyExact).toBe(true);
    expect(doubleStr.body.result.structuredContent.matches).toHaveLength(1);

    // Sibling params without params.arguments
    const sibling = await callMcpRaw({
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: {
        name: "reconcile_vendor_statement",
        statement: { reference: "INV-2026-2", amount: "150.00" },
        ledger: { reference: "INV-2026-2", amount: "150.00" },
      },
    });
    expect(sibling.body.error).toBeUndefined();
    expect(sibling.body.result.structuredContent.matches).toHaveLength(1);

    // Nested side wrappers + array of JSON-stringified row objects
    const jsonStringRows = await callMcpRaw({
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: {
        name: "reconcile_vendor_statement",
        arguments: {
          args: {
            statement: { statementLines: [JSON.stringify({ reference: "INV-2026-3", amount: "95.00" })] },
            ledger: { ledgerLines: [JSON.stringify({ reference: "INV-2026-3", amount: "95.00" })] },
          },
        },
      },
    });
    expect(jsonStringRows.body.error).toBeUndefined();
    expect(jsonStringRows.body.result.structuredContent.matches).toHaveLength(1);

    // Double-stringified statementLines / ledgerLines
    const doubleLines = await callMcpRaw({
      jsonrpc: "2.0",
      id: 13,
      method: "tools/call",
      params: {
        name: "reconcile_vendor_statement",
        arguments: {
          statementLines: JSON.stringify(JSON.stringify([{ reference: "INV-2026-4", amount: "310.00" }])),
          ledgerLines: JSON.stringify(JSON.stringify([{ reference: "INV-2026-4", amount: "310.00" }])),
        },
      },
    });
    expect(doubleLines.body.error).toBeUndefined();
    expect(doubleLines.body.result.structuredContent.matches).toHaveLength(1);
  });

  it("is prototype-safe against __proto__, constructor, and prototype keys at every nesting level", async () => {
    const rawJson = JSON.stringify({
      jsonrpc: "2.0",
      id: 20,
      method: "tools/call",
      params: {
        name: "reconcile_vendor_statement",
        arguments: JSON.parse(
          '{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}},"payload":{"__proto__":{"polluted":true},"statementLines":[{"__proto__":{"polluted":true},"reference":"INV-SAFE-1","amount":"50.00"}],"ledgerLines":[{"prototype":{"polluted":true},"reference":"INV-SAFE-1","amount":"50.00"}]}}'
        ),
      },
    });

    const res = await callMcpRaw(rawJson);
    expect(res.body.error).toBeUndefined();
    expect(res.body.result.structuredContent.matches).toHaveLength(1);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect((Object.prototype as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("still rejects genuinely empty or unparseable payloads with MCP_PARSE_EMPTY_LINES / PARSE_EMPTY_LINES", async () => {
    const mcpEmpty = await callMcpRaw({
      jsonrpc: "2.0",
      id: 30,
      method: "tools/call",
      params: {
        name: "reconcile_vendor_statement",
        arguments: { statementCsv: "not,a,valid,statement\nfoo,bar,baz,qux" },
      },
    });
    expect(mcpEmpty.body.error).toMatchObject({
      code: -32602,
      data: { repairHint: { rule: "MCP_PARSE_EMPTY_LINES" } },
    });
    expect(mcpEmpty.events.some((e) => e.kind === "friction" && e.rule === "MCP_PARSE_EMPTY_LINES")).toBe(true);

    const restEmpty = await worker.fetch(
      new Request("https://clearrecon.pistacks.com/api/v1/reconcile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ statementCsv: "not,a,valid,statement\nfoo,bar,baz,qux" }),
      }),
      createTestEnv(),
      noopCtx
    );
    expect(restEmpty.status).toBe(400);
    const restBody = (await restEmpty.json()) as any;
    expect(restBody.ok).toBe(false);
    expect(restBody.example).toMatchObject({
      statementLines: [expect.any(Object)],
      ledgerLines: [expect.any(Object)],
    });
  });

  it("rejects oversized POST /mcp payloads (>1.5MB) with HTTP 413", async () => {
    const env = createTestEnv();

    // 1. Oversized Content-Length header
    const headerOversizeRes = await worker.fetch(
      new Request("https://clearrecon.pistacks.com/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Content-Length": "1500001" },
        body: "{}",
      }),
      env,
      noopCtx
    );
    expect(headerOversizeRes.status).toBe(413);
    expect(await headerOversizeRes.json()).toMatchObject({
      jsonrpc: "2.0",
      error: { code: -32600, message: expect.stringContaining("1500000") },
    });

    // 2. Oversized body without Content-Length header
    const hugeBody = JSON.stringify({
      jsonrpc: "2.0",
      id: 99,
      method: "tools/call",
      params: { name: "reconcile_vendor_statement", arguments: { statementRawText: "x".repeat(1_500_100) } },
    });
    const streamOversizeRes = await worker.fetch(
      new Request("https://clearrecon.pistacks.com/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: hugeBody,
      }),
      env,
      noopCtx
    );
    expect(streamOversizeRes.status).toBe(413);
    expect(await streamOversizeRes.json()).toMatchObject({
      jsonrpc: "2.0",
      error: { code: -32600, message: expect.stringContaining("1500000") },
    });
  });
});

import { describe, expect, it } from "vitest";
import {
  CLEARRECON_CANONICAL_ORIGIN,
  CLEARRECON_INDEXNOW_KEY,
  CLEARRECON_SITEMAP_ENTRIES,
} from "../src/distribution";
import { WorkspaceStore } from "../src/do/workspaceStore";
import {
  DEMO_QBO_LEDGER_CSV,
  DEMO_STATEMENT_CSV,
  DEMO_TALLY_LEDGER_CSV,
  DEMO_XERO_LEDGER_CSV,
} from "../src/engine/demo";
import worker from "../src/index";
import { createNodeSqliteStorage } from "./helpers/sqliteMock";

function createTestEnv(polarCheckoutUrl = "https://buy.polar.sh/polar_cl_clearrecon_test") {
  const store = new WorkspaceStore(createNodeSqliteStorage(), 75_000);
  store.initSchema();

  const envObj = {
    AI: { async run() { return { response: "", usage: { total_tokens: 0 } }; } },
    APP_NAME: "ClearRecon",
    PUBLIC_BASE_URL: "https://clearrecon.preps.in",
    PRO_PRICE_MONTHLY_USD: "49",
    DEFAULT_MONTHLY_AI_TOKEN_CAP: "75000",
    POLAR_CHECKOUT_URL: polarCheckoutUrl,
    RECON_WORKSPACE: {
      getByName() {
        return {
          async getStatus(workspaceId: string) {
            return {
              entitlement: store.getEntitlement(workspaceId),
              vendorRules: store.listVendorRules(),
            };
          },
        };
      },
    },
  } as unknown as Env;

  const ctx = {
    waitUntil(p: Promise<unknown>) {
      void p;
    },
    passThroughOnException() {},
  } as unknown as ExecutionContext;

  return { env: envObj, ctx };
}

function extractJsonLd(html: string): any {
  const match = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(html);
  expect(match).not.toBeNull();
  return JSON.parse(match![1]);
}

describe("ClearRecon Streamable HTTP MCP Server, ERP SEO Pages, llms.txt & IndexNow", () => {
  it("renders all high-intent ERP SEO pages (/tally-*, /xero-*, /quickbooks-*, /google-sheets-addon, /pricing) with SoftwareApplication + FAQPage JSON-LD, canonicals & Polar CTAs", async () => {
    const polarUrl = "https://buy.polar.sh/polar_cl_clearrecon_live_test";
    const { env, ctx } = createTestEnv(polarUrl);

    const seoRoutes = [
      { path: "/tally-vendor-reconciliation", presetHref: "/?preset=tally", keyword: "TallyPrime" },
      {
        path: "/xero-supplier-statement-reconciliation",
        presetHref: "/?preset=xero",
        keyword: "ACCPAY",
      },
      {
        path: "/quickbooks-ap-reconciliation",
        presetHref: "/?preset=qbo",
        keyword: "QuickBooks Online",
      },
      {
        path: "/google-sheets-addon",
        presetHref: "/?preset=xero",
        keyword: "spreadsheets.currentonly",
      },
      { path: "/pricing", presetHref: 'href="/"', keyword: "$49" },
    ];

    for (const r of seoRoutes) {
      const res = await worker.fetch(new Request(`https://clearrecon.preps.in${r.path}`), env, ctx);
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toContain("text/html");
      const html = await res.text();

      expect(html).toContain(`<link rel="canonical" href="${CLEARRECON_CANONICAL_ORIGIN}${r.path}">`);
      expect(html).toContain('property="og:title"');
      expect(html).toContain(r.presetHref);
      expect(html).toContain(r.keyword);
      expect(html).toContain(polarUrl);

      const ld = extractJsonLd(html);
      const types = ld["@graph"].map((n: any) => n["@type"]);
      expect(types).toContain("SoftwareApplication");
      expect(types).toContain("FAQPage");
    }

    // Also verify canonicals on /, /privacy, /terms
    for (const legalPath of ["/", "/privacy", "/terms"]) {
      const res = await worker.fetch(
        new Request(`https://clearrecon.preps.in${legalPath}`),
        env,
        ctx
      );
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain(
        `<link rel="canonical" href="${CLEARRECON_CANONICAL_ORIGIN}${legalPath}">`
      );
    }
  });

  it("exposes MCP Registry discovery (GET /.well-known/mcp.json, GET /mcp.json) and GET /mcp info with CORS *", async () => {
    const polarUrl = "https://buy.polar.sh/polar_cl_clearrecon_mcp";
    const { env, ctx } = createTestEnv(polarUrl);

    for (const path of ["/.well-known/mcp.json", "/mcp.json"]) {
      const res = await worker.fetch(new Request(`https://clearrecon.preps.in${path}`), env, ctx);
      expect(res.status).toBe(200);
      expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
      const manifest = (await res.json()) as any;
      expect(manifest.name).toBe("clearrecon");
      expect(manifest.publisher.name).toBe("PiStack");
      expect(manifest.transport.type).toBe("streamable-http");
      expect(manifest.transport.url).toBe("https://clearrecon.preps.in/mcp");
      expect(manifest.authentication.proTier.checkoutUrl).toBe(polarUrl);
      expect(manifest.tools.map((t: any) => t.name)).toEqual([
        "reconcile_vendor_statement",
        "summarize_discrepancies",
      ]);
    }

    const infoRes = await worker.fetch(new Request("https://clearrecon.preps.in/mcp"), env, ctx);
    expect(infoRes.status).toBe(200);
    const infoJson = (await infoRes.json()) as any;
    expect(infoJson.name).toBe("clearrecon-mcp");
    expect(infoJson.tools).toHaveLength(2);
  });

  it("handles POST /mcp JSON-RPC 2.0 initialize, notifications/initialized, ping, and tools/list", async () => {
    const { env, ctx } = createTestEnv();

    const initRes = await worker.fetch(
      new Request("https://clearrecon.preps.in/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      }),
      env,
      ctx
    );
    expect(initRes.status).toBe(200);
    const initJson = (await initRes.json()) as any;
    expect(initJson.result.protocolVersion).toBe("2025-03-26");
    expect(initJson.result.serverInfo.name).toBe("clearrecon-mcp");

    const notifRes = await worker.fetch(
      new Request("https://clearrecon.preps.in/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      }),
      env,
      ctx
    );
    expect(notifRes.status).toBe(202);

    const pingRes = await worker.fetch(
      new Request("https://clearrecon.preps.in/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
      }),
      env,
      ctx
    );
    expect(((await pingRes.json()) as any).result).toEqual({});

    const listRes = await worker.fetch(
      new Request("https://clearrecon.preps.in/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
      }),
      env,
      ctx
    );
    const listJson = (await listRes.json()) as any;
    expect(listJson.result.tools.map((t: any) => t.name)).toEqual([
      "reconcile_vendor_statement",
      "summarize_discrepancies",
    ]);
  });

  it("executes POST /mcp tools/call for reconcile_vendor_statement across TallyPrime, Xero, and QuickBooks Online with $0.00 drift", async () => {
    const { env, ctx } = createTestEnv();

    for (const erpCase of [
      { format: "TALLY", csv: DEMO_TALLY_LEDGER_CSV },
      { format: "XERO", csv: DEMO_XERO_LEDGER_CSV },
      { format: "QUICKBOOKS_ONLINE", csv: DEMO_QBO_LEDGER_CSV },
    ]) {
      const callRes = await worker.fetch(
        new Request("https://clearrecon.preps.in/mcp", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: `recon-${erpCase.format}`,
            method: "tools/call",
            params: {
              name: "reconcile_vendor_statement",
              arguments: {
                vendorName: "DHL Express Global",
                currency: "USD",
                statementCutoffDate: "2026-11-30",
                statementCsv: DEMO_STATEMENT_CSV,
                ledgerCsv: erpCase.csv,
                maxWriteOffCents: 1500,
                cutoffIgnoreDays: 3,
              },
            },
          }),
        }),
        env,
        ctx
      );
      expect(callRes.status).toBe(200);
      const rpc = (await callRes.json()) as any;
      expect(rpc.result.isError).toBe(false);
      const recon = rpc.result.structuredContent;
      expect(recon.detectedLedgerFormat).toBe(erpCase.format);
      expect(recon.balanceProof.isPennyExact).toBe(true);
      expect(recon.balanceProof.unexplainedDiffCents).toBe(0);
      expect(recon.balanceProof.targetGapCents).toBe(258250);
      expect(recon.summary.autoWrittenOffCount).toBe(1);
      expect(recon.summary.cutoffExplainedPaymentsCount).toBe(1);
    }
  });

  it("executes POST /mcp tools/call for summarize_discrepancies and validates JSON-RPC error codes", async () => {
    const { env, ctx } = createTestEnv();

    const sumRes = await worker.fetch(
      new Request("https://clearrecon.preps.in/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "sum-1",
          method: "tools/call",
          params: {
            name: "summarize_discrepancies",
            arguments: {
              vendorName: "DHL Express Global",
              currency: "USD",
              statementCutoffDate: "2026-11-30",
              statementCsv: DEMO_STATEMENT_CSV,
              ledgerCsv: DEMO_TALLY_LEDGER_CSV,
              exportFormat: "TALLY",
            },
          },
        }),
      }),
      env,
      ctx
    );
    expect(sumRes.status).toBe(200);
    const sumJson = (await sumRes.json()) as any;
    expect(sumJson.result.isError).toBe(false);
    const summary = sumJson.result.structuredContent;
    expect(summary.isPennyExact).toBe(true);
    expect(summary.actionBuckets.missingInvoicesToRequestPdf).toHaveLength(2);
    expect(summary.actionBuckets.duplicateChargesToReject).toHaveLength(1);
    expect(summary.actionBuckets.unappliedCreditsToDeduct).toHaveLength(1);
    expect(summary.actionBuckets.paymentsInTransitToConfirm).toHaveLength(1);
    expect(summary.vendorEmailDraft).toContain("INV-00914");
    expect(summary.exportTarget).toBe("TALLY");
    expect(summary.erpAdjustmentCsv).toContain("INV-00914");

    // Invalid JSON -> -32700
    const badJson = await worker.fetch(
      new Request("https://clearrecon.preps.in/mcp", {
        method: "POST",
        body: "{broken",
      }),
      env,
      ctx
    );
    expect(badJson.status).toBe(400);
    expect(((await badJson.json()) as any).error.code).toBe(-32700);

    // Missing params on tools/call -> -32602
    const emptyArgs = await worker.fetch(
      new Request("https://clearrecon.preps.in/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "err-1",
          method: "tools/call",
          params: { name: "reconcile_vendor_statement", arguments: {} },
        }),
      }),
      env,
      ctx
    );
    expect(((await emptyArgs.json()) as any).error.code).toBe(-32602);

    // Unknown tool -> -32601
    const unknownTool = await worker.fetch(
      new Request("https://clearrecon.preps.in/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "err-2",
          method: "tools/call",
          params: { name: "nonexistent_tool", arguments: {} },
        }),
      }),
      env,
      ctx
    );
    expect(((await unknownTool.json()) as any).error.code).toBe(-32601);
  });

  it("serves GET /llms.txt, GET /robots.txt, GET /sitemap.xml (all routes HTTP 200), and IndexNow key verification", async () => {
    const { env, ctx } = createTestEnv();

    const llmsRes = await worker.fetch(new Request("https://clearrecon.preps.in/llms.txt"), env, ctx);
    expect(llmsRes.status).toBe(200);
    expect(llmsRes.headers.get("Access-Control-Allow-Origin")).toBe("*");
    const llmsTxt = await llmsRes.text();
    expect(llmsTxt).toContain("# ClearRecon");
    expect(llmsTxt).toContain("https://clearrecon.preps.in/mcp");
    expect(llmsTxt).toContain("reconcile_vendor_statement");
    expect(llmsTxt).toContain("summarize_discrepancies");

    const robotsRes = await worker.fetch(
      new Request("https://clearrecon.preps.in/robots.txt"),
      env,
      ctx
    );
    expect(robotsRes.status).toBe(200);
    const robotsTxt = await robotsRes.text();
    expect(robotsTxt).toContain("User-agent: OAI-SearchBot");
    expect(robotsTxt).toContain(`Sitemap: ${CLEARRECON_CANONICAL_ORIGIN}/sitemap.xml`);

    const sitemapRes = await worker.fetch(
      new Request("https://clearrecon.preps.in/sitemap.xml"),
      env,
      ctx
    );
    expect(sitemapRes.status).toBe(200);
    expect(sitemapRes.headers.get("Content-Type")).toContain("application/xml");
    const sitemapXml = await sitemapRes.text();

    for (const entry of CLEARRECON_SITEMAP_ENTRIES) {
      expect(sitemapXml).toContain(`<loc>${CLEARRECON_CANONICAL_ORIGIN}${entry.path}</loc>`);
      const routeCheck = await worker.fetch(
        new Request(`https://clearrecon.preps.in${entry.path}`),
        env,
        ctx
      );
      expect(routeCheck.status).toBe(200);
    }

    const indexNowRes = await worker.fetch(
      new Request(`https://clearrecon.preps.in/${CLEARRECON_INDEXNOW_KEY}.txt`),
      env,
      ctx
    );
    expect(indexNowRes.status).toBe(200);
    expect(indexNowRes.headers.get("Content-Type")).toContain("text/plain");
    expect(await indexNowRes.text()).toBe(CLEARRECON_INDEXNOW_KEY);
    expect(CLEARRECON_INDEXNOW_KEY).toMatch(/^[0-9a-f]{32}$/);
  });
});

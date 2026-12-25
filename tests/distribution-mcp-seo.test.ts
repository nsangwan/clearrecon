import registry from "../server.json";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import {
  buildClearReconMcpManifest, buildClearReconMcpServerCard, renderLlmsTxt,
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
import { resultUpgradeScript } from "../src/ui/resultUpgrade";
import { createNodeSqliteStorage } from "./helpers/sqliteMock";

function createTestEnv(polarCheckoutUrl = "https://buy.polar.sh/polar_cl_clearrecon_test") {
  const store = new WorkspaceStore(createNodeSqliteStorage(), 75_000);
  store.initSchema();

  const envObj = {
    AI: { async run() { return { response: "", usage: { total_tokens: 0 } }; } },
    APP_NAME: "ClearRecon",
    PUBLIC_BASE_URL: "https://clearrecon.pistacks.com",
    PRO_PRICE_MONTHLY_USD: "49",
    DEFAULT_MONTHLY_AI_TOKEN_CAP: "75000",
    POLAR_CHECKOUT_URL: polarCheckoutUrl,
    RECON_WORKSPACE: {
      getByName() {
        return {
          consumeStatement: store.checkAndRecordStatementUsage.bind(store),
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
  it("publishes the production MCP Registry entry", () => {
    expect(registry.version).toBe("1.0.2");
    expect(registry.icons).toEqual([
      { src: "https://clearrecon.pistacks.com/icon.svg", mimeType: "image/svg+xml", sizes: ["any"] },
    ]);
    expect(registry.description.length).toBeLessThanOrEqual(100);
    expect(registry.websiteUrl).toBe("https://clearrecon.pistacks.com");
    expect(registry.remotes[0].url).toBe("https://clearrecon.pistacks.com/mcp");
  });

  it.each(["/icon.svg", "/favicon.ico"])("serves the brand SVG at %s", async (path) => {
    const { env, ctx } = createTestEnv();
    const res = await worker.fetch(new Request(registry.websiteUrl + path), env, ctx);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/svg+xml; charset=utf-8");
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=86400");
    expect(await res.text()).toContain('<svg xmlns="http://www.w3.org/2000/svg"');
  });

  it.each(["GET", "HEAD"])("redirects legacy %s requests with the path and query intact", async (method) => {
    const { env, ctx } = createTestEnv();
    const path = "/dispute/a%2Fb?ref=x%20y&ref=z";
    const response = await worker.fetch(new Request("https://clearrecon.preps.in" + path, { method }), env, ctx);
    expect(response.status).toBe(301);
    expect(response.headers.get("Location")).toBe("https://clearrecon.pistacks.com" + path);
    if (method === "HEAD") expect(response.body).toBeNull();
  });

  it.each([
    ["/vendor-statement-reconciliation-tool", "xero", "XERO"],
    ["/zoho-books-vendor-reconciliation", "zoho", "ZOHO_BOOKS"],
    ["/gst-ap-reconciliation-india", "tally", "TALLY"],
  ])("preloads the diagnostic workbench at %s", async (path, preset, format) => {
    const checkout = "https://buy.polar.sh/example";
    const { env, ctx } = createTestEnv(checkout);
    const url = CLEARRECON_CANONICAL_ORIGIN + path;
    const res = await worker.fetch(new Request(url), env, ctx);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain(`rel="canonical" href="${url}"`);
    expect(html).toContain(`href="${CLEARRECON_CANONICAL_ORIGIN}/checkout/pro" data-upgrade-cta="post-recon-result"`);
    expect(html).toContain('id="result-pro" hidden');
    expect(html).toContain("150 monthly PDF");
    const boot = JSON.parse(html.match(/id="clearrecon-bootstrap" type="application\/json">(.*?)<\/script>/)![1]);
    expect(boot.preset).toBe(preset);
    expect(boot.ledgers[preset].format).toBe(format);
    expect(CLEARRECON_SITEMAP_ENTRIES.find(e => e.path === path)?.lastmod).toBe("2026-12-15");
    const llms = await worker.fetch(new Request(CLEARRECON_CANONICAL_ORIGIN + "/llms.txt"), env, ctx);
    expect(await llms.text()).toContain(url);
  });

  it("leaves checkout tracking to the redirect", async () => {
    const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ok: true }) });
    const addEventListener = vi.fn();
    const panel = {
      querySelector: (selector: string) => {
        if (selector === '[data-upgrade-cta="post-recon-result"]' || selector === "[data-upgrade-cta]") {
          return { addEventListener };
        }
        return null;
      },
    };
    runInNewContext(resultUpgradeScript, {
      document: { getElementById: () => panel },
      location: { pathname: "/" },
      fetch,
    });
    expect(addEventListener).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("blocks blank extraction and blank or header-only reconciliation before fetch", async () => {
    const { env, ctx } = createTestEnv();
    const html = await (await worker.fetch(new Request("https://clearrecon.test/"), env, ctx)).text();
    const fetch = vi.fn();
    const elements: Record<string, ReturnType<typeof makeElement>> = {};
    function makeElement() {
      return {
        value: "  ", textContent: "", setAttribute() {}, removeAttribute() {},
        click: async () => {},
        addEventListener(type: string, handler: () => Promise<void>) {
          if (type === "click") this.click = handler;
        },
        querySelector: () => makeElement(),
      };
    }
    const getElementById = (id: string) => elements[id] ??= makeElement();
    getElementById("clearrecon-bootstrap").textContent = "{}";
    runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/)![1], {
      document: { getElementById, querySelectorAll: () => [], addEventListener() {} },
      window: {}, HTMLDialogElement: class {}, localStorage: { getItem: () => "test" },
      location: { search: "" }, URLSearchParams, fetch,
    });
    await elements["btn-run-reconcile"].click();
    expect(elements["status-banner"].textContent).toContain("one-click sample");
    elements["statement-csv-input"].value = DEMO_STATEMENT_CSV;
    elements["ledger-csv-input"].value = "Date,Amount\n  ";
    await elements["btn-run-reconcile"].click();
    await elements["btn-run-extract"].click();
    expect(elements["extract-feedback"].textContent).toContain("one-click sample");
    expect(fetch).not.toHaveBeenCalled();
  });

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
      const res = await worker.fetch(new Request(`https://clearrecon.pistacks.com${r.path}`), env, ctx);
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toContain("text/html");
      const html = await res.text();

      expect(html).toContain(`<link rel="canonical" href="${CLEARRECON_CANONICAL_ORIGIN}${r.path}">`);
      expect(html).toContain('property="og:title"');
      expect(html).toContain(r.presetHref);
      expect(html).toContain(r.keyword);
      expect(html).not.toContain(polarUrl);
      expect(html).toContain(CLEARRECON_CANONICAL_ORIGIN + "/checkout/pro");

      const ld = extractJsonLd(html);
      const types = ld["@graph"].map((n: any) => n["@type"]);
      expect(types).toContain("SoftwareApplication");
      expect(types).toContain("FAQPage");
    }

    // Also verify canonicals on /, /privacy, /terms
    for (const legalPath of ["/", "/privacy", "/terms"]) {
      const res = await worker.fetch(
        new Request(`https://clearrecon.pistacks.com${legalPath}`),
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
      const res = await worker.fetch(new Request(`https://clearrecon.pistacks.com${path}`), env, ctx);
      expect(res.status).toBe(200);
      expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
      const manifest = (await res.json()) as any;
      expect(manifest.name).toBe("clearrecon");
      expect(manifest.version).toBe(registry.version);
      expect(manifest.icons).toEqual(registry.icons);
      expect(manifest.publisher.url).toBe("https://pistacks.com");
      expect(manifest.publisher.supportEmail).toBe("hello@pistacks.com");
      expect(manifest.publisher.name).toBe("PiStack");
      expect(manifest.transport.type).toBe("streamable-http");
      expect(manifest.transport.url).toBe("https://clearrecon.pistacks.com/mcp");
      expect(manifest.authentication.proTier.checkoutUrl).toBe(CLEARRECON_CANONICAL_ORIGIN + "/checkout/pro");
      expect(manifest.tools.map((t: any) => t.name)).toEqual([
        "reconcile_vendor_statement",
        "summarize_discrepancies",
      ]);
    }

    const infoRes = await worker.fetch(new Request("https://clearrecon.pistacks.com/mcp"), env, ctx);
    expect(infoRes.status).toBe(200);
    const infoJson = (await infoRes.json()) as any;
    expect(infoJson.name).toBe("clearrecon-mcp");
    expect(infoJson.version).toBe(registry.version);
    expect(infoJson.tools).toHaveLength(2);
  });

  it.each(["clearrecon.preps.in", "clearrecon.pistacks.com"])("handles POST /mcp on %s", async (host) => {
    const { env, ctx } = createTestEnv();
    const pingRes = await worker.fetch(
      new Request(`https://${host}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
      }),
      env,
      ctx
    );
    expect(pingRes.status).toBe(200);
    expect(((await pingRes.json()) as any).result).toEqual({});
  });

  it("handles POST /mcp JSON-RPC 2.0 initialize, notifications/initialized, and tools/list", async () => {
    const { env, ctx } = createTestEnv();

    const initRes = await worker.fetch(
      new Request("https://clearrecon.pistacks.com/mcp", {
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
    expect(initJson.result.serverInfo.version).toBe(registry.version);
    expect(initJson.result.serverInfo.name).toBe("clearrecon-mcp");

    const notifRes = await worker.fetch(
      new Request("https://clearrecon.pistacks.com/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      }),
      env,
      ctx
    );
    expect(notifRes.status).toBe(202);

    const listRes = await worker.fetch(
      new Request("https://clearrecon.pistacks.com/mcp", {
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
    function checkDescriptions(schema: any) {
      for (const [key, property] of Object.entries<any>(schema.properties ?? {})) {
        expect(property.description, key).toMatch(/\S/);
        checkDescriptions(property);
      }
      if (schema.items) checkDescriptions(schema.items);
    }

    for (const tool of listJson.result.tools) {
      expect(tool.title).toMatch(/\S/);
      expect(tool.annotations).toEqual({
        title: tool.title,
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      });
      expect(tool.inputSchema.properties).toBeDefined();
      checkDescriptions(tool.inputSchema);
    }
  });

  it("executes POST /mcp tools/call for reconcile_vendor_statement across TallyPrime, Xero, and QuickBooks Online with $0.00 drift", async () => {
    const { env, ctx } = createTestEnv();

    for (const erpCase of [
      { format: "TALLY", csv: DEMO_TALLY_LEDGER_CSV },
      { format: "XERO", csv: DEMO_XERO_LEDGER_CSV },
      { format: "QUICKBOOKS_ONLINE", csv: DEMO_QBO_LEDGER_CSV },
    ]) {
      const callRes = await worker.fetch(
        new Request("https://clearrecon.pistacks.com/mcp", {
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
      expect(JSON.parse(rpc.result.content[0].text)).toEqual(recon);
      expect(recon.proUpgrade).toMatchObject({
        plan: "ClearRecon Single-Period Pack ($19 one-time)", proPlan: "ClearRecon Pro ($49/mo)",
        checkoutUrl: CLEARRECON_CANONICAL_ORIGIN + "/checkout/pack19",
        mcpEndpoint: "https://clearrecon.pistacks.com/mcp",
        proDeliverables: expect.arrayContaining([expect.stringContaining("150 monthly PDF")]),
      });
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
      new Request("https://clearrecon.pistacks.com/mcp", {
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
    expect(JSON.parse(sumJson.result.content[0].text)).toEqual(summary);
    expect(summary.proUpgrade.checkoutUrl).toBe(CLEARRECON_CANONICAL_ORIGIN + "/checkout/pack19");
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
      new Request("https://clearrecon.pistacks.com/mcp", {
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
      new Request("https://clearrecon.pistacks.com/mcp", {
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
      new Request("https://clearrecon.pistacks.com/mcp", {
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

    const llmsRes = await worker.fetch(new Request("https://clearrecon.pistacks.com/llms.txt"), env, ctx);
    expect(llmsRes.status).toBe(200);
    expect(llmsRes.headers.get("Access-Control-Allow-Origin")).toBe("*");
    const llmsTxt = await llmsRes.text();
    expect(llmsTxt).toContain("# ClearRecon");
    expect(llmsTxt).toContain("hello@pistacks.com");
    expect(llmsTxt).toContain("https://clearrecon.pistacks.com/mcp");
    expect(llmsTxt).toContain("reconcile_vendor_statement");
    expect(llmsTxt).toContain("summarize_discrepancies");

    const robotsRes = await worker.fetch(
      new Request("https://clearrecon.pistacks.com/robots.txt"),
      env,
      ctx
    );
    expect(robotsRes.status).toBe(200);
    const robotsTxt = await robotsRes.text();
    expect(robotsTxt).toContain("User-agent: OAI-SearchBot");
    expect(robotsTxt).toContain(`Sitemap: ${CLEARRECON_CANONICAL_ORIGIN}/sitemap.xml`);

    const sitemapRes = await worker.fetch(
      new Request("https://clearrecon.pistacks.com/sitemap.xml"),
      env,
      ctx
    );
    expect(sitemapRes.status).toBe(200);
    expect(sitemapRes.headers.get("Content-Type")).toContain("application/xml");
    const sitemapXml = await sitemapRes.text();

    for (const entry of CLEARRECON_SITEMAP_ENTRIES) {
      expect(sitemapXml).toContain(`<loc>${CLEARRECON_CANONICAL_ORIGIN}${entry.path}</loc>`);
      const routeCheck = await worker.fetch(
        new Request(`https://clearrecon.pistacks.com${entry.path}`),
        env,
        ctx
      );
      expect(routeCheck.status).toBe(200);
    }

    const indexNowRes = await worker.fetch(
      new Request(`https://clearrecon.pistacks.com/${CLEARRECON_INDEXNOW_KEY}.txt`),
      env,
      ctx
    );
    expect(indexNowRes.status).toBe(200);
    expect(indexNowRes.headers.get("Content-Type")).toContain("text/plain");
    expect(await indexNowRes.text()).toBe(CLEARRECON_INDEXNOW_KEY);
    expect(CLEARRECON_INDEXNOW_KEY).toMatch(/^[0-9a-f]{32}$/);
  });
});

it("uses the configured Pro price throughout MCP discovery", () => {
  const env = { PRO_PRICE_MONTHLY_USD: "59" } as unknown as Env;
  const manifest = buildClearReconMcpManifest(env);
  const card = buildClearReconMcpServerCard(env);
  expect(manifest.authentication.proTier.priceMonthlyUsd).toBe(59);
  expect(card.pricing.proPlan).toBe("ClearRecon Pro ($59/mo)");
  expect(card._meta.upgrade).toEqual(manifest._meta.upgrade);
  expect(card.tools).toEqual(manifest.tools);
  for (const tool of card.tools) expect(tool.description).toContain(card.pricing.proPlan);
  expect(renderLlmsTxt(env)).toContain(card.pricing.proPlan);
});

import { checkBothSides, ImportError, importHelp } from "./engine/imports";
import { priceFeedback } from "./priceFeedback";
import { runCapture } from "./runEval";
import { MAX_BODY_BYTES, readBoundedBody } from "./requestBody";
import { POLAR_ORG_ID, recoverReceipt, recoverPack19Receipt, receiptKey, POLAR_PRODUCT_ID, POLAR_BENEFIT_ID, getPack19ProductId, checkLicense, polarState } from "./polar";
import { CHECKOUT_URL, PACK19_CHECKOUT_URL, validatePolarCheckoutUrl, getPublicConfig, proUpgrade } from "./pro";
import { handleIntentRequest, handleLeadRequest } from "./conversion";
import { extractUnstructuredStatement, parseLedgerInput } from "./ai/extractor";
import type { LearnedRulePatch } from "./ai/copilot";
import { ReconWorkspaceDO } from "./do/ReconWorkspaceDO";
import {
  buildDisputePacketFromResult,
  generateSecureHexToken,
  type DisputePacket,
  type SupplierResponseNote,
} from "./do/workspaceStore";
import { DEMO_INR_STATEMENT_CSV, DEMO_LEDGERS, DEMO_STATEMENT_CSV, isSampleInput } from "./engine/demo";
import {
  hasReconciliationData,
  normalizeJsonLedgerLines,
  normalizeJsonStatementLines,
  normalizeReconciliationArgs,
  parseExtractStatementBody,
  parseReconcileRequestBody,
  unwrapToolArgs,
  type RawLineInput,
} from "./engine/inputs";
import { parseLedgerCsv, parseStatementCsv } from "./engine/parsers";
import { exportAccountingCsv, reconcileStatementVsLedger } from "./engine/reconcile";
import type {
  ApLedgerLine,
  CsvExportTarget,
  LedgerSourceFormat,
  ReconciliationResult,
  SupplierStatementLine,
} from "./engine/types";
import {
  CLEARRECON_CANONICAL_ORIGIN,
  CLEARRECON_INDEXNOW_KEY,
  buildClearReconMcpManifest,
  buildClearReconMcpServerCard,
  DIAGNOSTICS,
  renderLlmsTxt,
  renderRobotsTxt,
  renderSitemapXml,
} from "./distribution";
import { handleClearReconMcpGetInfo, handleClearReconMcpPost } from "./mcp/server";
import { renderDisputePacketHtml } from "./ui/disputePage";
import {
  renderClearReconPricingPage,
  renderInvoiceFallback,
  renderGoogleSheetsAddonSeoPage,
  renderQuickBooksReconciliationPage,
  renderTallyReconciliationPage,
  renderXeroReconciliationPage,
} from "./ui/seoPages";
import {
  renderPrivacyPage,
  renderSheetsAddonPage,
  renderSupportPage,
  renderTermsPage,
} from "./ui/staticPages";
import { CLEARRECON_ICON_SVG } from "./ui/icon";
import { renderWorkbenchHtml } from "./ui/workbenchPage";
import { verifyWebhookHmac } from "./webhooks/verify";
import { OPS_APP, emitOps, emitRun, synthetic, shouldSkipOpsFetch, type OpsEventPayload, sanitizeOpsMessage } from "./opsTelemetry";

export { ReconWorkspaceDO };

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Workspace-Id, X-PiStack-Sample, X-PiStack-Internal, Authorization, Mcp-Session-Id",
};

function jsonResponse(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...CORS_HEADERS,
      ...(extraHeaders ?? {}),
    },
  });
}

function getOptionalSecret(
  env: Env,
  secretName: "POLAR_WEBHOOK_SECRET" | "DODO_WEBHOOK_SECRET"
): string | undefined {
  const value = Reflect.get(env, secretName);
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function sanitizeWorkspaceId(raw: string | null | undefined): string {
  if (!raw) return generateSecureHexToken("anon", 8);
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64);
  return cleaned.length >= 4 ? cleaned : generateSecureHexToken("anon", 8);
}

class PayloadTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`Request payload exceeds maximum size of ${maxBytes} bytes.`);
    this.name = "PayloadTooLargeError";
  }
}

async function readBoundedText(request: Request, maxBytes = MAX_BODY_BYTES): Promise<string> {
  const result = await readBoundedBody(request, maxBytes);
  if (!result.ok) throw new PayloadTooLargeError(maxBytes);
  return result.text;
}

async function computeStatementFingerprint(
  vendorName: string,
  lines: SupplierStatementLine[]
): Promise<string> {
  const canonical =
    vendorName.trim().toLowerCase() +
    "|" +
    lines
      .map((l) => `${l.date}:${l.normalizedRef}:${l.type}:${l.amountCents}`)
      .sort()
      .join(";");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  return Array.from(new Uint8Array(digest))
    .slice(0, 12)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function extractWorkspaceIdFromWebhookPayload(payload: Record<string, unknown>, provider: "polar" | "dodo"): string | null {
  const candidates: unknown[] = [];
  const data =
    typeof payload.data === "object" && payload.data !== null
      ? (payload.data as Record<string, unknown>)
      : {};
  const metaTop =
    typeof payload.metadata === "object" && payload.metadata !== null
      ? (payload.metadata as Record<string, unknown>)
      : {};
  const metaData =
    typeof data.metadata === "object" && data.metadata !== null
      ? (data.metadata as Record<string, unknown>)
      : {};
  const customFields =
    typeof data.custom_field_data === "object" && data.custom_field_data !== null
      ? (data.custom_field_data as Record<string, unknown>)
      : {};

  candidates.push(
    metaData.workspace_id,
    metaData.workspaceId,
    customFields.workspace_id,
    customFields.workspaceId,
    metaTop.workspace_id,
    metaTop.workspaceId,
    provider === "dodo" ? data.external_customer_id : undefined,
    payload.workspace_id
  );

  for (const c of candidates) {
    if (typeof c === "string" && c.trim().length >= 3) {
      return sanitizeWorkspaceId(c);
    }
  }
  return null;
}

// Checkout links are also published for MCP discovery. Gate only the metric.
function isCheckoutClick(request: Request): boolean {
  const h = request.headers;
  const agent = h.get("user-agent") ?? "";
  return request.method === "GET" &&
    ["same-origin", "same-site", "cross-site"].includes(h.get("sec-fetch-site") ?? "") &&
    h.get("sec-fetch-user") === "?1" &&
    h.get("sec-fetch-mode") === "navigate" &&
    h.get("sec-fetch-dest") === "document" &&
    /^Mozilla\/5\.0 /i.test(agent) &&
    !/bot|crawl|spider|slurp|preview|headless|curl|wget|python|mcpclient|pistackverifier|lighthouse|gtmetrix|facebookexternalhit/i.test(agent) &&
    !["sec-purpose", "purpose", "x-purpose", "x-moz"].some(name => /prefetch|prerender|preview/i.test(h.get(name) ?? "")) &&
    !/(?:^|;\s*)__Host-clearrecon_checkout=1(?:;|$)/.test(h.get("cookie") ?? "") &&
    !shouldSkipOpsFetch(request);
}

const router = {
  async dispatch(request: Request, env: Env, ctx: ExecutionContext, method: string): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;
    function htmlResponse(html: string): Response {
      const beacon = '<script defer src="https://ops.pistacks.com/beacon.js" data-app="clearrecon"></script>';
      const internal = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || synthetic(request);
      if (internal) {
        html = html.replaceAll(CHECKOUT_URL, CHECKOUT_URL + "?internal=1");
        html = html.replaceAll(PACK19_CHECKOUT_URL, PACK19_CHECKOUT_URL + "?internal=1");
      }
      const skip = internal || pathname.startsWith("/dispute/");
      html = html.replace(beacon, skip ? "" : `<script>
        (() => {
          function start() {
            if (document.visibilityState !== 'visible' || document.prerendering) return;
            document.removeEventListener('visibilitychange', start);
            document.removeEventListener('prerenderingchange', start);
            const script = document.createElement('script');
            script.src = 'https://ops.pistacks.com/beacon.js';
            script.dataset.app = 'clearrecon';
            document.head.append(script);
          }
          document.addEventListener('visibilitychange', start);
          document.addEventListener('prerenderingchange', start);
          start();
        })();
      </script>`);
      return new Response(html, {
        headers: { "Referrer-Policy": "no-referrer", "Content-Type": "text/html; charset=utf-8", "X-Content-Type-Options": "nosniff" },
      });
    }

    if (pathname === "/api/webhooks/polar" && method !== "POST" && method !== "OPTIONS") {
      return jsonResponse({ ok: false, error: "Use POST." }, 405, { Allow: "POST" });
    }
    // HEAD is dispatched as GET. Keep API and MCP writes on the original host.
    if (method === "GET" && url.hostname === "clearrecon.preps.in") {
      return Response.redirect(CLEARRECON_CANONICAL_ORIGIN + pathname + url.search, 301);
    }

    if (pathname === "/api/price-feedback") return priceFeedback(request);

    if (method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const publicBaseUrl = (env.PUBLIC_BASE_URL || `${url.protocol}//${url.host}`).replace(
      /\/+$/,
      ""
    );
    const capture = runCapture(request, env, ctx, pathname);
    const report = (event: OpsEventPayload) => emitOps(ctx, request, event);
    const workspaceId = sanitizeWorkspaceId(
      request.headers.get("X-Workspace-Id") || url.searchParams.get("workspaceId")
    );

    const bearer = request.headers.get("authorization")?.match(/^Bearer\s+(\S+)$/i)?.[1];
    const verifyBearer = async () => {
      if (!bearer || bearer.length > 512) return null;
      return checkLicense(env, bearer).catch(() => undefined);
    };

    console.log(
      JSON.stringify({
        message: "incoming_request",
        method: request.method,
        path: pathname,
      })
    );

    try {
      // =====================================================================
      // HTML PAGES: /, SEO ERP Pages, /pricing, /sheets-addon, /privacy, /terms, /support, /dispute/:token
      // =====================================================================
      if (/^\/(?:api\/)?checkout\/pack19\/?$/.test(pathname)) {
        if (method !== "GET") return jsonResponse({ error: "Use GET." }, 405, { Allow: "GET, HEAD" });
        const location = validatePolarCheckoutUrl(Reflect.get(env, "POLAR_PACK19_URL"));
        if (!location) {
          const response = request.headers.get("accept")?.toLowerCase().includes("application/json")
            ? jsonResponse({ error: "Checkout unavailable.", upgrade: proUpgrade(env) }, 503)
            : htmlResponse(renderInvoiceFallback());
          response.headers.set("Cache-Control", "no-store");
          response.headers.set("Vary", "Accept");
          return response;
        }
        const headers = new Headers({ Location: location, "Referrer-Policy": "no-referrer", "Cache-Control": "no-store" });
        if (isCheckoutClick(request)) {
          report({ app: OPS_APP, kind: "funnel", stage: "upgrade_click", route: "/checkout/pack19", context: "pack19" });
          headers.set("Set-Cookie", "__Host-clearrecon_checkout=1; Max-Age=30; Path=/; Secure; HttpOnly; SameSite=Lax");
        }
        return new Response(null, { status: 307, headers });
      }
      if (/^\/(api\/)?checkout(?:\/(?:pro|monthly|pro-monthly|polar))?\/?$/.test(pathname)) {
        if (method !== "GET") return jsonResponse({ error: "Use GET." }, 405, { Allow: "GET, HEAD" });
        const location = validatePolarCheckoutUrl(Reflect.get(env, "POLAR_CHECKOUT_URL"));
        if (!location) {
          const response = request.headers.get("accept")?.toLowerCase().includes("application/json")
            ? jsonResponse({ error: "Checkout unavailable.", upgrade: proUpgrade(env) }, 503)
            : htmlResponse(renderInvoiceFallback());
          response.headers.set("Cache-Control", "no-store");
          response.headers.set("Vary", "Accept");
          return response;
        }
        const headers = new Headers({ Location: location, "Referrer-Policy": "no-referrer", "Cache-Control": "no-store" });
        if (isCheckoutClick(request)) {
          report({ app: OPS_APP, kind: "funnel", stage: "upgrade_click", route: "/checkout/pro", context: "pro" });
          headers.set("Set-Cookie", "__Host-clearrecon_checkout=1; Max-Age=30; Path=/; Secure; HttpOnly; SameSite=Lax");
        }
        return new Response(null, { status: 307, headers });
      }
      const diagnostic = DIAGNOSTICS.find((entry) => entry.path === pathname);
      if (method === "GET" && (pathname === "/" || diagnostic)) {
        return htmlResponse(renderWorkbenchHtml(env, publicBaseUrl, diagnostic));
      }
      if (method === "GET" && pathname === "/tally-vendor-reconciliation") {
        return htmlResponse(renderTallyReconciliationPage(env, publicBaseUrl));
      }
      if (method === "GET" && pathname === "/xero-supplier-statement-reconciliation") {
        return htmlResponse(renderXeroReconciliationPage(env, publicBaseUrl));
      }
      if (method === "GET" && pathname === "/quickbooks-ap-reconciliation") {
        return htmlResponse(renderQuickBooksReconciliationPage(env, publicBaseUrl));
      }
      if (method === "GET" && pathname === "/google-sheets-addon") {
        return htmlResponse(renderGoogleSheetsAddonSeoPage(env, publicBaseUrl));
      }
      if (method === "GET" && pathname === "/pricing") {
        return htmlResponse(renderClearReconPricingPage(env, publicBaseUrl));
      }
      if (method === "GET" && pathname === "/sheets-addon") {
        return htmlResponse(renderSheetsAddonPage(publicBaseUrl));
      }
      if (method === "GET" && pathname === "/privacy") {
        return htmlResponse(renderPrivacyPage());
      }
      if (method === "GET" && pathname === "/terms") {
        return htmlResponse(renderTermsPage());
      }
      if (method === "GET" && pathname === "/support") {
        return htmlResponse(renderSupportPage(publicBaseUrl));
      }

      // =====================================================================
      // MCP SERVER (/mcp, /.well-known/mcp.json), AI-SEARCH (/llms.txt), CRAWLERS & INDEXNOW
      // =====================================================================
      if (method === "GET" && (pathname === "/icon.svg" || pathname === "/favicon.ico")) {
        return new Response(CLEARRECON_ICON_SVG, {
          headers: {
            "Content-Type": "image/svg+xml; charset=utf-8",
            "Cache-Control": "public, max-age=86400",
            "X-Content-Type-Options": "nosniff",
            ...CORS_HEADERS,
          },
        });
      }
      if (pathname === "/mcp") {
        if (method === "GET") {
          return jsonResponse(handleClearReconMcpGetInfo(publicBaseUrl, env));
        }
        if (method === "POST") {
          const mcpOut = await handleClearReconMcpPost(request, env, report, async (input, isDemo) => {
            const license = await verifyBearer();
            if (request.headers.has("authorization") && !license) {
              return { allowed: false, error: license === undefined ? "Polar unavailable." : "Invalid or expired Polar license." };
            }
            const { statementLines, ledgerLines, vendorName } = input;
            const statementFingerprint = await computeStatementFingerprint(vendorName, statementLines.length ? statementLines : ledgerLines);
            return env.RECON_WORKSPACE.getByName("ws:" + workspaceId).consumeStatement({
              workspaceId, statementFingerprint, isDemo, licensed: Boolean(license),
            });
          }, capture);
          if (mcpOut.body === null) {
            return new Response(null, { status: mcpOut.status, headers: CORS_HEADERS });
          }
          return jsonResponse(mcpOut.body, mcpOut.status);
        }
      }
      if (method === "GET" && (pathname === "/.well-known/mcp.json" || pathname === "/mcp.json")) {
        return jsonResponse(buildClearReconMcpManifest(env));
      }
      if (method === "GET" && pathname === "/.well-known/mcp/server-card.json") {
        return jsonResponse(buildClearReconMcpServerCard(env));
      }
      if (method === "GET" && pathname === "/llms.txt") {
        return new Response(renderLlmsTxt(env), {
          status: 200,
          headers: {
            "Content-Type": "text/plain; charset=utf-8",
            "X-Content-Type-Options": "nosniff",
            ...CORS_HEADERS,
          },
        });
      }
      if (method === "GET" && pathname === "/robots.txt") {
        return new Response(renderRobotsTxt(), {
          status: 200,
          headers: {
            "Content-Type": "text/plain; charset=utf-8",
            "X-Content-Type-Options": "nosniff",
          },
        });
      }
      if (method === "GET" && pathname === "/sitemap.xml") {
        return new Response(renderSitemapXml(), {
          status: 200,
          headers: {
            "Content-Type": "application/xml; charset=utf-8",
            "X-Content-Type-Options": "nosniff",
          },
        });
      }
      if (method === "GET" && pathname === `/${CLEARRECON_INDEXNOW_KEY}.txt`) {
        return new Response(CLEARRECON_INDEXNOW_KEY, {
          status: 200,
          headers: {
            "Content-Type": "text/plain; charset=utf-8",
            "X-Content-Type-Options": "nosniff",
          },
        });
      }

      const disputeViewMatch = pathname.match(/^\/dispute\/([a-zA-Z0-9_-]{6,80})$/);
      if (method === "GET" && disputeViewMatch) {
        const shareToken = disputeViewMatch[1];
        const disputeStub = env.RECON_WORKSPACE.getByName(`dispute:${shareToken}`);
        const packet = await disputeStub.getDisputePacket(shareToken);
        if (!packet) {
          return jsonResponse(
            {
              ok: false,
              error:
                "Dispute packet not found or expired. Ask the Accounts Payable sender for an updated ClearRecon packet link.",
            },
            404
          );
        }
        const wantsJson =
          url.searchParams.get("format") === "json" ||
          (request.headers.get("Accept") || "").includes("application/json");
        if (wantsJson) {
          return jsonResponse({ ok: true, packet });
        }
        return htmlResponse(renderDisputePacketHtml(packet, publicBaseUrl));
      }

      // =====================================================================
      // HEALTH & WORKSPACE STATUS API
      // =====================================================================
      if (method === "GET" && (pathname === "/api/health" || pathname === "/health")) {
        return jsonResponse({
          ok: true,
          service: env.APP_NAME || "ClearRecon",
          engine: "5-pass-deterministic-integer-cents",
          timestamp: new Date().toISOString(),
        });
      }

      if (pathname === "/api/v1/config") {
        if (method !== "GET") {
          return jsonResponse({ ok: false, error: "Use GET for /api/v1/config." }, 405, {
            "Cache-Control": "no-store",
          });
        }
        return jsonResponse(getPublicConfig(env), 200, { "Cache-Control": "no-store" });
      }

      if (pathname === "/api/v1/intent") {
        return handleIntentRequest(request, env, ctx, CORS_HEADERS);
      }

      if (pathname === "/api/v1/lead") {
        return handleLeadRequest(request, env, ctx, CORS_HEADERS);
      }

      if (method === "GET" && pathname === "/api/v1/workspace") {
        const wsStub = env.RECON_WORKSPACE.getByName(`ws:${workspaceId}`);
        const status = await wsStub.getStatus(workspaceId);
        return jsonResponse({ ok: true, workspaceId, ...status });
      }

      if (pathname === "/api/v1/entitlement") {
        if (method !== "POST") return jsonResponse({ error: "Use POST." }, 405, { Allow: "POST" });
        const license = await verifyBearer();
        if (!license) return jsonResponse({ ok: false }, license === undefined ? 503 : 401);
        return jsonResponse({ ok: true, plan: "PRO", expiresAt: new Date(license.expires).toISOString() }, 200,
          { "Cache-Control": "no-store" });
      }

      if (method === "POST" && pathname === "/api/v1/billing/activate-license") {
        let body: { licenseKey?: unknown; receiptId?: unknown; email?: unknown };
        try {
          body = JSON.parse(await readBoundedText(request, 4096));
        } catch {
          return jsonResponse({ ok: false, error: "Invalid license request." }, 400);
        }
        const key = typeof body?.licenseKey === "string" ? body.licenseKey.trim() : "";
        if (env.INTENT_LIMIT && !(await env.INTENT_LIMIT.limit({
          key: "activation:" + (request.headers.get("CF-Connecting-IP") ?? "unknown")
        })).success) return jsonResponse({ ok: false, error: "Try again in a minute." }, 429);
        const valid = await (key ? checkLicense(env, key) : recoverReceipt(env, body?.receiptId, body?.email))
          .catch(() => undefined);
        if (valid === undefined) {
          return jsonResponse({ ok: false, error: "Polar is unavailable. Try again shortly." }, 503);
        }
        if (!valid) {
          if (!key) {
            const pack = await recoverPack19Receipt(env, body?.receiptId, body?.email).catch(() => null);
            if (pack) {
              const wsStub = env.RECON_WORKSPACE.getByName(`ws:${workspaceId}`);
              await wsStub.grantPackCredit({
                orderKey: pack.orderKey,
                customerId: pack.customerId,
                grantedAt: pack.credit.grantedAt,
                boundFingerprint: pack.credit.boundFingerprint,
                redeemedAt: pack.credit.redeemedAt,
                revokedAt: pack.credit.revokedAt,
                sessionId: pack.credit.sessionId,
              });
              const status = await wsStub.getStatus(workspaceId);
              return jsonResponse({
                ok: true,
                workspaceId,
                plan: status.entitlement.plan === "PRO" ? "pro" : "pack19",
                packCreditsRemaining: status.entitlement.packCreditsRemaining,
                orderKey: pack.orderKey,
              });
            }
          }
          return jsonResponse(
            {
              ok: false,
              error: key ? "Invalid or expired ClearRecon Pro license key." :
                "Payment not verified. Check your receipt ID and email, retry shortly or use your Polar license key.",
              upgrade: proUpgrade(env),
              checkoutUrl: CHECKOUT_URL,
              pack19CheckoutUrl: PACK19_CHECKOUT_URL,
            },
            402
          );
        }

        const wsStub = env.RECON_WORKSPACE.getByName(`ws:${workspaceId}`);
        const activated = await wsStub.applyBillingWebhook({
          polar: valid,
          provider: "polar",
          eventId: `license:${crypto.randomUUID()}`,
          eventType: "license_key.granted",
          workspaceId,
        });
        if (activated.entitlement.plan !== "PRO") return jsonResponse({ ok: false, checkoutUrl: CHECKOUT_URL, upgrade: proUpgrade(env) }, 402);
        return jsonResponse({ ok: true, workspaceId, plan: "pro" });
      }

      // =====================================================================
      // POST /api/v1/extract-statement (Unstructured PDF / OCR / Email Text)
      // =====================================================================
      if (method === "POST" && pathname === "/api/v1/extract-statement") {
        const rawBody = await readBoundedText(request);
        const contentType = request.headers.get("content-type") || "";
        const parsedExtract = parseExtractStatementBody(rawBody, contentType);
        if (!parsedExtract.ok || !parsedExtract.rawText.trim()) {
          const example = { rawText: "2026-03-31 INV-1001 1250.00", defaultCurrency: "USD" };
          const upgrade = proUpgrade(env);
          const repairHint = {
            rule: "MISSING_RAW_TEXT",
            acceptedFields: ["rawText", "raw_text", "text", "statementText", "statement", "content", "body", "csv", "csvText", "lines", "rows", "transactions", "input", "data", "payload"],
            missingOrInvalidFields: ["rawText"],
            recommendedAction: "Send nonempty statement text in rawText or directly as text/plain. For rows, transactions or lines use an array of text lines. Send structured rows to /api/v1/reconcile.",
            minimalExample: example,
            polarCheckoutUrl: upgrade.polarCheckoutUrl, monthlyUsd: upgrade.monthlyUsd,
            checkoutUrl: upgrade.checkoutUrl,
            wiseB2bInvoiceUrl: upgrade.wiseB2bInvoiceUrl,
            wiseB2bInvoiceEndpoint: upgrade.wiseB2bInvoiceEndpoint,
          };
          return jsonResponse(
            {
              ok: false,
              error: parsedExtract.ok ? `Missing rawText. ${repairHint.recommendedAction} Example: ${JSON.stringify(example)}` : parsedExtract.error,
              example,
              repairHint,
              proUpgrade: upgrade,
            },
            400
          );
        }

        const { rawText, defaultCurrency } = parsedExtract;
        const wsStub = env.RECON_WORKSPACE.getByName(`ws:${workspaceId}`);
        const budget = await wsStub.checkAiBudget(workspaceId, 1500);

        const extracted = await extractUnstructuredStatement({
          rawText,
          defaultCurrency,
          ai: env.AI,
          allowAi: budget.allowed,
        });

        const entitlement =
          extracted.tokensUsed > 0
            ? await wsStub.recordAiUsage(workspaceId, extracted.tokensUsed)
            : budget.entitlement;

        const verified = extracted.lines.length > 0 && extracted.balanceEquationVerified;
        if (!verified) {
          emitOps(ctx, request, {
            app: OPS_APP,
            kind: "friction",
            route: pathname,
            category: "verifier_fail",
            rule: extracted.lines.length === 0 ? "EXTRACT_ZERO_LINES" : "EXTRACT_BALANCE_MISMATCH",
            message: sanitizeOpsMessage(
              `Extracted ${extracted.lines.length} line(s) via ${extracted.extractionMethod}; balanceEquationVerified=${extracted.balanceEquationVerified}`
            ),
          });
        }

        const response = jsonResponse({ ok: true, workspaceId, extracted, entitlement });
        const sample = isSampleInput({ statementRawText: rawText, isSample: parsedExtract.isSample });
        emitRun(report, request, pathname, sample, verified);
        if (!sample) capture({ rawText, defaultCurrency }, extracted, extracted.warnings,
          verified ? [] : [extracted.lines.length ? "EXTRACT_BALANCE_MISMATCH" : "EXTRACT_ZERO_LINES"]);
        if (!extracted.lines.length) throw new ImportError(importHelp);
        return response;
      }

      // =====================================================================
      // POST /api/v1/reconcile (5-Pass Deterministic Matcher + DO Persistence)
      // =====================================================================
      if (method === "POST" && pathname === "/api/v1/reconcile") {
        const rawBody = await readBoundedText(request);
        const contentType = (request.headers.get("content-type") || "").toLowerCase();
        const reconcileExample = {
          isSample: true,
          statementLines: [{ reference: "INV-1001", amount: "1250.00" }],
          ledgerLines: [{ reference: "INV-1001", amount: "1250.00" }],
        };
        function invalidReconciliation(error: string) {
          const upgrade = proUpgrade(env);
          return jsonResponse({
            ok: false, error, example: reconcileExample, proUpgrade: upgrade,
            repairHint: {
              rule: "INVALID_RECONCILIATION_INPUT", recommendedAction: importHelp, minimalExample: reconcileExample,
              polarCheckoutUrl: upgrade.polarCheckoutUrl, monthlyUsd: upgrade.monthlyUsd,
              checkoutUrl: upgrade.checkoutUrl, wiseB2bInvoiceUrl: upgrade.wiseB2bInvoiceUrl,
              wiseB2bInvoiceEndpoint: upgrade.wiseB2bInvoiceEndpoint,
            },
          }, 400);
        }
        const parsedReq = parseReconcileRequestBody(rawBody, contentType);
        if (!parsedReq.ok) {
          return invalidReconciliation(parsedReq.error);
        }
        let normalized;
        try {
          normalized = normalizeReconciliationArgs(unwrapToolArgs(parsedReq.rawObj));
        } catch {
          return invalidReconciliation("Invalid JSON or reconciliation rows. Supply statement and ledger rows with a reference and nonzero amount.");
        }
        const body = normalized as {
          vendorName?: unknown;
          currency?: unknown;
          statementCutoffDate?: unknown;
          forceLedgerFormat?: LedgerSourceFormat;
          statementCsv?: unknown;
          ledgerCsv?: unknown;
          statementRawText?: unknown;
          statementLines?: RawLineInput[];
          ledgerLines?: RawLineInput[];
          statementOpeningCents?: unknown;
          ledgerOpeningCents?: unknown;
          sessionId?: unknown;
          isDemo?: unknown;
        };

        const currency =
          typeof body.currency === "string" && body.currency.trim()
            ? body.currency.trim().toUpperCase()
            : "USD";
        let statementLines: SupplierStatementLine[] = [];
        let ledgerLines: ApLedgerLine[] = [];
        const hasExplicitStmtOpening =
          typeof body.statementOpeningCents === "number" && Number.isFinite(body.statementOpeningCents);
        const hasExplicitLedOpening =
          typeof body.ledgerOpeningCents === "number" && Number.isFinite(body.ledgerOpeningCents);
        let statementOpeningCents = hasExplicitStmtOpening ? Math.trunc(body.statementOpeningCents as number) : 0;
        let ledgerOpeningCents = hasExplicitLedOpening ? Math.trunc(body.ledgerOpeningCents as number) : 0;
        const forceLedgerFormat =
          typeof body.forceLedgerFormat === "string"
            ? (body.forceLedgerFormat as LedgerSourceFormat)
            : undefined;
        let detectedLedgerFormat: LedgerSourceFormat = forceLedgerFormat ?? "GENERIC_CSV";
        const warnings: string[] = [];

        try {
          if (Array.isArray(body.statementLines) && body.statementLines.length > 0) {
            statementLines = normalizeJsonStatementLines(body.statementLines, currency);
          } else if (typeof body.statementCsv === "string" && body.statementCsv.trim() !== "") {
            const parsedStmt = parseStatementCsv(body.statementCsv, currency);
            statementLines = parsedStmt.lines;
            if (!hasExplicitStmtOpening) {
              statementOpeningCents = parsedStmt.openingBalanceCents;
            }
            warnings.push(...parsedStmt.warnings);
            // Fallback to unstructured extractor if raw text was pasted into CSV field
            if (statementLines.length === 0) {
              const wsStubForAi = env.RECON_WORKSPACE.getByName(`ws:${workspaceId}`);
              const budget = await wsStubForAi.checkAiBudget(workspaceId, 1500);
              const ext = await extractUnstructuredStatement({
                rawText: body.statementCsv,
                defaultCurrency: currency,
                ai: env.AI,
                allowAi: budget.allowed,
              });
              statementLines = ext.lines;
              if (!hasExplicitStmtOpening) {
                statementOpeningCents = ext.openingBalanceCents;
              }
              if (ext.tokensUsed > 0) {
                ctx.waitUntil(wsStubForAi.recordAiUsage(workspaceId, ext.tokensUsed));
              }
            }
          } else if (
            typeof body.statementRawText === "string" &&
            body.statementRawText.trim() !== ""
          ) {
            const wsStubForAi = env.RECON_WORKSPACE.getByName(`ws:${workspaceId}`);
            const budget = await wsStubForAi.checkAiBudget(workspaceId, 1500);
            const ext = await extractUnstructuredStatement({
              rawText: body.statementRawText,
              defaultCurrency: currency,
              ai: env.AI,
              allowAi: budget.allowed,
            });
            statementLines = ext.lines;
            if (!hasExplicitStmtOpening) {
              statementOpeningCents = ext.openingBalanceCents;
            }
            if (ext.tokensUsed > 0) {
              ctx.waitUntil(wsStubForAi.recordAiUsage(workspaceId, ext.tokensUsed));
            }
          }

          if (Array.isArray(body.ledgerLines) && body.ledgerLines.length > 0) {
            ledgerLines = normalizeJsonLedgerLines(body.ledgerLines, currency);
          } else if (typeof body.ledgerCsv === "string" && body.ledgerCsv.trim() !== "") {
            const parsedLed = parseLedgerInput(body.ledgerCsv, forceLedgerFormat, currency);
            ledgerLines = parsedLed.lines;
            detectedLedgerFormat = parsedLed.format;
            if (!hasExplicitLedOpening) {
              ledgerOpeningCents = parsedLed.openingBalanceCents;
            }
            warnings.push(...parsedLed.warnings);
          }
          checkBothSides(body, statementLines.length, ledgerLines.length);
        } catch (error) {
          if (error instanceof ImportError) throw error;
          return invalidReconciliation("Invalid reconciliation row data. Ensure each row has a valid decimal amount, amountCents, or debit/credit value.");
        }

        if (statementLines.length === 0 && ledgerLines.length === 0) {
          if (hasReconciliationData(normalized)) emitOps(ctx, request, {
            app: OPS_APP,
            kind: "friction",
            route: pathname,
            category: "verifier_fail",
            rule: "PARSE_EMPTY_LINES",
            message: "No valid statement or AP ledger lines parsed.",
          });
          return invalidReconciliation('No valid supplier statement or AP ledger lines were provided. Paste CSV/TSV data or provide statementLines and ledgerLines arrays. Example: {"isSample":true,"statementLines":[{"reference":"INV-1001","amount":"1250.00"}],"ledgerLines":[{"reference":"INV-1001","amount":"1250.00"}]}');
        }

        const vendorName =
          (typeof body.vendorName === "string" && body.vendorName.trim()) ||
          ledgerLines.find((l) => l.vendorName)?.vendorName ||
          "Supplier";
        const isBuiltInDemo =
          body.isDemo === true &&
          !body.statementLines?.length && !body.ledgerLines?.length &&
          typeof body.ledgerCsv === "string" &&
          Object.values(DEMO_LEDGERS).some(({ csv }) => csv === (body.ledgerCsv as string).trim()) &&
          typeof body.statementCsv === "string" &&
          body.statementCsv.trim() === (currency === "INR" ? DEMO_INR_STATEMENT_CSV : DEMO_STATEMENT_CSV);

        const license = await verifyBearer();
        if (request.headers.has("authorization") && !license) {
          return jsonResponse({ ok: false, error: license === undefined ? "Polar unavailable." : "Invalid Polar license." },
            license === undefined ? 503 : 401);
        }
        const fingerprint = await computeStatementFingerprint(vendorName, statementLines.length ? statementLines : ledgerLines);
        const wsStub = env.RECON_WORKSPACE.getByName(`ws:${workspaceId}`);
        const rpcRes = await wsStub.runReconciliation({
          workspaceId,
          sessionId: typeof body.sessionId === "string" ? body.sessionId : undefined,
          vendorName,
          currency: typeof body.currency === "string" && body.currency.trim()
            ? currency : statementLines[0]?.currency ?? ledgerLines[0]?.currency ?? currency,
          statementCutoffDate:
            typeof body.statementCutoffDate === "string" ? body.statementCutoffDate : undefined,
          statementOpeningCents,
          ledgerOpeningCents,
          detectedLedgerFormat,
          statementLines,
          ledgerLines,
          statementFingerprint: fingerprint,
          licensed: Boolean(license),
          isDemo: isBuiltInDemo,
          warnings,
        });

        if (!rpcRes.ok) {
          return jsonResponse(
            {
              ok: false,
              code: rpcRes.code,
              message: rpcRes.message,
              entitlement: rpcRes.entitlement,
              checkoutUrl: CHECKOUT_URL,
              pack19CheckoutUrl: PACK19_CHECKOUT_URL,
              upgrade: proUpgrade(env, publicBaseUrl),
            },
            402
          );
        }

        if (
          !rpcRes.result.balanceProof.isPennyExact ||
          (!isBuiltInDemo && (rpcRes.result.unmatched.length > 0 || warnings.length > 0))
        ) {
          const firstRule = !rpcRes.result.balanceProof.isPennyExact
            ? "BALANCE_PROOF_DRIFT"
            : rpcRes.result.unmatched[0]?.kind || "CSV_PARSE_WARNING";
          emitOps(ctx, request, {
            app: OPS_APP,
            kind: "friction",
            route: pathname,
            category: "verifier_fail",
            rule: firstRule,
            message: sanitizeOpsMessage(
              `${rpcRes.result.unmatched.length} unmatched item(s), ${warnings.length} parse warning(s), isPennyExact=${rpcRes.result.balanceProof.isPennyExact}`
            ),
          });
        }

        const response = jsonResponse({
          ok: true,
          workspaceId,
          sessionId: rpcRes.sessionId,
          result: rpcRes.result,
          entitlement: rpcRes.entitlement,
          vendorRules: rpcRes.vendorRules,
        });
        // Sample headers affect analytics only, never workspace entitlements.
        const sample = isBuiltInDemo || isSampleInput(body);
        emitRun(report, request, pathname, sample, true);
        if (!sample && body.isDemo !== true) capture(body, rpcRes.result, rpcRes.result.warnings);
        return response;
      }

      // =====================================================================
      // POST /api/v1/chat (Interactive Exception Co-Pilot & Learned Vendor Rules)
      // =====================================================================
      if (method === "POST" && pathname === "/api/v1/chat") {
        const rawBody = await readBoundedText(request);
        const body = JSON.parse(rawBody || "{}") as {
          sessionId?: string;
          message?: string;
        };
        if (!body.sessionId || !body.message?.trim()) {
          return jsonResponse(
            {
              ok: false,
              error:
                "Provide both sessionId and message so the Co-Pilot can inspect your active reconciliation or persist a learned vendor rule.",
            },
            400
          );
        }

        const wsStub = env.RECON_WORKSPACE.getByName(`ws:${workspaceId}`);
        const chatRes = await wsStub.chatAndSteer({
          workspaceId,
          sessionId: body.sessionId,
          message: body.message,
        });

        return jsonResponse({ workspaceId, ...chatRes }, chatRes.ok ? 200 : 404);
      }

      // =====================================================================
      // POST /api/v1/rules & DELETE /api/v1/rules/:id
      // =====================================================================
      if (method === "POST" && pathname === "/api/v1/rules") {
        const rawBody = await readBoundedText(request);
        const body = JSON.parse(rawBody || "{}") as LearnedRulePatch & { sessionId?: string };
        if (!body.vendorName?.trim()) {
          return jsonResponse({ ok: false, error: "vendorName is required to save a vendor rule." }, 400);
        }
        const wsStub = env.RECON_WORKSPACE.getByName(`ws:${workspaceId}`);
        const saved = await wsStub.upsertRuleAndRerun(workspaceId, body, body.sessionId);
        return jsonResponse({ ok: true, workspaceId, ...saved });
      }

      const deleteRuleMatch = pathname.match(/^\/api\/v1\/rules\/([a-zA-Z0-9_-]+)$/);
      if (method === "DELETE" && deleteRuleMatch) {
        const wsStub = env.RECON_WORKSPACE.getByName(`ws:${workspaceId}`);
        const afterDelete = await wsStub.deleteRule(workspaceId, deleteRuleMatch[1]);
        return jsonResponse({ ok: true, workspaceId, ...afterDelete });
      }

      // =====================================================================
      // POST /api/v1/disputes & POST /api/v1/disputes/:token/respond
      // =====================================================================
      if (method === "POST" && pathname === "/api/v1/disputes") {
        const rawBody = await readBoundedText(request);
        const body = JSON.parse(rawBody || "{}") as {
          sessionId?: string;
          companyName?: string;
          contactEmail?: string;
          result?: ReconciliationResult;
          vendorName?: string;
          currency?: string;
          statementCsv?: string;
          ledgerCsv?: string;
        };

        const wsStub = env.RECON_WORKSPACE.getByName(`ws:${workspaceId}`);
        let directResult = body.result;
        let reconciledInput = false;

        // Allow 1-call dispute creation directly from statementCsv + ledgerCsv as well as sessionId
        if (!directResult && !body.sessionId && body.statementCsv && body.ledgerCsv) {
          const ccy = (body.currency || "USD").toUpperCase();
          const sParsed = parseStatementCsv(body.statementCsv, ccy);
          const lParsed = parseLedgerCsv(body.ledgerCsv, undefined, ccy);
          reconciledInput = sParsed.lines.length + lParsed.lines.length > 0;
          directResult = reconcileStatementVsLedger({
            vendorName: body.vendorName || "Supplier",
            currency: ccy,
            detectedLedgerFormat: lParsed.format,
            statementOpeningCents: sParsed.openingBalanceCents,
            ledgerOpeningCents: lParsed.openingBalanceCents,
            statementLines: sParsed.lines,
            ledgerLines: lParsed.lines,
          });
        }

        const shareToken = generateSecureHexToken("cr", 14);
        let packet: DisputePacket | null = await wsStub.createDisputeFromSession({
          shareToken,
          workspaceId,
          sessionId: body.sessionId,
          companyName: body.companyName || "Accounts Payable Team",
          contactEmail: body.contactEmail,
          directResult,
        });

        if (!packet && directResult) {
          packet = buildDisputePacketFromResult({
            shareToken,
            workspaceId,
            companyName: body.companyName || "Accounts Payable Team",
            contactEmail: body.contactEmail,
            result: directResult,
          });
        }

        if (!packet) {
          return jsonResponse(
            {
              ok: false,
              error:
                "Could not locate reconciliation session to build dispute packet. Pass a valid sessionId, result object, or statementCsv + ledgerCsv.",
            },
            404
          );
        }

        // Persist in dedicated dispute:<shareToken> DO atom so public GET /dispute/:shareToken routes in O(1)
        const disputeStub = env.RECON_WORKSPACE.getByName(`dispute:${shareToken}`);
        await disputeStub.saveDisputePacket(packet);

        const shareUrl = `${publicBaseUrl}/dispute/${shareToken}`;
        const response = jsonResponse({ ok: true, shareToken, shareUrl, packet });
        if (reconciledInput && directResult) {
          const sample = isSampleInput(body);
          emitRun(report, request, pathname, sample, true);
          const { statementCsv, ledgerCsv, vendorName, currency } = body;
          if (!sample) capture({ statementCsv, ledgerCsv, vendorName, currency }, directResult, directResult.warnings);
        }
        return response;
      }

      const respondMatch = pathname.match(/^\/api\/v1\/disputes\/([a-zA-Z0-9_-]{6,80})\/respond$/);
      if (method === "POST" && respondMatch) {
        const shareToken = respondMatch[1];
        const rawBody = await readBoundedText(request, 64_000);
        const body = JSON.parse(rawBody || "{}") as {
          authorName?: string;
          statusTag?: SupplierResponseNote["statusTag"];
          message?: string;
        };
        if (!body.message || !body.message.trim()) {
          return jsonResponse(
            {
              ok: false,
              error: "Supplier response message cannot be empty.",
            },
            400
          );
        }
        const allowedTags: SupplierResponseNote["statusTag"][] = [
          "PDF_SENT",
          "CREDIT_ISSUED",
          "PAYMENT_LOCATED",
          "GENERAL_NOTE",
        ];
        const statusTag = allowedTags.includes(body.statusTag as SupplierResponseNote["statusTag"])
          ? (body.statusTag as SupplierResponseNote["statusTag"])
          : "GENERAL_NOTE";

        const disputeStub = env.RECON_WORKSPACE.getByName(`dispute:${shareToken}`);
        const updated = await disputeStub.addSupplierResponse(shareToken, {
          authorName: body.authorName || "Supplier AR Desk",
          statusTag,
          message: body.message,
        });
        if (!updated) {
          return jsonResponse({ ok: false, error: "Dispute packet not found." }, 404);
        }
        return jsonResponse({ ok: true, packet: updated });
      }

      // =====================================================================
      // POST /api/v1/export-csv (Xero / QuickBooks Online / Tally Adjustments)
      // =====================================================================
      if (method === "POST" && pathname === "/api/v1/export-csv") {
        const wsStub = env.RECON_WORKSPACE.getByName(`ws:${workspaceId}`);
        const rawBody = await readBoundedText(request);
        const body = JSON.parse(rawBody || "{}") as {
          sessionId?: string;
          target?: CsvExportTarget;
          result?: ReconciliationResult;
        };
        const target: CsvExportTarget =
          body.target === "QUICKBOOKS_ONLINE" || body.target === "TALLY" ? body.target : "XERO";

        let redeemedCredit = false;
        if (request.headers.has("authorization")) {
          const license = await verifyBearer();
          if (!license) return jsonResponse({ ok: false, error: "Could not validate Polar license." },
            license === undefined ? 503 : 401);
        } else if ((await wsStub.getStatus(workspaceId)).entitlement.plan !== "PRO") {
          const creditSessionKey =
            typeof body.sessionId === "string" && body.sessionId.trim()
              ? body.sessionId.trim()
              : "inline:" + (await computeStatementFingerprint(
                  body.result?.vendorName || "Supplier",
                  body.result?.unmatched?.map((u) => u.line) ?? []
                ));
          const redemption = await wsStub.redeemExportCredit(workspaceId, creditSessionKey);
          if (!redemption.allowed) {
            return jsonResponse({
              ok: false,
              error: "ERP CSV export requires a $19 One-Time Pack credit or ClearRecon Pro ($49/month).",
              checkoutUrl: CHECKOUT_URL,
              pack19CheckoutUrl: PACK19_CHECKOUT_URL,
              upgrade: proUpgrade(env),
            }, 402);
          }
          redeemedCredit = !redemption.alreadyRedeemedForSession;
        }

        let result = body.result;
        if (!result && body.sessionId) {
          const sess = await wsStub.getSession(body.sessionId);
          result = sess?.result;
        }
        if (!result) {
          return jsonResponse(
            {
              ok: false,
              error: "Reconciliation session not found for CSV export.",
            },
            404
          );
        }

        const csv = exportAccountingCsv(result, target);
        return new Response(csv, {
          status: 200,
          headers: {
            "Content-Type": "text/csv; charset=utf-8",
            "Content-Disposition": `attachment; filename="clearrecon-${target.toLowerCase()}-adjustments.csv"`,
            ...(redeemedCredit ? { "X-ClearRecon-Credit-Redeemed": "1" } : {}),
            ...CORS_HEADERS,
          },
        });
      }

      // =====================================================================
      // BILLING WEBHOOKS: /api/webhooks/polar & /api/webhooks/dodo
      // =====================================================================
      if (
        method === "POST" &&
        (pathname === "/api/webhooks/polar" || pathname === "/api/webhooks/dodo")
      ) {
        const provider = pathname.endsWith("/polar") ? "polar" : "dodo";
        const secretName =
          provider === "polar" ? "POLAR_WEBHOOK_SECRET" : "DODO_WEBHOOK_SECRET";
        const secret = getOptionalSecret(env, secretName);

        const rawBody = await readBoundedText(request, provider === "polar" ? 256 * 1024 : 256_000);
        if (provider === "polar" && !["webhook-signature", "svix-signature"]
          .some(name => request.headers.get(name))) {
          return jsonResponse({ ok: false, error: "Missing webhook signature." }, 401);
        }
        if (!secret) {
          return jsonResponse(
            {
              ok: false,
              error: `${secretName} is not configured on this Worker.`,
            },
            503
          );
        }

        const verification = await verifyWebhookHmac({
          provider,
          headers: request.headers,
          rawBody,
          secret,
        });

        if (!verification.valid) {
          console.error(
            JSON.stringify({
              message: "webhook_hmac_rejected",
              provider,
              reason: verification.reason,
            })
          );
          return jsonResponse(
            {
              ok: false,
              error: verification.reason || "Invalid webhook HMAC signature.",
            },
            401
          );
        }

        let payload: Record<string, unknown>;
        try {
          payload = JSON.parse(rawBody);
          if (!payload || typeof payload !== "object") throw new Error();
        } catch {
          return jsonResponse({ error: "Invalid webhook body." }, 400);
        }
        const data = (payload.data ?? {}) as Record<string, unknown>;
        const eventType = String(payload.type ?? payload.event_type ?? "");
        const customer = data.customer as { id?: unknown; email?: unknown; organization_id?: unknown } | undefined;
        const identity = data.customer_id ?? customer?.id;
        const customerId = typeof identity === "string" && identity ? identity : undefined;
        const target = extractWorkspaceIdFromWebhookPayload(payload, provider);
        const event = { provider, eventType, eventId: verification.eventId, customerId } as const;
        let applied;
        if (provider === "polar") {
          const product = data.product as { id?: unknown; organization_id?: unknown } | undefined;
          const benefit = data.benefit as typeof product;
          const subscription = data.subscription as {
            product_id?: unknown; customer_id?: unknown; product?: typeof product; organization_id?: unknown;
          } | undefined;
          const products = [data.product_id, product?.id, payload.product_id,
            subscription?.product_id, subscription?.product?.id];
          const benefits = [data.benefit_id, benefit?.id, payload.benefit_id];
          const orgs = [payload.organization_id, data.organization_id, customer?.organization_id,
            product?.organization_id, benefit?.organization_id, subscription?.organization_id,
            subscription?.product?.organization_id];
          const pack19ProductId = getPack19ProductId(env);
          const isPack19Product = products.includes(pack19ProductId) &&
            !products.some(id => id != null && id !== pack19ProductId);
          const isProScoped = eventType === "benefit_grant.revoked" || eventType === "license_key.revoked"
            ? benefits.includes(POLAR_BENEFIT_ID) : products.includes(POLAR_PRODUCT_ID);
          if (orgs.some(id => id != null && id !== POLAR_ORG_ID) ||
              [customer?.id, subscription?.customer_id].some(id => id != null && id !== customerId)) {
            return jsonResponse({ ok: true, ignored: "other_product" });
          }

          if (isPack19Product) {
            const occurred = typeof payload.timestamp === "string" ? Date.parse(payload.timestamp) : Date.now();
            if (!Number.isFinite(occurred)) return jsonResponse({ ok: true, ignored: "unhandled_event" });
            const orderId = typeof data.id === "string" && data.id
              ? data.id
              : typeof data.order_id === "string" && data.order_id
                ? data.order_id
                : verification.eventId;
            const orderKey = "pack19:" + orderId;

            if (eventType === "order.paid") {
              if (data.paid === false || (data.status != null && data.status !== "paid")) {
                return jsonResponse({ ok: true, ignored: "unhandled_event" });
              }
              let duplicate = false;
              if (customerId) {
                const granted = await env.RECON_WORKSPACE.getByName("polar:" + customerId).grantPackCredit({
                  orderKey, customerId, grantedAt: occurred,
                });
                duplicate = granted.duplicate;
              }
              if (target) {
                const granted = await env.RECON_WORKSPACE.getByName("ws:" + target).grantPackCredit({
                  orderKey, customerId: customerId ?? null, grantedAt: occurred,
                });
                duplicate = duplicate || granted.duplicate;
              }
              const telemetryKey = typeof data.id === "string" && data.id
                ? "order:" + data.id : "event:" + verification.eventId;
              await env.RECON_WORKSPACE.getByName("telemetry:polar").enqueuePaidOrder(telemetryKey);
              if (customerId) {
                for (const id of [data.id, data.checkout_id]) {
                  const digest = await receiptKey(id, customer?.email ?? data.customer_email);
                  if (digest) {
                    await env.RECON_WORKSPACE.getByName("receipts:polar").packReceiptLookup(digest, {
                      customer: customerId, orderKey, paid: occurred,
                    });
                  }
                }
              }
              const ent = target ? (await env.RECON_WORKSPACE.getByName("ws:" + target).getStatus(target)).entitlement : undefined;
              return jsonResponse({ ok: true, provider, product: "pack19", duplicate, entitlement: ent });
            }

            if (eventType === "order.refunded") {
              if (typeof data.refunded_amount === "number" && typeof data.total_amount === "number" &&
                  data.refunded_amount < data.total_amount) {
                return jsonResponse({ ok: true, ignored: "unhandled_event" });
              }
              await env.RECON_WORKSPACE.getByName("receipts:polar").invalidatePackReceipt(orderKey, occurred);
              if (customerId) {
                const polarStub = env.RECON_WORKSPACE.getByName("polar:" + customerId);
                const exact = await polarStub.revokePackCredit(orderKey, occurred);
                if (!exact && !data.id && !data.order_id) {
                  await polarStub.revokeCustomerPackCredits(customerId, occurred);
                }
              }
              if (target) {
                const wsStub = env.RECON_WORKSPACE.getByName("ws:" + target);
                const exact = await wsStub.revokePackCredit(orderKey, occurred);
                if (!exact && customerId && !data.id && !data.order_id) {
                  await wsStub.revokeCustomerPackCredits(customerId, occurred);
                }
              }
              const ent = target ? (await env.RECON_WORKSPACE.getByName("ws:" + target).getStatus(target)).entitlement : undefined;
              return jsonResponse({ ok: true, provider, product: "pack19", duplicate: false, entitlement: ent });
            }

            return jsonResponse({ ok: true, ignored: "unhandled_event" });
          }

          if (!isProScoped ||
              products.some(id => id != null && id !== POLAR_PRODUCT_ID) ||
              benefits.some(id => id != null && id !== POLAR_BENEFIT_ID)) {
            return jsonResponse({ ok: true, ignored: "other_product" });
          }
          const polar = polarState(eventType, { ...data, customer_id: customerId }, payload.timestamp);
          if (!polar) return jsonResponse({ ok: true, ignored: "unhandled_event" });
          if (customerId) {
            if (polar.blocked || (eventType === "subscription.canceled" && !polar.active)) {
              await env.RECON_WORKSPACE.getByName("receipts:polar").invalidateReceipts(customerId, polar.occurred);
            }
            applied = await env.RECON_WORKSPACE.getByName("polar:" + customerId).applyBillingWebhook({
              ...event, polar, workspaceId: customerId,
            });
          }
          if (target && (!applied?.duplicate || !polar.active || applied.entitlement.plan === "PRO")) {
            applied = await env.RECON_WORKSPACE.getByName("ws:" + target).applyBillingWebhook({
              ...event, polar, workspaceId: target,
            });
          }
          if (eventType === "order.paid" && data.paid !== false &&
              (data.status == null || data.status === "paid")) {
            const key = typeof data.id === "string" && data.id
              ? "order:" + data.id : "event:" + verification.eventId;
            const receipts = env.RECON_WORKSPACE.getByName("telemetry:polar");
            await receipts.enqueuePaidOrder(key);
            if (customerId && polar.active) {
              for (const id of [data.id, data.checkout_id]) {
                const digest = await receiptKey(id, customer?.email ?? data.customer_email);
                if (digest) await env.RECON_WORKSPACE.getByName("receipts:polar").receiptCustomer(digest, { customer: customerId, paid: polar.occurred });
              }
            }
          }
          if (!applied) return jsonResponse({ ok: true, mode: "license_key_activation" });
        } else {
          if (!target) return jsonResponse({ ok: false, error: "Missing workspace_id." }, 400);
          applied = await env.RECON_WORKSPACE.getByName("ws:" + target).applyBillingWebhook({
            ...event, workspaceId: target,
          });
        }

        if (!applied.duplicate && applied.entitlement.plan === "PRO" && provider === "dodo") {
          emitOps(ctx, request, {
            app: OPS_APP,
            kind: "funnel",
            stage: "checkout_paid",
            route: pathname,
            context: `${provider}:${eventType}`,
          });
        }

        return jsonResponse({
          ok: true,
          provider,
          duplicate: applied.duplicate,
          entitlement: applied.entitlement,
        });
      }

      return jsonResponse({ ok: false, error: `Route not found: ${method} ${pathname}` }, 404);
    } catch (error) {
      if (error instanceof ImportError) {
        const upgrade = proUpgrade(env);
        const csv = "Date,Reference,Amount\n2026-03-31,INV-1001,1250.00";
        return jsonResponse({ ok: false, error: error.message, proUpgrade: upgrade,
          repairHint: {
            rule: "INVALID_STATEMENT", recommendedAction: error.message,
            minimalExample: pathname === "/api/v1/extract-statement"
              ? { rawText: csv, isSample: true } : { statementCsv: csv, ledgerCsv: csv, isSample: true },
            polarCheckoutUrl: upgrade.polarCheckoutUrl, monthlyUsd: upgrade.monthlyUsd,
            checkoutUrl: upgrade.checkoutUrl,
            wiseB2bInvoiceUrl: upgrade.wiseB2bInvoiceUrl,
            wiseB2bInvoiceEndpoint: upgrade.wiseB2bInvoiceEndpoint,
          } }, 400);
      }
      if (error instanceof PayloadTooLargeError) {
        return jsonResponse({ ok: false, error: error.message }, 413);
      }
      const message = error instanceof Error ? error.message : "Unexpected internal error";
      emitOps(ctx, request, {
        app: OPS_APP,
        kind: "error",
        route: pathname,
        errorName: error instanceof Error ? error.name : "Error",
        message: sanitizeOpsMessage(message),
        stack: error instanceof Error ? error.stack : undefined,
      });
      console.error(
        JSON.stringify({
          message: "unhandled_worker_error",
          method: request.method,
          path: pathname,
          error: message,
        })
      );
      return jsonResponse({ ok: false, error: message }, 500);
    }
  },
};

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const method = request.method.toUpperCase();
    const isHead = method === "HEAD";
    const response = await router.dispatch(request, env, ctx, isHead ? "GET" : method);
    return isHead ? new Response(null, response) : response;
  },
} satisfies ExportedHandler<Env>;

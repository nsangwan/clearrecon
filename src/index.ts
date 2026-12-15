import { POLAR_PRODUCT_ID, validatePolarLicense } from "./polar";
import { extractUnstructuredStatement } from "./ai/extractor";
import type { LearnedRulePatch } from "./ai/copilot";
import { ReconWorkspaceDO } from "./do/ReconWorkspaceDO";
import {
  buildDisputePacketFromResult,
  generateSecureHexToken,
  type DisputePacket,
  type SupplierResponseNote,
} from "./do/workspaceStore";
import { DEMO_INR_STATEMENT_CSV, DEMO_LEDGERS, DEMO_STATEMENT_CSV, isSampleInput } from "./engine/demo";
import { parseMoneyToCents } from "./engine/money";
import { normalizeDate, normalizeInvoiceRef } from "./engine/normalize";
import { parseLedgerCsv, parseStatementCsv } from "./engine/parsers";
import { exportAccountingCsv, reconcileStatementVsLedger } from "./engine/reconcile";
import type {
  ApLedgerLine,
  CsvExportTarget,
  LedgerSourceFormat,
  ReconciliationResult,
  StatementLineType,
  SupplierStatementLine,
} from "./engine/types";
import {
  CLEARRECON_CANONICAL_ORIGIN,
  CLEARRECON_INDEXNOW_KEY,
  buildClearReconMcpManifest,
  DIAGNOSTICS,
  renderLlmsTxt,
  renderRobotsTxt,
  renderSitemapXml,
} from "./distribution";
import { handleClearReconMcpGetInfo, handleClearReconMcpPost } from "./mcp/server";
import { renderDisputePacketHtml } from "./ui/disputePage";
import {
  renderClearReconPricingPage,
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
import { OPS_APP, emitOps, emitRun, type OpsEventPayload, sanitizeOpsMessage } from "./opsTelemetry";

export { ReconWorkspaceDO };

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Workspace-Id, X-PiStack-Sample, Authorization, Mcp-Session-Id",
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

function htmlResponse(html: string, status = 200): Response {
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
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

async function readBoundedText(request: Request, maxBytes = 1_500_000): Promise<string> {
  const contentLength = Number.parseInt(request.headers.get("content-length") || "0", 10);
  if (contentLength > maxBytes) {
    throw new Error(`Request payload exceeds maximum size of ${maxBytes} bytes.`);
  }
  const text = await request.text();
  if (text.length > maxBytes) {
    throw new Error(`Request payload exceeds maximum size of ${maxBytes} bytes.`);
  }
  return text;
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

interface RawLineInput {
  id?: string;
  date?: string;
  reference?: string;
  type?: string;
  amount?: string | number;
  amountCents?: number;
  debit?: string | number;
  credit?: string | number;
  currency?: string;
  description?: string;
}

function normalizeJsonStatementLines(
  items: RawLineInput[],
  defaultCurrency: string
): SupplierStatementLine[] {
  const out: SupplierStatementLine[] = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    let amountCents = 0;
    let signedHint = 1;
    if (typeof it.amountCents === "number" && Number.isFinite(it.amountCents)) {
      amountCents = Math.abs(Math.trunc(it.amountCents));
      signedHint = it.amountCents < 0 ? -1 : 1;
    } else if (it.debit !== undefined || it.credit !== undefined) {
      const dr = it.debit !== undefined ? Math.abs(parseMoneyToCents(it.debit)) : 0;
      const cr = it.credit !== undefined ? Math.abs(parseMoneyToCents(it.credit)) : 0;
      amountCents = Math.abs(dr - cr);
      signedHint = dr >= cr ? 1 : -1;
    } else if (it.amount !== undefined) {
      const parsed = parseMoneyToCents(it.amount);
      amountCents = Math.abs(parsed);
      signedHint = parsed < 0 ? -1 : 1;
    }
    if (amountCents === 0) continue;

    const rawType = (it.type || "").toUpperCase();
    const reference = (it.reference || `STMT-${i + 1}`).trim();
    const type: StatementLineType =
      rawType === "CREDIT_NOTE"
        ? "CREDIT_NOTE"
        : rawType === "PAYMENT"
          ? "PAYMENT"
          : rawType === "INVOICE"
            ? "INVOICE"
            : signedHint < 0
              ? /^(?:CN|CRN)/i.test(reference)
                ? "CREDIT_NOTE"
                : "PAYMENT"
              : "INVOICE";
    const payableDeltaCents = type === "INVOICE" ? amountCents : -amountCents;

    out.push({
      id: it.id || `stmt-${i + 1}`,
      date: normalizeDate(it.date),
      reference,
      normalizedRef: normalizeInvoiceRef(reference),
      type,
      amountCents,
      payableDeltaCents,
      currency: (it.currency || defaultCurrency).toUpperCase(),
      description: it.description,
    });
  }
  return out;
}

function normalizeJsonLedgerLines(
  items: RawLineInput[],
  defaultCurrency: string
): ApLedgerLine[] {
  const out: ApLedgerLine[] = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    let amountCents = 0;
    let signedHint = 1;
    if (typeof it.amountCents === "number" && Number.isFinite(it.amountCents)) {
      amountCents = Math.abs(Math.trunc(it.amountCents));
      signedHint = it.amountCents < 0 ? -1 : 1;
    } else if (it.amount !== undefined) {
      const parsed = parseMoneyToCents(it.amount);
      amountCents = Math.abs(parsed);
      signedHint = parsed < 0 ? -1 : 1;
    } else if (it.credit !== undefined || it.debit !== undefined) {
      const cr = it.credit !== undefined ? Math.abs(parseMoneyToCents(it.credit)) : 0;
      const dr = it.debit !== undefined ? Math.abs(parseMoneyToCents(it.debit)) : 0;
      amountCents = Math.abs(cr - dr);
      signedHint = cr >= dr ? 1 : -1;
    }
    if (amountCents === 0) continue;

    const rawType = (it.type || "").toUpperCase();
    const reference = (it.reference || `LED-${i + 1}`).trim();
    const type: StatementLineType =
      rawType === "CREDIT_NOTE"
        ? "CREDIT_NOTE"
        : rawType === "PAYMENT"
          ? "PAYMENT"
          : rawType === "INVOICE"
            ? "INVOICE"
            : signedHint < 0
              ? /^(?:CN|CRN|DN)/i.test(reference)
                ? "CREDIT_NOTE"
                : "PAYMENT"
              : "INVOICE";
    const payableDeltaCents = type === "INVOICE" ? amountCents : -amountCents;

    out.push({
      id: it.id || `led-${i + 1}`,
      date: normalizeDate(it.date),
      reference,
      normalizedRef: normalizeInvoiceRef(reference),
      type,
      amountCents,
      payableDeltaCents,
      currency: (it.currency || defaultCurrency).toUpperCase(),
      description: it.description,
    });
  }
  return out;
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

const router = {
  async dispatch(request: Request, env: Env, ctx: ExecutionContext, method: string): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;

    // HEAD is dispatched as GET. Keep API and MCP writes on the original host.
    if (method === "GET" && url.hostname === "clearrecon.preps.in") {
      return Response.redirect(CLEARRECON_CANONICAL_ORIGIN + pathname + url.search, 301);
    }

    if (method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const publicBaseUrl = (env.PUBLIC_BASE_URL || `${url.protocol}//${url.host}`).replace(
      /\/+$/,
      ""
    );
    const report = (event: OpsEventPayload) => emitOps(ctx, request, event);
    const workspaceId = sanitizeWorkspaceId(
      request.headers.get("X-Workspace-Id") || url.searchParams.get("workspaceId")
    );

    console.log(
      JSON.stringify({
        message: "incoming_request",
        method: request.method,
        path: pathname,
        workspaceId,
      })
    );

    try {
      // =====================================================================
      // HTML PAGES: /, SEO ERP Pages, /pricing, /sheets-addon, /privacy, /terms, /support, /dispute/:token
      // =====================================================================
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
          return jsonResponse(handleClearReconMcpGetInfo(publicBaseUrl));
        }
        if (method === "POST") {
          const mcpOut = await handleClearReconMcpPost(request, env, report);
          if (mcpOut.body === null) {
            return new Response(null, { status: mcpOut.status, headers: CORS_HEADERS });
          }
          return jsonResponse(mcpOut.body, mcpOut.status);
        }
      }
      if (method === "GET" && (pathname === "/.well-known/mcp.json" || pathname === "/mcp.json")) {
        return jsonResponse(buildClearReconMcpManifest(env));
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
      if (method === "GET" && pathname === "/api/health") {
        return jsonResponse({
          ok: true,
          service: env.APP_NAME || "ClearRecon",
          engine: "5-pass-deterministic-integer-cents",
          timestamp: new Date().toISOString(),
        });
      }

      if (method === "GET" && pathname === "/api/v1/workspace") {
        const wsStub = env.RECON_WORKSPACE.getByName(`ws:${workspaceId}`);
        const status = await wsStub.getStatus(workspaceId);
        return jsonResponse({ ok: true, workspaceId, ...status });
      }

      if (method === "POST" && pathname === "/api/v1/billing/activate-license") {
        let body: { licenseKey?: unknown };
        try {
          body = JSON.parse(await readBoundedText(request, 4096));
        } catch {
          return jsonResponse({ ok: false, error: "Invalid license request." }, 400);
        }
        const key = typeof body?.licenseKey === "string" ? body.licenseKey.trim() : "";
        const valid = key ? await validatePolarLicense(key).catch(() => null) : false;
        if (valid === null) {
          return jsonResponse({ ok: false, error: "Polar is unavailable. Try again shortly." }, 503);
        }
        if (!valid) {
          return jsonResponse({ ok: false, error: "Invalid or expired ClearRecon Pro license key." }, 402);
        }

        const wsStub = env.RECON_WORKSPACE.getByName(`ws:${workspaceId}`);
        await wsStub.applyBillingWebhook({
          provider: "polar",
          eventId: `license:${crypto.randomUUID()}`,
          eventType: "license_key.granted",
          workspaceId,
        });
        return jsonResponse({ ok: true, workspaceId, plan: "pro" });
      }

      // =====================================================================
      // POST /api/v1/extract-statement (Unstructured PDF / OCR / Email Text)
      // =====================================================================
      if (method === "POST" && pathname === "/api/v1/extract-statement") {
        const rawBody = await readBoundedText(request);
        const body = JSON.parse(rawBody || "{}") as {
          rawText?: string;
          defaultCurrency?: string;
        };
        if (!body.rawText || !body.rawText.trim()) {
          emitOps(ctx, request, {
            app: OPS_APP,
            kind: "friction",
            route: pathname,
            category: "verifier_fail",
            rule: "MISSING_RAW_TEXT",
            message: "Statement extractor called with empty rawText payload.",
          });
          return jsonResponse(
            {
              ok: false,
              error:
                "Missing rawText: paste raw supplier PDF text, OCR lines, or email statement text so ClearRecon can extract and balance-verify lines.",
            },
            400
          );
        }

        const wsStub = env.RECON_WORKSPACE.getByName(`ws:${workspaceId}`);
        const budget = await wsStub.checkAiBudget(workspaceId, 1500);

        const extracted = await extractUnstructuredStatement({
          rawText: body.rawText,
          defaultCurrency: body.defaultCurrency || "USD",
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
        emitRun(report, request, pathname, isSampleInput({ statementRawText: body.rawText }), verified);
        return response;
      }

      // =====================================================================
      // POST /api/v1/reconcile (5-Pass Deterministic Matcher + DO Persistence)
      // =====================================================================
      if (method === "POST" && pathname === "/api/v1/reconcile") {
        const rawBody = await readBoundedText(request);
        const body = JSON.parse(rawBody || "{}") as {
          vendorName?: string;
          currency?: string;
          statementCutoffDate?: string;
          forceLedgerFormat?: LedgerSourceFormat;
          statementCsv?: string;
          ledgerCsv?: string;
          statementRawText?: string;
          statementLines?: RawLineInput[];
          ledgerLines?: RawLineInput[];
          statementOpeningCents?: number;
          ledgerOpeningCents?: number;
          sessionId?: string;
          isDemo?: boolean;
        };

        const currency = (body.currency || "USD").toUpperCase();
        let statementLines: SupplierStatementLine[] = [];
        let ledgerLines: ApLedgerLine[] = [];
        let statementOpeningCents = body.statementOpeningCents ?? 0;
        let ledgerOpeningCents = body.ledgerOpeningCents ?? 0;
        let detectedLedgerFormat: LedgerSourceFormat = body.forceLedgerFormat ?? "GENERIC_CSV";
        const warnings: string[] = [];

        if (Array.isArray(body.statementLines) && body.statementLines.length > 0) {
          statementLines = normalizeJsonStatementLines(body.statementLines, currency);
        } else if (typeof body.statementCsv === "string" && body.statementCsv.trim() !== "") {
          const parsedStmt = parseStatementCsv(body.statementCsv, currency);
          statementLines = parsedStmt.lines;
          if (body.statementOpeningCents === undefined) {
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
            statementOpeningCents = ext.openingBalanceCents;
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
          statementOpeningCents = ext.openingBalanceCents;
          if (ext.tokensUsed > 0) {
            ctx.waitUntil(wsStubForAi.recordAiUsage(workspaceId, ext.tokensUsed));
          }
        }

        if (Array.isArray(body.ledgerLines) && body.ledgerLines.length > 0) {
          ledgerLines = normalizeJsonLedgerLines(body.ledgerLines, currency);
        } else if (typeof body.ledgerCsv === "string" && body.ledgerCsv.trim() !== "") {
          const parsedLed = parseLedgerCsv(body.ledgerCsv, body.forceLedgerFormat, currency);
          ledgerLines = parsedLed.lines;
          detectedLedgerFormat = parsedLed.format;
          if (body.ledgerOpeningCents === undefined) {
            ledgerOpeningCents = parsedLed.openingBalanceCents;
          }
          warnings.push(...parsedLed.warnings);
        }

        if (statementLines.length === 0 && ledgerLines.length === 0) {
          emitOps(ctx, request, {
            app: OPS_APP,
            kind: "friction",
            route: pathname,
            category: "verifier_fail",
            rule: "PARSE_EMPTY_LINES",
            message: sanitizeOpsMessage(
              `No valid statement or AP ledger lines parsed${warnings[0] ? `: ${warnings[0]}` : ""}`
            ),
          });
          return jsonResponse(
            {
              ok: false,
              error:
                "No valid supplier statement or AP ledger lines were provided. Paste CSV/TSV data or provide statementLines and ledgerLines arrays.",
            },
            400
          );
        }

        const vendorName =
          body.vendorName?.trim() ||
          ledgerLines.find((l) => l.vendorName)?.vendorName ||
          "Supplier";
        const isBuiltInDemo =
          body.isDemo === true &&
          !body.statementLines?.length && !body.ledgerLines?.length &&
          typeof body.ledgerCsv === "string" &&
          Object.values(DEMO_LEDGERS).some(({ csv }) => csv === body.ledgerCsv?.trim()) &&
          typeof body.statementCsv === "string" &&
          body.statementCsv.trim() === (currency === "INR" ? DEMO_INR_STATEMENT_CSV : DEMO_STATEMENT_CSV);

        const fingerprint = await computeStatementFingerprint(vendorName, statementLines);
        const wsStub = env.RECON_WORKSPACE.getByName(`ws:${workspaceId}`);
        const rpcRes = await wsStub.runReconciliation({
          workspaceId,
          sessionId: body.sessionId,
          vendorName,
          currency,
          statementCutoffDate: body.statementCutoffDate,
          statementOpeningCents,
          ledgerOpeningCents,
          detectedLedgerFormat,
          statementLines,
          ledgerLines,
          statementFingerprint: fingerprint,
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
              `${rpcRes.result.detectedLedgerFormat}: ${rpcRes.result.unmatched.length} unmatched item(s), ${warnings.length} parse warning(s), isPennyExact=${rpcRes.result.balanceProof.isPennyExact}`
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
        emitRun(report, request, pathname, isBuiltInDemo || isSampleInput(body), true);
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
        if (reconciledInput) emitRun(report, request, pathname, isSampleInput(body), true);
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
        const rawBody = await readBoundedText(request);
        const body = JSON.parse(rawBody || "{}") as {
          sessionId?: string;
          target?: CsvExportTarget;
          result?: ReconciliationResult;
        };
        const target: CsvExportTarget =
          body.target === "QUICKBOOKS_ONLINE" || body.target === "TALLY" ? body.target : "XERO";

        let result = body.result;
        if (!result && body.sessionId) {
          const wsStub = env.RECON_WORKSPACE.getByName(`ws:${workspaceId}`);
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

        if (!secret) {
          return jsonResponse(
            {
              ok: false,
              error: `${secretName} is not configured on this Worker.`,
            },
            503
          );
        }

        const rawBody = await readBoundedText(request, 256_000);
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

        const payload = JSON.parse(rawBody || "{}") as Record<string, unknown>;
        const dataObj =
          typeof payload.data === "object" && payload.data !== null
            ? (payload.data as Record<string, unknown>)
            : {};
        if (provider === "polar") {
          const product = dataObj.product as { id?: unknown } | null;
          const productId = dataObj.product_id ?? product?.id ?? payload.product_id;
          if (productId != null && productId !== POLAR_PRODUCT_ID) {
            return jsonResponse({ ok: true, ignored: "other_product" });
          }
        }
        const targetWorkspaceId = extractWorkspaceIdFromWebhookPayload(payload, provider);
        if (!targetWorkspaceId) {
          if (provider === "polar") {
            return jsonResponse({ ok: true, mode: "license_key_activation" });
          }
          return jsonResponse(
            {
              ok: false,
              error: "Webhook payload missing metadata.workspace_id.",
            },
            400
          );
        }

        const eventType =
          typeof payload.type === "string"
            ? payload.type
            : typeof payload.event_type === "string"
              ? payload.event_type
              : "subscription.active";
        const customerId =
          typeof dataObj.customer_id === "string" ? dataObj.customer_id : undefined;

        const wsStub = env.RECON_WORKSPACE.getByName(`ws:${targetWorkspaceId}`);
        const applied = await wsStub.applyBillingWebhook({
          eventId: verification.eventId,
          provider,
          eventType,
          workspaceId: targetWorkspaceId,
          customerId,
        });

        if (!applied.duplicate && applied.entitlement.plan === "PRO") {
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

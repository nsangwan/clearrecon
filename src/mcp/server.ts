import registry from "../../server.json";
import { proUpgrade } from "../pro";
import { extractStatementDeterministic } from "../ai/extractor";
import { formatCents } from "../engine/money";
import { parseMoneyToCents } from "../engine/money";
import { normalizeDate, normalizeInvoiceRef } from "../engine/normalize";
import { parseLedgerCsv, parseStatementCsv } from "../engine/parsers";
import { exportAccountingCsv, reconcileStatementVsLedger } from "../engine/reconcile";
import { OPS_APP, type OpsEventPayload, sanitizeOpsMessage } from "../opsTelemetry";
import type {
  ApLedgerLine,
  CsvExportTarget,
  LedgerSourceFormat,
  ReconciliationResult,
  StatementLineType,
  SupplierStatementLine,
  VendorRule,
} from "../engine/types";

export const CLEARRECON_MCP_PROTOCOL_VERSION = "2025-03-26";

export interface RawMcpLineInput {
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

const LINE_ITEM_JSON_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "string" },
    date: { type: "string", description: "Transaction date (YYYY-MM-DD, DD-MMM-YYYY, or MM/DD/YYYY)." },
    reference: { type: "string", description: "Invoice, bill, credit note, or payment reference number." },
    type: {
      type: "string",
      enum: ["INVOICE", "CREDIT_NOTE", "PAYMENT"],
      description: "Transaction polarity on Accounts Payable.",
    },
    amount: {
      oneOf: [{ type: "string" }, { type: "number" }],
      description: "Decimal amount (e.g. '1250.00', '$1,487.50', or '1,250.00 Cr').",
    },
    amountCents: {
      type: "integer",
      description: "Optional exact integer cents magnitude (e.g. 125000 for $1,250.00).",
    },
    debit: { oneOf: [{ type: "string" }, { type: "number" }] },
    credit: { oneOf: [{ type: "string" }, { type: "number" }] },
    currency: { type: "string", description: "ISO 4217 currency code (e.g. USD, EUR, GBP, INR)." },
    description: { type: "string" },
  },
};

export const CLEARRECON_MCP_TOOLS = [
  {
    name: "reconcile_vendor_statement",
    description:
      "Runs ClearRecon's 100% deterministic 5-pass integer-cent reconciliation engine comparing a supplier statement (CSV/TSV, unstructured text, or JSON lines) against an Accounts Payable ledger from TallyPrime (Dr/Cr), Xero (ACCPAY), QuickBooks Online, Zoho Books, or Generic CSV. Proves closing balance gap to $0.00 unexplained drift and classifies missing invoices, duplicate charges, unapplied credits, bank wire fees, typo references, split remittances, and payments in transit.",
    inputSchema: {
      type: "object",
      properties: {
        vendorName: {
          type: "string",
          description: "Supplier / Sundry Creditor name (e.g. 'DHL Express Global').",
        },
        currency: {
          type: "string",
          description: "3-letter ISO 4217 currency code (default: 'USD'; supports INR, EUR, GBP, AUD, CAD).",
        },
        statementCutoffDate: {
          type: "string",
          description: "Optional statement cutoff date in YYYY-MM-DD format.",
        },
        forceLedgerFormat: {
          type: "string",
          enum: ["XERO", "QUICKBOOKS_ONLINE", "TALLY", "ZOHO_BOOKS", "GENERIC_CSV"],
          description: "Optional explicit ERP format override (auto-detected when omitted).",
        },
        statementCsv: {
          type: "string",
          description: "Supplier statement CSV or TSV text.",
        },
        statementRawText: {
          type: "string",
          description: "Unstructured pasted supplier PDF or email statement text.",
        },
        ledgerCsv: {
          type: "string",
          description: "Accounts Payable ledger CSV/TSV exported from TallyPrime, Xero, QuickBooks Online, Zoho Books, or Google Sheets.",
        },
        statementLines: {
          type: "array",
          items: LINE_ITEM_JSON_SCHEMA,
          description: "Structured array of supplier statement lines (alternative to statementCsv).",
        },
        ledgerLines: {
          type: "array",
          items: LINE_ITEM_JSON_SCHEMA,
          description: "Structured array of AP ledger lines (alternative to ledgerCsv).",
        },
        statementOpeningCents: {
          type: "integer",
          description: "Optional supplier statement opening balance in integer cents.",
        },
        ledgerOpeningCents: {
          type: "integer",
          description: "Optional AP ledger opening balance in integer cents.",
        },
        maxWriteOffCents: {
          type: "integer",
          description: "Optional auto-write-off threshold in integer cents for small bank/wire fees (e.g. 1500 for $15.00).",
        },
        writeOffAccount: {
          type: "string",
          description: "Optional GL expense account for auto-written-off bank fees (default: 'Bank Charges').",
        },
        cutoffIgnoreDays: {
          type: "integer",
          description: "Optional window in days around statementCutoffDate to annotate payments in transit (e.g. 3).",
        },
      },
    },
  },
  {
    name: "summarize_discrepancies",
    description:
      "Summarizes AP reconciliation discrepancies from either a ReconciliationResult object or raw supplier statement + AP ledger inputs. Returns the penny-verified Balance Proof equation, categorized action buckets (missing supplier invoices needing PDF copies, duplicate charges to reject, unapplied credit notes, wire/FX variances, payments in transit), a ready-to-send vendor AR follow-up email draft, and an ERP adjustment CSV (TALLY, XERO, or QUICKBOOKS_ONLINE).",
    inputSchema: {
      type: "object",
      properties: {
        reconciliationResult: {
          type: "object",
          description: "Existing ReconciliationResult object returned by reconcile_vendor_statement.",
        },
        vendorName: { type: "string" },
        currency: { type: "string" },
        statementCutoffDate: { type: "string" },
        forceLedgerFormat: {
          type: "string",
          enum: ["XERO", "QUICKBOOKS_ONLINE", "TALLY", "ZOHO_BOOKS", "GENERIC_CSV"],
        },
        statementCsv: { type: "string" },
        statementRawText: { type: "string" },
        ledgerCsv: { type: "string" },
        statementLines: { type: "array", items: LINE_ITEM_JSON_SCHEMA },
        ledgerLines: { type: "array", items: LINE_ITEM_JSON_SCHEMA },
        exportFormat: {
          type: "string",
          enum: ["XERO", "QUICKBOOKS_ONLINE", "TALLY"],
          description: "Target accounting system format for the generated adjustment CSV (default: matches detected ledger format or 'XERO').",
        },
      },
    },
  },
];

function normalizeMcpStatementLines(
  items: RawMcpLineInput[],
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

function normalizeMcpLedgerLines(
  items: RawMcpLineInput[],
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

function runDeterministicReconcileFromArgs(args: Record<string, unknown>): {
  ok: true;
  result: ReconciliationResult;
} | {
  ok: false;
  error: string;
} {
  const currency =
    typeof args.currency === "string" && args.currency.trim()
      ? args.currency.trim().toUpperCase()
      : "USD";

  let statementLines: SupplierStatementLine[] = [];
  let ledgerLines: ApLedgerLine[] = [];
  let statementOpeningCents =
    typeof args.statementOpeningCents === "number" ? Math.trunc(args.statementOpeningCents) : 0;
  let ledgerOpeningCents =
    typeof args.ledgerOpeningCents === "number" ? Math.trunc(args.ledgerOpeningCents) : 0;
  const forceFormat =
    typeof args.forceLedgerFormat === "string"
      ? (args.forceLedgerFormat as LedgerSourceFormat)
      : undefined;
  let detectedLedgerFormat: LedgerSourceFormat = forceFormat ?? "GENERIC_CSV";
  const warnings: string[] = [];

  if (Array.isArray(args.statementLines) && args.statementLines.length > 0) {
    statementLines = normalizeMcpStatementLines(args.statementLines as RawMcpLineInput[], currency);
  } else if (typeof args.statementCsv === "string" && args.statementCsv.trim() !== "") {
    const parsedStmt = parseStatementCsv(args.statementCsv, currency);
    statementLines = parsedStmt.lines;
    if (args.statementOpeningCents === undefined) {
      statementOpeningCents = parsedStmt.openingBalanceCents;
    }
    warnings.push(...parsedStmt.warnings);
    if (statementLines.length === 0) {
      const ext = extractStatementDeterministic(args.statementCsv, currency);
      statementLines = ext.lines;
      statementOpeningCents = ext.openingBalanceCents;
    }
  } else if (typeof args.statementRawText === "string" && args.statementRawText.trim() !== "") {
    const ext = extractStatementDeterministic(args.statementRawText, currency);
    statementLines = ext.lines;
    statementOpeningCents = ext.openingBalanceCents;
  }

  if (Array.isArray(args.ledgerLines) && args.ledgerLines.length > 0) {
    ledgerLines = normalizeMcpLedgerLines(args.ledgerLines as RawMcpLineInput[], currency);
  } else if (typeof args.ledgerCsv === "string" && args.ledgerCsv.trim() !== "") {
    const parsedLed = parseLedgerCsv(args.ledgerCsv, forceFormat, currency);
    ledgerLines = parsedLed.lines;
    detectedLedgerFormat = parsedLed.format;
    if (args.ledgerOpeningCents === undefined) {
      ledgerOpeningCents = parsedLed.openingBalanceCents;
    }
    warnings.push(...parsedLed.warnings);
  }

  if (statementLines.length === 0 && ledgerLines.length === 0) {
    return {
      ok: false,
      error:
        "Provide supplier statement data (statementCsv, statementRawText, or statementLines) and/or AP ledger data (ledgerCsv or ledgerLines).",
    };
  }

  const vendorName =
    (typeof args.vendorName === "string" && args.vendorName.trim()) ||
    ledgerLines.find((l) => l.vendorName)?.vendorName ||
    "Supplier";

  let vendorRule: VendorRule | undefined;
  const maxWriteOffCents =
    typeof args.maxWriteOffCents === "number" ? Math.max(0, Math.trunc(args.maxWriteOffCents)) : 0;
  const cutoffIgnoreDays =
    typeof args.cutoffIgnoreDays === "number" ? Math.max(0, Math.trunc(args.cutoffIgnoreDays)) : 0;
  if (maxWriteOffCents > 0 || cutoffIgnoreDays > 0) {
    const nowIso = new Date().toISOString();
    vendorRule = {
      id: "rule_mcp_inline",
      vendorKey: vendorName.toLowerCase(),
      vendorName,
      maxWriteOffCents,
      writeOffAccount:
        typeof args.writeOffAccount === "string" && args.writeOffAccount.trim()
          ? args.writeOffAccount.trim()
          : "Bank Charges",
      cutoffIgnoreDays,
      fxToleranceBps: 0,
      notes: "Inline MCP vendor tolerance rule",
      createdAt: nowIso,
      updatedAt: nowIso,
    };
  }

  const result = reconcileStatementVsLedger({
    vendorName,
    currency,
    statementCutoffDate:
      typeof args.statementCutoffDate === "string" ? args.statementCutoffDate : undefined,
    statementOpeningCents,
    ledgerOpeningCents,
    detectedLedgerFormat,
    statementLines,
    ledgerLines,
    vendorRule,
    warnings,
  });

  return { ok: true, result };
}

function buildDiscrepancySummary(
  result: ReconciliationResult,
  requestedExport?: string
) {
  const ccy = result.currency || "USD";
  const bp = result.balanceProof;

  const missingInvoices = result.unmatched.filter((u) => u.kind === "MISSING_IN_LEDGER");
  const duplicateCharges = result.unmatched.filter((u) => u.kind === "DUPLICATE_SUPPLIER_CHARGE");
  const unappliedCredits = result.unmatched.filter((u) => u.kind === "UNAPPLIED_CREDIT_NOTE");
  const paymentsInTransit = result.unmatched.filter((u) => u.kind === "PAYMENT_IN_TRANSIT");
  const amountVariances = result.matches.filter((m) => m.varianceCents !== 0);

  const exportTarget: CsvExportTarget =
    requestedExport === "TALLY" || requestedExport === "QUICKBOOKS_ONLINE" || requestedExport === "XERO"
      ? requestedExport
      : result.detectedLedgerFormat === "TALLY"
        ? "TALLY"
        : result.detectedLedgerFormat === "QUICKBOOKS_ONLINE"
          ? "QUICKBOOKS_ONLINE"
          : "XERO";

  const emailLines: string[] = [
    `Subject: Statement Reconciliation & Copy Request — ${result.vendorName} (Cutoff ${result.statementCutoffDate})`,
    "",
    `Hello ${result.vendorName} Accounts Receivable Team,`,
    "",
    `We completed a penny-exact reconciliation of your ${result.statementCutoffDate} statement (Closing ${formatCents(bp.statementClosingCents, ccy)}) against our Accounts Payable ledger (Closing ${formatCents(bp.ledgerClosingCents, ccy)}; net difference ${formatCents(bp.targetGapCents, ccy)}).`,
  ];

  if (missingInvoices.length > 0) {
    emailLines.push(
      "",
      "1. Please send PDF invoice copies for the following open items not yet received in our AP inbox:",
      ...missingInvoices.map(
        (m) => `   - ${m.line.reference} (${m.line.date}): ${formatCents(m.line.amountCents, ccy)}`
      )
    );
  }
  if (duplicateCharges.length > 0) {
    emailLines.push(
      "",
      "2. Please review and remove/credit the following duplicate statement billing(s):",
      ...duplicateCharges.map(
        (d) => `   - ${d.line.reference} (${d.line.date}): ${formatCents(d.line.amountCents, ccy)}`
      )
    );
  }
  if (unappliedCredits.length > 0) {
    emailLines.push(
      "",
      "3. Please confirm credit memo copy/application for:",
      ...unappliedCredits.map(
        (c) => `   - ${c.line.reference} (${c.line.date}): -${formatCents(c.line.amountCents, ccy)}`
      )
    );
  }
  if (paymentsInTransit.length > 0) {
    emailLines.push(
      "",
      "4. For your remittance allocation records, the following payment(s) were released near cutoff:",
      ...paymentsInTransit.map(
        (p) => `   - ${p.line.reference} (${p.line.date}): ${formatCents(p.line.amountCents, ccy)}`
      )
    );
  }
  emailLines.push("", "Thank you,", "Accounts Payable Team");

  return {
    vendorName: result.vendorName,
    currency: ccy,
    statementCutoffDate: result.statementCutoffDate,
    detectedLedgerFormat: result.detectedLedgerFormat,
    isPennyExact: bp.isPennyExact,
    unexplainedDiffCents: bp.unexplainedDiffCents,
    headline: `Penny-exact balance proof (${bp.isPennyExact ? "VERIFIED $0.00 drift" : "CHECK"}): Statement ${formatCents(bp.statementClosingCents, ccy)} vs Ledger ${formatCents(bp.ledgerClosingCents, ccy)} (Gap ${formatCents(bp.targetGapCents, ccy)} fully explained across ${result.unmatched.length} unmatched item(s) and ${amountVariances.length} variance match(es)).`,
    balanceEquation: bp.equationText,
    totalsFormatted: {
      statementClosing: formatCents(bp.statementClosingCents, ccy),
      ledgerClosing: formatCents(bp.ledgerClosingCents, ccy),
      targetGap: formatCents(bp.targetGapCents, ccy),
      missingInvoices: formatCents(bp.missingInvoicesCents, ccy),
      duplicateCharges: formatCents(bp.duplicateChargesCents, ccy),
      unappliedCredits: formatCents(bp.unappliedCreditsCents, ccy),
      paymentsInTransit: formatCents(bp.paymentsInTransitCents, ccy),
      amountVariances: formatCents(bp.amountVariancesCents, ccy),
    },
    actionBuckets: {
      missingInvoicesToRequestPdf: missingInvoices.map((u) => ({
        reference: u.line.reference,
        date: u.line.date,
        amountCents: u.line.amountCents,
        amountFormatted: formatCents(u.line.amountCents, ccy),
        recommendedAction: u.recommendedAction,
      })),
      duplicateChargesToReject: duplicateCharges.map((u) => ({
        reference: u.line.reference,
        date: u.line.date,
        amountCents: u.line.amountCents,
        amountFormatted: formatCents(u.line.amountCents, ccy),
        recommendedAction: u.recommendedAction,
      })),
      unappliedCreditsToDeduct: unappliedCredits.map((u) => ({
        reference: u.line.reference,
        date: u.line.date,
        amountCents: u.line.amountCents,
        amountFormatted: formatCents(u.line.amountCents, ccy),
        recommendedAction: u.recommendedAction,
      })),
      amountVariancesToAdjust: amountVariances.map((m) => ({
        statementRefs: m.statementLines.map((s) => s.reference),
        ledgerRefs: m.ledgerLines.map((l) => l.reference),
        discrepancyKind: m.discrepancyKind,
        varianceCents: m.varianceCents,
        varianceFormatted: formatCents(m.varianceCents, ccy),
        explanation: m.explanation,
      })),
      paymentsInTransitToConfirm: paymentsInTransit.map((u) => ({
        reference: u.line.reference,
        date: u.line.date,
        amountCents: u.line.amountCents,
        amountFormatted: formatCents(u.line.amountCents, ccy),
        recommendedAction: u.recommendedAction,
      })),
    },
    vendorEmailDraft: emailLines.join("\n"),
    exportTarget,
    erpAdjustmentCsv: exportAccountingCsv(result, exportTarget),
  };
}

export function handleClearReconMcpGetInfo(publicBaseUrl: string) {
  return {
    name: "clearrecon-mcp",
    version: registry.version,
    protocolVersion: CLEARRECON_MCP_PROTOCOL_VERSION,
    transport: "streamable-http",
    endpoint: `${publicBaseUrl}/mcp`,
    registryManifest: `${publicBaseUrl}/.well-known/mcp.json`,
    publisher: "PiStack",
    engine: "5-pass-deterministic-integer-cents",
    tools: CLEARRECON_MCP_TOOLS,
  };
}

export async function handleClearReconMcpPost(
  request: Request,
  env: Env,
  onOpsEvent?: (event: OpsEventPayload) => void
): Promise<{
  status: number;
  body: unknown | null;
}> {
  let payload: Record<string, unknown>;
  try {
    payload = (await request.json()) as Record<string, unknown>;
  } catch {
    return {
      status: 400,
      body: {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error: invalid JSON body." },
      },
    };
  }

  const rpcId = payload?.id ?? null;
  const method = typeof payload?.method === "string" ? payload.method : "";

  if (payload?.jsonrpc !== "2.0" || !method) {
    return {
      status: 400,
      body: {
        jsonrpc: "2.0",
        id: rpcId,
        error: { code: -32600, message: "Invalid Request: expected JSON-RPC 2.0 envelope." },
      },
    };
  }

  if (method === "initialize") {
    return {
      status: 200,
      body: {
        jsonrpc: "2.0",
        id: rpcId,
        result: {
          protocolVersion: CLEARRECON_MCP_PROTOCOL_VERSION,
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: {
            name: "clearrecon-mcp",
            version: registry.version,
          },
          instructions:
            "Use reconcile_vendor_statement to run ClearRecon's 5-pass integer-cent reconciliation across TallyPrime (Dr/Cr), Xero, QuickBooks Online, Zoho Books, or Generic CSV/JSON lines, and summarize_discrepancies to generate a penny-verified closing audit summary, vendor email draft, and ERP adjustment CSV.",
        },
      },
    };
  }

  if (method === "notifications/initialized") {
    return { status: 202, body: null };
  }

  if (method === "ping") {
    return {
      status: 200,
      body: { jsonrpc: "2.0", id: rpcId, result: {} },
    };
  }

  if (method === "tools/list") {
    return {
      status: 200,
      body: {
        jsonrpc: "2.0",
        id: rpcId,
        result: {
          tools: CLEARRECON_MCP_TOOLS,
        },
      },
    };
  }

  if (method === "tools/call") {
    const params =
      typeof payload.params === "object" && payload.params !== null
        ? (payload.params as Record<string, unknown>)
        : {};
    const toolName = typeof params.name === "string" ? params.name : "";
    const args =
      typeof params.arguments === "object" && params.arguments !== null
        ? (params.arguments as Record<string, unknown>)
        : {};

    onOpsEvent?.({
      app: OPS_APP,
      kind: "funnel",
      stage: "mcp_call",
      route: "/mcp",
      context: toolName || "unknown",
    });

    if (toolName === "reconcile_vendor_statement") {
      const outcome = runDeterministicReconcileFromArgs(args);
      if (!outcome.ok) {
        onOpsEvent?.({
          app: OPS_APP,
          kind: "friction",
          route: "/mcp",
          category: "verifier_fail",
          rule: "MCP_PARSE_EMPTY_LINES",
          message: sanitizeOpsMessage(outcome.error),
        });
        return {
          status: 200,
          body: {
            jsonrpc: "2.0",
            id: rpcId,
            error: { code: -32602, message: outcome.error },
          },
        };
      }
      if (!outcome.result.balanceProof.isPennyExact || outcome.result.unmatched.length > 0) {
        const firstRule = !outcome.result.balanceProof.isPennyExact
          ? "BALANCE_PROOF_DRIFT"
          : outcome.result.unmatched[0]?.kind || "UNMATCHED_DISCREPANCY";
        onOpsEvent?.({
          app: OPS_APP,
          kind: "friction",
          route: "/mcp",
          category: "verifier_fail",
          rule: firstRule,
          message: sanitizeOpsMessage(
            `${outcome.result.detectedLedgerFormat}: ${outcome.result.unmatched.length} unmatched item(s), isPennyExact=${outcome.result.balanceProof.isPennyExact}`
          ),
        });
      }
      const output = { ...outcome.result, proUpgrade: proUpgrade(env) };
      return {
        status: 200,
        body: {
          jsonrpc: "2.0",
          id: rpcId,
          result: {
            content: [{ type: "text", text: JSON.stringify(output, null, 2) }],
            structuredContent: output,
            isError: false,
          },
        },
      };
    }

    if (toolName === "summarize_discrepancies") {
      let reconResult: ReconciliationResult | undefined;
      if (
        typeof args.reconciliationResult === "object" &&
        args.reconciliationResult !== null &&
        "balanceProof" in args.reconciliationResult
      ) {
        reconResult = args.reconciliationResult as ReconciliationResult;
      } else {
        const outcome = runDeterministicReconcileFromArgs(args);
        if (!outcome.ok) {
          return {
            status: 200,
            body: {
              jsonrpc: "2.0",
              id: rpcId,
              error: {
                code: -32602,
                message:
                  "Provide either 'reconciliationResult' (from reconcile_vendor_statement) or valid statement + ledger inputs.",
              },
            },
          };
        }
        reconResult = outcome.result;
      }

      const summaryOut = buildDiscrepancySummary(
        reconResult,
        typeof args.exportFormat === "string" ? args.exportFormat : undefined
      );

      const output = { ...summaryOut, proUpgrade: proUpgrade(env) };
      return {
        status: 200,
        body: {
          jsonrpc: "2.0",
          id: rpcId,
          result: {
            content: [{ type: "text", text: JSON.stringify(output, null, 2) }],
            structuredContent: output,
            isError: false,
          },
        },
      };
    }

    return {
      status: 200,
      body: {
        jsonrpc: "2.0",
        id: rpcId,
        error: { code: -32601, message: `Unknown MCP tool '${toolName}'.` },
      },
    };
  }

  return {
    status: 200,
    body: {
      jsonrpc: "2.0",
      id: rpcId,
      error: { code: -32601, message: `Method '${method}' not found.` },
    },
  };
}

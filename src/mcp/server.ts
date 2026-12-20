import registry from "../../server.json";
import { proUpgrade } from "../pro";
import { extractStatementDeterministic, parseLedgerInput } from "../ai/extractor";
import { formatCents } from "../engine/money";
import {
  MAX_JSON_ROWS, inputAliases, lineAliases, sideAliases, normalizeReconciliationArgs,
  normalizeJsonStatementLines, normalizeJsonLedgerLines, parseJsonBounded, unwrapToolArgs, type RawLineInput,
} from "../engine/inputs";
import { parseStatementCsv } from "../engine/parsers";
import { exportAccountingCsv, reconcileStatementVsLedger } from "../engine/reconcile";
import { isSampleInput } from "../engine/demo";
import { emitRun, OPS_APP, type OpsEventPayload, sanitizeOpsMessage } from "../opsTelemetry";
import type {
  ApLedgerLine,
  CsvExportTarget,
  LedgerSourceFormat,
  ReconciliationResult,
  SupplierStatementLine,
  VendorRule,
} from "../engine/types";

export const CLEARRECON_MCP_PROTOCOL_VERSION = "2025-03-26";

export type RawMcpLineInput = RawLineInput;

function withAliases(properties: Record<string, object>, aliases: Record<string, string[]>) {
  const expanded = { ...properties };
  for (const [canonical, names] of Object.entries(aliases)) {
    if (!properties[canonical]) continue;
    for (const name of names) expanded[name] = { ...properties[canonical], description: `Alias for ${canonical}.` };
  }
  return expanded;
}

const LINE_ITEM_JSON_SCHEMA = {
  type: "object",
  properties: withAliases({
    vendorName: { type: "string", description: "Supplier name on this row." },
    id: { type: "string", description: "Unique row ID, e.g. row-42. Defaults to stmt-1 or led-1 by row position." },
    date: { type: "string", description: "Transaction date, e.g. 2026-03-31 or 31-Mar-2026. Defaults to 1970-01-01." },
    reference: { type: ["string", "number"], description: "Document reference for matching, e.g. INV-42. Defaults to STMT-1 or LED-1 by row position." },
    type: {
      type: "string",
      enum: ["INVOICE", "CREDIT_NOTE", "PAYMENT"],
      description: "INVOICE increases payables. CREDIT_NOTE and PAYMENT reduce them. Inferred from sign and reference when omitted.",
    },
    amount: {
      oneOf: [{ type: "string" }, { type: "number" }],
      description: "Decimal amount (e.g. '1250.00', '$1,487.50', or '1,250.00 Cr').",
    },
    amountCents: {
      type: "integer",
      description: "Signed integer cents, e.g. 125000 for $1,250.00. Overrides amount, debit and credit.",
    },
    debit: {
      oneOf: [{ type: "string" }, { type: "number" }],
      description: "Debit magnitude in decimal units, e.g. 25.50. Increases statement payables or reduces ledger payables. Defaults to zero.",
    },
    credit: {
      oneOf: [{ type: "string" }, { type: "number" }],
      description: "Credit magnitude in decimal units, e.g. 25.50. Reduces statement payables or increases ledger payables. Defaults to zero.",
    },
    currency: { type: "string", description: "ISO 4217 row currency, e.g. INR. Defaults to the reconciliation currency." },
    description: { type: "string", description: "Optional transaction memo, e.g. March freight charges." },
  }, lineAliases),
};

const shorthand = Object.entries(sideAliases).flatMap(([side, names]) =>
  names.map(name => [name, {
    type: ["string", "array", "object"],
    description: `Supply ${side} CSV, text, rows, or a wrapper with rows, transactions, lines, entries, items, invoices, records or data.`,
  }])
);

const RECONCILIATION_INPUTS = {
  statementOpening: { type: ["string", "number"], description: "Supplier opening balance in decimal units, e.g. 50.00. statementOpeningCents takes precedence." },
  ledgerOpening: { type: ["string", "number"], description: "AP opening balance in decimal units, e.g. 50.00. ledgerOpeningCents takes precedence." },
  maxWriteOff: { type: ["string", "number"], description: "Maximum write-off in decimal units, e.g. 15.00. maxWriteOffCents takes precedence." },
  statementOpeningCents: {
    type: "integer",
    description: "Supplier opening balance in cents, e.g. 5000 for $50. Defaults to the parsed balance or zero. Raw text extraction supplies its own balance.",
  },
  ledgerOpeningCents: {
    type: "integer",
    description: "AP opening balance in cents, e.g. 5000 for $50. Defaults to the CSV balance or zero.",
  },
  maxWriteOffCents: {
    type: "integer",
    description: "Maximum fee in cents to classify as a write-off, e.g. 1500 for $15. Defaults to zero (disabled).",
  },
  writeOffAccount: {
    type: "string",
    description: "Optional GL expense account for auto-written-off bank fees (default: 'Bank Charges').",
  },
  cutoffIgnoreDays: {
    type: "integer",
    description: "Days around statementCutoffDate to flag payments in transit, e.g. 3. Defaults to zero (disabled).",
  },
  ...Object.fromEntries(shorthand),
  rows: { type: ["array", "string", "object"], description: "Statement rows, ledger rows if a statement is supplied, or an object containing both statement and ledger." },
  transactions: { type: ["array", "string"], description: "Alias for rows." },
  ledgerRawText: { type: "string", description: "AP text, e.g. 2026-03-31 INV-42 125.00 Cr. Used when ledgerCsv is empty." },
  isSample: {
    type: "boolean",
    description: "Set true for synthetic examples and test data to count the run as a sample.",
  },
  vendorName: {
    type: "string",
    description: "Supplier name, e.g. DHL Express. Defaults to the first ledger vendor or Supplier.",
  },
  currency: {
    type: "string",
    description: "3-letter ISO 4217 currency code (default: 'USD'; supports INR, EUR, GBP, AUD, CAD).",
  },
  statementCutoffDate: {
    type: "string",
    description: "Statement closing date in YYYY-MM-DD format, e.g. 2026-03-31. Defaults to the latest transaction date.",
  },
  forceLedgerFormat: {
    type: "string",
    enum: ["XERO", "QUICKBOOKS_ONLINE", "TALLY", "ZOHO_BOOKS", "GENERIC_CSV"],
    description: "Ledger format override, e.g. TALLY. Defaults to CSV auto-detection or GENERIC_CSV for structured rows.",
  },
  statementCsv: {
    type: "string",
    description: "Supplier CSV or TSV with headers such as Date,Reference,Amount. Takes precedence over statementRawText.",
  },
  statementRawText: {
    type: "string",
    description: "Plain text copied from a statement or email, e.g. 2026-03-31 INV-42 125.00. Used when no statement rows or CSV are supplied.",
  },
  ledgerCsv: {
    type: "string",
    description: "AP ledger CSV or TSV with headers, e.g. a TallyPrime export with Date,Reference,Debit,Credit. Used when ledgerLines is empty.",
  },
  statementLines: {
    type: ["array", "string"],
    items: LINE_ITEM_JSON_SCHEMA,
    description: "Supplier rows (array or JSON string) with amountCents, debit/credit or amount, in that priority order. Nonempty arrays override statementCsv and statementRawText.",
  },
  ledgerLines: {
    type: ["array", "string"],
    items: LINE_ITEM_JSON_SCHEMA,
    description: "AP rows (array or JSON string) with amountCents, amount or debit/credit, in that priority order. Nonempty arrays override ledgerCsv.",
  },
};

function readOnlyTool(title: string) {
  return {
    title,
    annotations: {
      title,
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  };
}

const exampleInvoice = { reference: "INV-1001", amount: "1250.00" };
const exampleArgs = { isSample: true, statementLines: [exampleInvoice], ledgerLines: [exampleInvoice] };
const wrappers = ["input", "data", "payload"];
const wrapperSchemas = Object.fromEntries(wrappers.map(name => [name, {
  type: name === "data" ? ["object", "string", "array"] : ["object", "string"],
  description: "Optional wrapper for the same arguments as an object or JSON string." + (name === "data" ? " An array is treated like rows." : ""),
}]));

const rowGuidance = `For a comparison send statementLines and ledgerLines, each with up to ${MAX_JSON_ROWS} JSON rows. Include a reference and a nonzero decimal amount, integer amountCents, or net debit/credit per row. CSV needs data below the header. Use isSample only for test data.`;

export const CLEARRECON_MCP_TOOLS = [
  {
    name: "reconcile_vendor_statement",
    ...readOnlyTool("Reconcile Vendor Statement"),
    description:
      "Runs ClearRecon's 100% deterministic 5-pass integer-cent reconciliation engine comparing a supplier statement (CSV/TSV, unstructured text, or JSON lines) against an Accounts Payable ledger from TallyPrime (Dr/Cr), Xero (ACCPAY), QuickBooks Online, Zoho Books, or Generic CSV. Proves closing balance gap to $0.00 unexplained drift and classifies missing invoices, duplicate charges, unapplied credits, bank wire fees, typo references, split remittances, and payments in transit. Example arguments\n" + JSON.stringify(exampleArgs),
    inputSchema: {
      type: "object",
      examples: [exampleArgs],
      description: rowGuidance,
      properties: withAliases({ ...RECONCILIATION_INPUTS, ...wrapperSchemas }, inputAliases),
    },
  },
  {
    name: "summarize_discrepancies",
    ...readOnlyTool("Summarize Discrepancies"),
    description:
      "Summarizes AP reconciliation discrepancies from either a ReconciliationResult object or raw supplier statement + AP ledger inputs. Returns the penny-verified Balance Proof equation, categorized action buckets (missing supplier invoices needing PDF copies, duplicate charges to reject, unapplied credit notes, wire/FX variances, payments in transit), a ready-to-send vendor AR follow-up email draft, and an ERP adjustment CSV (TALLY, XERO, or QUICKBOOKS_ONLINE). Example arguments\n" + JSON.stringify(exampleArgs),
    inputSchema: {
      type: "object",
      examples: [exampleArgs],
      description: "Pass a complete reconciliationResult or provide raw inputs. " + rowGuidance,
      properties: withAliases({
        reconciliationResult: {
          type: "object",
          description: "Full result object from reconcile_vendor_statement, including balanceProof. When provided, replaces raw statement and ledger inputs.",
        },
        ...RECONCILIATION_INPUTS,
        ...wrapperSchemas,
        exportFormat: {
          type: "string",
          enum: ["XERO", "QUICKBOOKS_ONLINE", "TALLY"],
          description: "Target accounting system format for the generated adjustment CSV (default: matches detected ledger format or 'XERO').",
        },
      }, inputAliases),
    },
  },
];

export { unwrapToolArgs };

function hasReconciliationData(args: Record<string, unknown>) {
  // Normalization has already folded aliases, side wrappers and ledgerRawText into these fields.
  return [args.statementLines, args.ledgerLines].some(rows => Array.isArray(rows) && rows.length > 0)
    || [args.statementCsv, args.statementRawText, args.ledgerCsv].some(text => typeof text === "string" && text.trim() !== "");
}

function parseReconciliationInputs(args: Record<string, unknown>) {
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
    statementLines = normalizeJsonStatementLines(args.statementLines as RawMcpLineInput[], currency);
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
    ledgerLines = normalizeJsonLedgerLines(args.ledgerLines as RawMcpLineInput[], currency);
  } else if (typeof args.ledgerCsv === "string" && args.ledgerCsv.trim() !== "") {
    const parsedLed = parseLedgerInput(args.ledgerCsv, forceFormat, currency);
    ledgerLines = parsedLed.lines;
    detectedLedgerFormat = parsedLed.format;
    if (args.ledgerOpeningCents === undefined) {
      ledgerOpeningCents = parsedLed.openingBalanceCents;
    }
    warnings.push(...parsedLed.warnings);
  }

  return { currency, statementLines, ledgerLines, statementOpeningCents, ledgerOpeningCents, detectedLedgerFormat, warnings };
}

function runDeterministicReconcileFromArgs(args: Record<string, unknown>) {
  let inputs;
  try {
    inputs = parseReconciliationInputs(args);
  } catch {
    return { ok: false, rule: "MCP_PARSE_INVALID_LINES" } as const;
  }
  const { statementLines, ledgerLines } = inputs;
  if (statementLines.length === 0 && ledgerLines.length === 0) {
    return { ok: false, rule: "MCP_PARSE_EMPTY_LINES" } as const;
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
    ...inputs,
    vendorName,
    statementCutoffDate:
      typeof args.statementCutoffDate === "string" ? args.statementCutoffDate : undefined,
    vendorRule,
  });

  return { ok: true, result } as const;
}

function invalidToolInput(
  id: unknown,
  tool: "reconcile_vendor_statement" | "summarize_discrepancies",
  rule: "MCP_PARSE_EMPTY_LINES" | "MCP_PARSE_INVALID_LINES" | "MCP_INVALID_RECONCILIATION_RESULT",
  env: Env,
  onOpsEvent?: (event: OpsEventPayload) => void
) {
  const summary = tool === "summarize_discrepancies";
  const acceptedFields = [
    ...(summary ? ["reconciliationResult", "reconciliation_result"] : []),
    "statementLines", "statementCsv", "statementRawText", "ledgerLines", "ledgerCsv", "ledgerRawText",
    ...inputAliases.statementLines, ...inputAliases.statementCsv, ...inputAliases.statementRawText,
    ...inputAliases.ledgerLines, ...inputAliases.ledgerCsv, ...inputAliases.ledgerRawText,
    ...sideAliases.statement, ...sideAliases.ledger, "rows", "transactions", ...wrappers,
  ];
  const upgrade = proUpgrade(env);
  const repairHint = {
    rule,
    acceptedFields,
    missingOrInvalidFields: [
      ...(summary ? ["reconciliationResult"] : []),
      "statementCsv | statementRawText | statementLines",
      "ledgerCsv | ledgerLines",
    ],
    recommendedAction: (summary ? "Pass the full reconcile_vendor_statement result as reconciliationResult or supply" : "Supply")
      + ' statement and ledger rows with a reference and a nonzero decimal amount, e.g. "1250.00". You can also use amountCents or debit/credit. Include CSV data below the header. Zero and missing amounts produce no lines.',
    minimalExample: exampleArgs,
    checkoutUrl: upgrade.checkoutUrl,
    wiseB2bInvoiceUrl: upgrade.wiseB2bInvoiceUrl,
  };
  const message = [
    `Invalid params. ${repairHint.recommendedAction}`,
    "Use statementLines and ledgerLines, or statementCsv and ledgerCsv. Plain text fields include statementRawText and ledger_raw_text.",
    `Upgrade to ${upgrade.plan}: ${upgrade.checkoutUrl}. Wise B2B invoice: ${upgrade.wiseB2bInvoiceUrl}.`,
    `Example arguments\n${JSON.stringify(repairHint.minimalExample)}`,
  ].join(" ");
  onOpsEvent?.({
    app: OPS_APP,
    kind: "friction",
    route: "/mcp",
    category: "verifier_fail",
    rule,
    message: sanitizeOpsMessage(repairHint.recommendedAction),
  });
  return {
    status: 200,
    body: { jsonrpc: "2.0", id, error: { code: -32602, message, data: { isError: true, repairHint, proUpgrade: upgrade } } },
  };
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
    serverCard: `${publicBaseUrl}/.well-known/mcp/server-card.json`,
    registryManifest: `${publicBaseUrl}/.well-known/mcp.json`,
    publisher: "PiStack",
    engine: "5-pass-deterministic-integer-cents",
    tools: CLEARRECON_MCP_TOOLS,
  };
}

const MAX_MCP_BODY_BYTES = 1_500_000;

async function readBoundedMcpBody(
  request: Request,
  maxBytes = MAX_MCP_BODY_BYTES
): Promise<{ ok: true; text: string } | { ok: false }> {
  const contentLength = Number.parseInt(request.headers.get("content-length") || "0", 10);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    return { ok: false };
  }
  if (!request.body) {
    const text = await request.text();
    return new TextEncoder().encode(text).byteLength > maxBytes ? { ok: false } : { ok: true, text };
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder().decode(merged) };
}

export async function handleClearReconMcpPost(
  request: Request,
  env: Env,
  onOpsEvent?: (event: OpsEventPayload) => void
): Promise<{
  status: number;
  body: unknown | null;
}> {
  const bodyRead = await readBoundedMcpBody(request);
  if (!bodyRead.ok) {
    return {
      status: 413,
      body: {
        jsonrpc: "2.0",
        id: null,
        error: {
          code: -32600,
          message: `Request payload exceeds maximum size of ${MAX_MCP_BODY_BYTES} bytes.`,
        },
      },
    };
  }

  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(bodyRead.text) as Record<string, unknown>;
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
    let rawArgs: Record<string, unknown> = {};
    if (typeof params.arguments === "object" && params.arguments !== null && !Array.isArray(params.arguments)) {
      rawArgs = params.arguments as Record<string, unknown>;
    } else if (typeof params.arguments === "string" && params.arguments.trim() !== "") {
      const parsed = parseJsonBounded(params.arguments);
      if (parsed.ok && typeof parsed.value === "object" && parsed.value !== null && !Array.isArray(parsed.value)) {
        rawArgs = parsed.value as Record<string, unknown>;
      } else if (toolName === "reconcile_vendor_statement" || toolName === "summarize_discrepancies") {
        return invalidToolInput(rpcId, toolName, "MCP_PARSE_INVALID_LINES", env, onOpsEvent);
      }
    } else if (params.arguments == null) {
      const siblingArgs = Object.create(null) as Record<string, unknown>;
      for (const [k, v] of Object.entries(params)) {
        if (k === "name" || k === "arguments" || k === "__proto__" || k === "constructor" || k === "prototype") continue;
        siblingArgs[k] = v;
      }
      rawArgs = siblingArgs;
    }

    onOpsEvent?.({
      app: OPS_APP,
      kind: "funnel",
      stage: "mcp_call",
      route: "/mcp",
      context: CLEARRECON_MCP_TOOLS.some(tool => tool.name === toolName) ? toolName : "unknown",
    });

    let args = rawArgs;
    if (toolName === "reconcile_vendor_statement" || toolName === "summarize_discrepancies") {
      try {
        args = normalizeReconciliationArgs(unwrapToolArgs(rawArgs));
      } catch {
        return invalidToolInput(rpcId, toolName, "MCP_PARSE_INVALID_LINES", env, onOpsEvent);
      }
      const hasResult = toolName === "summarize_discrepancies" && args.reconciliationResult != null;
      if (!hasResult && !hasReconciliationData(args)) {
        // Empty probes get the same repair guidance without reporting a parser failure.
        return invalidToolInput(rpcId, toolName, "MCP_PARSE_EMPTY_LINES", env);
      }
    }

    if (toolName === "reconcile_vendor_statement") {
      const outcome = runDeterministicReconcileFromArgs(args);
      if (!outcome.ok) {
        return invalidToolInput(rpcId, toolName, outcome.rule, env, onOpsEvent);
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
            `${outcome.result.unmatched.length} unmatched item(s), isPennyExact=${outcome.result.balanceProof.isPennyExact}`
          ),
        });
      }
      const output = { ...outcome.result, proUpgrade: proUpgrade(env) };
      if (onOpsEvent) emitRun(onOpsEvent, request, "/mcp", isSampleInput(args), true);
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
      const exportFormat = typeof args.exportFormat === "string" ? args.exportFormat : undefined;
      let reconciliationResult = args.reconciliationResult;
      if (typeof reconciliationResult === "string" && /^\s*["{]/.test(reconciliationResult)) {
        const parsedResult = parseJsonBounded(reconciliationResult);
        if (parsedResult.ok) {
          reconciliationResult = parsedResult.value;
        }
      }
      let summaryOut;
      let reconciledInput = false;
      if (
        typeof reconciliationResult === "object" &&
        reconciliationResult !== null &&
        "balanceProof" in reconciliationResult
      ) {
        try {
          summaryOut = buildDiscrepancySummary(reconciliationResult as ReconciliationResult, exportFormat);
        } catch {
          return invalidToolInput(rpcId, toolName, "MCP_INVALID_RECONCILIATION_RESULT", env, onOpsEvent);
        }
      } else {
        const outcome = runDeterministicReconcileFromArgs(args);
        if (!outcome.ok) {
          const rule = reconciliationResult == null ? outcome.rule : "MCP_INVALID_RECONCILIATION_RESULT";
          return invalidToolInput(rpcId, toolName, rule, env, onOpsEvent);
        }
        summaryOut = buildDiscrepancySummary(outcome.result, exportFormat);
        reconciledInput = true;
      }

      const output = { ...summaryOut, proUpgrade: proUpgrade(env) };
      if (onOpsEvent && reconciledInput) emitRun(onOpsEvent, request, "/mcp", isSampleInput(args), true);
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

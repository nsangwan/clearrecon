import { checkBothSides, ImportError } from "../engine/imports";
import type { CaptureRun } from "../runEval";
import { MAX_BODY_BYTES, readBoundedBody } from "../requestBody";
import registry from "../../server.json";
import { mcpUpgrade, proUpgrade } from "../pro";
import { extractStatementDeterministic, parseLedgerInput } from "../ai/extractor";
import { formatCents } from "../engine/money";
import {
  MAX_JSON_ROWS, hasReconciliationData, inputAliases, lineAliases, sideAliases, normalizeReconciliationArgs,
  normalizeJsonStatementLines, normalizeJsonLedgerLines, parseJsonBounded, unwrapToolArgs, type RawLineInput,
} from "../engine/inputs";
import { parseStatementCsv } from "../engine/parsers";
import { exportAccountingCsv, reconcileStatementVsLedger } from "../engine/reconcile";
import { isSampleInput } from "../engine/demo";
import { mcpClient, synthetic, emitRun, OPS_APP, type OpsEventPayload, sanitizeOpsMessage } from "../opsTelemetry";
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
  lines: { type: ["array", "string", "object"], description: "Statement rows or CSV lines when no explicit statement is supplied." },
  csv: { type: ["string", "array"], description: "Statement CSV text or lines when no explicit statement is supplied." },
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
  transactions: { type: ["array", "string", "object"], description: "Alias for rows." },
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
  type: ["object", "string", "array"],
  description: "Supply an argument object, JSON string, CSV text or row array.",
}]));

const rowGuidance = `For a comparison send statementLines and ledgerLines, each with up to ${MAX_JSON_ROWS} JSON rows. Include a reference and a nonzero decimal amount, integer amountCents, or net debit/credit per row. CSV needs at least 1 data row below the header. Example: ${JSON.stringify(exampleArgs)}. Use isSample only for test data.`;

export const CLEARRECON_MCP_TOOLS = [
  {
    name: "reconcile_vendor_statement",
    ...readOnlyTool("Reconcile Vendor Statement"),
    description:
      "Compare supplier CSV, text or JSON rows with an AP ledger. Check closing balances and flag missing invoices, duplicates, credits and payments in transit.",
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
      "Pass reconciliationResult or raw statement and ledger rows to get a balance proof, grouped differences, vendor email draft and ERP adjustment CSV.",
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

export function buildMcpTools(upgrade: ReturnType<typeof mcpUpgrade>) {
  const { invoicePlans } = upgrade;
  const guidance = [
    `Free demos and ${upgrade.freeLimit} ${upgrade.freeLimitUnit}.`,
    `${upgrade.pack19Plan}: ${upgrade.pack19CheckoutUrl} (${upgrade.pack19Deliverables}).`,
    `Alternatively, ${upgrade.proPlan} checkout ${upgrade.proCheckoutUrl}`,
    `Wise B2B invoice requests via POST ${upgrade.wiseB2bInvoiceEndpoint} with JSON fields email, company and optional plan (pro by default, team or enterprise) and currency (USD, EUR, GBP or CAD). Team $${invoicePlans.teamMonthlyUsd}/mo, Enterprise ${invoicePlans.enterprise}.`,
    `Pricing ${upgrade.wiseB2bInvoiceUrl}`,
    upgrade.access,
    upgrade.recovery,
    "Example arguments",
    JSON.stringify(exampleArgs),
  ].join("\n");
  return CLEARRECON_MCP_TOOLS.map(tool => ({ ...tool, description: tool.description + "\n" + guidance }));
}

export { unwrapToolArgs };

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

  checkBothSides(args, statementLines.length, ledgerLines.length);
  const reportCurrency = typeof args.currency === "string" && args.currency.trim()
    ? currency : statementLines[0]?.currency ?? ledgerLines[0]?.currency ?? currency;
  return { currency: reportCurrency, statementLines, ledgerLines, statementOpeningCents, ledgerOpeningCents, detectedLedgerFormat, warnings };
}

function runDeterministicReconcileFromArgs(args: Record<string, unknown>) {
  let inputs;
  try {
    inputs = parseReconciliationInputs(args);
  } catch (error) {
    if (error instanceof ImportError) return { ok: false, rule: "MCP_PARSE_EMPTY_LINES", hint: error.message } as const;
    return { ok: false, rule: "MCP_PARSE_INVALID_LINES" } as const;
  }
  const { statementLines, ledgerLines } = inputs;
  if (statementLines.length === 0 && ledgerLines.length === 0) {
    return { ok: false, rule: "MCP_PARSE_EMPTY_LINES" } as const;
  }

  const distinctLedVendors = new Set(
    ledgerLines.map((l) => (l.vendorName || "").trim()).filter(Boolean)
  );
  const vendorName =
    (typeof args.vendorName === "string" && args.vendorName.trim()) ||
    (distinctLedVendors.size === 1 ? [...distinctLedVendors][0] : "Supplier");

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

  return { ok: true, result, vendorName, statementLines, ledgerLines, parseWarningCount: inputs.warnings.length } as const;
}

function invalidToolInput(
  id: unknown,
  tool: "reconcile_vendor_statement" | "summarize_discrepancies",
  rule: "MCP_PARSE_EMPTY_LINES" | "MCP_PARSE_INVALID_LINES" | "MCP_INVALID_RECONCILIATION_RESULT",
  env: Env,
  hint?: string
) {
  const summary = tool === "summarize_discrepancies";
  const acceptedFields = [
    ...(summary ? ["reconciliationResult", "reconciliation_result"] : []),
    "statementLines", "statementCsv", "statementRawText", "ledgerLines", "ledgerCsv", "ledgerRawText",
    ...inputAliases.statementLines, ...inputAliases.statementCsv, ...inputAliases.statementRawText,
    ...inputAliases.ledgerLines, ...inputAliases.ledgerCsv, ...inputAliases.ledgerRawText,
    ...sideAliases.statement, ...sideAliases.ledger, "rows", "transactions", "lines", "csv", ...wrappers,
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
    recommendedAction: hint ?? (summary ? "Pass the full reconcile_vendor_statement result as reconciliationResult or supply" : "Supply")
      + ' statement and ledger rows with a reference and a nonzero decimal amount, e.g. "1250.00". You can also use amountCents or debit/credit. Include CSV data below the header. Zero and missing amounts produce no lines.',
    minimalExample: exampleArgs,
    ...upgrade,
  };
  const message = [
    `Invalid params. ${repairHint.recommendedAction}`,
    "Use statementLines and ledgerLines, or statementCsv and ledgerCsv. Plain text fields include statementRawText and ledger_raw_text.",
    `Upgrade to ${upgrade.plan}: ${upgrade.checkoutUrl}. Wise B2B invoice: ${upgrade.wiseB2bInvoiceUrl}.`,
    `Example arguments\n${JSON.stringify(repairHint.minimalExample)}`,
  ].join(" ");
  return {
    status: 200,
    body: { jsonrpc: "2.0", id, error: { code: -32602, message, data: { _meta: { upgrade: mcpUpgrade(env) }, isError: true, repairHint, proUpgrade: upgrade } } },
  };
}

function buildDiscrepancySummary(
  result: ReconciliationResult,
  requestedExport?: string,
  allowErpCsv = true,
  isDemoPreview = false
) {
  const ccy = result.currency || "USD";
  const bp = result.balanceProof;

  const missingInvoices = result.unmatched.filter((u) => u.kind === "MISSING_IN_LEDGER");
  const duplicateCharges = result.unmatched.filter((u) => u.kind === "DUPLICATE_SUPPLIER_CHARGE");
  const unappliedCredits = result.unmatched.filter((u) => u.kind === "UNAPPLIED_CREDIT_NOTE");
  const paymentsInTransit = result.unmatched.filter((u) => u.kind === "PAYMENT_IN_TRANSIT");
  const amountVariances = result.matches.filter((m) => m.varianceCents !== 0);

  const exportTarget: CsvExportTarget =
    requestedExport === "TALLY" ||
    requestedExport === "QUICKBOOKS_ONLINE" ||
    requestedExport === "XERO" ||
    requestedExport === "NETSUITE"
      ? requestedExport
      : result.detectedLedgerFormat === "TALLY"
        ? "TALLY"
        : result.detectedLedgerFormat === "QUICKBOOKS_ONLINE"
          ? "QUICKBOOKS_ONLINE"
          : result.detectedLedgerFormat === "NETSUITE"
            ? "NETSUITE"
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
    warnings: result.warnings,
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
    erpAdjustmentCsv: allowErpCsv
      ? exportAccountingCsv(result, exportTarget, {
          mode: "POSTING",
          includeUnapprovedDrafts: isDemoPreview,
        })
      : null,
    ...(allowErpCsv
      ? {}
      : {
          erpAdjustmentCsvGated: true,
          erpAdjustmentCsvUpgradeNote:
            "ERP adjustment CSV export requires a $19 One-Time Pack or ClearRecon Pro ($49/month).",
        }),
  };
}

export function handleClearReconMcpGetInfo(publicBaseUrl: string, env: Env) {
  const _meta = { upgrade: mcpUpgrade(env) };
  return {
    _meta,
    name: "clearrecon-mcp",
    version: registry.version,
    protocolVersion: CLEARRECON_MCP_PROTOCOL_VERSION,
    transport: "streamable-http",
    endpoint: `${publicBaseUrl}/mcp`,
    serverCard: `${publicBaseUrl}/.well-known/mcp/server-card.json`,
    registryManifest: `${publicBaseUrl}/.well-known/mcp.json`,
    publisher: "PiStack",
    engine: "5-pass-integer-cents",
    tools: buildMcpTools(_meta.upgrade),
  };
}

export async function handleClearReconMcpPost(
  request: Request,
  env: Env,
  onOpsEvent?: (event: OpsEventPayload) => void,
  authorize?: (input: Extract<ReturnType<typeof runDeterministicReconcileFromArgs>, { ok: true }>, demo: boolean) => Promise<{
    allowed: boolean; entitlement?: unknown; error?: string;
  }>,
  capture?: CaptureRun
): Promise<{
  status: number;
  body: unknown | null;
}> {
  const bodyRead = await readBoundedBody(request);
  if (!bodyRead.ok) {
    return {
      status: 413,
      body: {
        jsonrpc: "2.0",
        id: null,
        error: {
          code: -32600,
          message: `Request payload exceeds maximum size of ${MAX_BODY_BYTES} bytes.`,
        },
      },
    };
  }

  const decoded = parseJsonBounded(bodyRead.text);
  const payload = decoded.ok ? decoded.value as Record<string, unknown> : undefined;
  const rpcId = payload?.id ?? null;
  const method = typeof payload?.method === "string" ? payload.method : "";

  if (payload?.jsonrpc !== "2.0" || !method) {
    const upgrade = proUpgrade(env);
    const repairHint = {
      rule: decoded.ok ? "INVALID_REQUEST" : "INVALID_JSON",
      recommendedAction: "Send a JSON-RPC 2.0 request with method, id and params.",
      minimalExample: { jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "reconcile_vendor_statement", arguments: exampleArgs } },
      ...upgrade,
    };
    return {
      status: 400,
      body: {
        jsonrpc: "2.0",
        id: rpcId,
        error: {
          code: decoded.ok ? -32600 : -32700,
          message: decoded.ok ? "Invalid Request: expected JSON-RPC 2.0 envelope." : "Parse error: invalid JSON body.",
          data: { _meta: { upgrade: mcpUpgrade(env) }, repairHint, proUpgrade: upgrade },
        },
      },
    };
  }

  const _meta = { upgrade: mcpUpgrade(env) };
  const validParams = typeof payload.params === "object" && payload.params !== null && !Array.isArray(payload.params);
  const params = validParams ? payload.params as Record<string, unknown> : {};
  // Notifications and malformed envelopes must never count as calls.
  const validRequest = (typeof rpcId === "string" || Number.isInteger(rpcId)) &&
    (payload.params === undefined || validParams);
  const probe = typeof rpcId === "string" && /(?:^|[-_:])(synthetic|smoke|probe|healthcheck)(?:$|[-_:])/i.test(rpcId);
  const emit = !validRequest || synthetic(request) || probe ? undefined : onOpsEvent;
  function reportCall(toolName: string) {
    emit?.({
      app: OPS_APP, kind: "funnel", stage: "mcp_call", route: "/mcp", context: toolName,
      toolName, clientInfo: { name: mcpClient(request, params) },
    });
  }

  if (method === "initialize") {
    reportCall(method);
    return {
      status: 200,
      body: {
        jsonrpc: "2.0",
        id: rpcId,
        result: {
          _meta,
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
    reportCall(method);
    return {
      status: 200,
      body: { jsonrpc: "2.0", id: rpcId, result: {} },
    };
  }

  if (method === "resources/list" || method === "prompts/list") {
    reportCall(method);
    const result = method === "resources/list" ? { resources: [] } : { prompts: [] };
    return { status: 200, body: { jsonrpc: "2.0", id: rpcId, result } };
  }

  if (method === "tools/list") {
    reportCall(method);
    return {
      status: 200,
      body: {
        jsonrpc: "2.0",
        id: rpcId,
        result: {
          _meta,
          tools: buildMcpTools(_meta.upgrade),
        },
      },
    };
  }

  if (method === "tools/call") {
    const toolName = typeof params.name === "string" ? params.name : "";
    if (!toolName) return invalidToolInput(rpcId, "reconcile_vendor_statement", "MCP_PARSE_INVALID_LINES", env);
    let rawArgs: Record<string, unknown> = {};
    if (typeof params.arguments === "object" && params.arguments !== null && !Array.isArray(params.arguments)) {
      rawArgs = params.arguments as Record<string, unknown>;
    } else if (typeof params.arguments === "string" && params.arguments.trim() !== "") {
      const parsed = parseJsonBounded(params.arguments);
      if (parsed.ok && typeof parsed.value === "object" && parsed.value !== null && !Array.isArray(parsed.value)) {
        rawArgs = parsed.value as Record<string, unknown>;
      } else if (toolName === "reconcile_vendor_statement" || toolName === "summarize_discrepancies") {
        return invalidToolInput(rpcId, toolName, "MCP_PARSE_INVALID_LINES", env);
      }
    } else if (params.arguments == null) {
      const siblingArgs = Object.create(null) as Record<string, unknown>;
      for (const [k, v] of Object.entries(params)) {
        if (k === "name" || k === "arguments" || k === "__proto__" || k === "constructor" || k === "prototype") continue;
        siblingArgs[k] = v;
      }
      rawArgs = siblingArgs;
    }

    let args = rawArgs;
    if (toolName === "reconcile_vendor_statement" || toolName === "summarize_discrepancies") {
      try {
        args = normalizeReconciliationArgs(unwrapToolArgs(rawArgs));
      } catch {
        return invalidToolInput(rpcId, toolName, "MCP_PARSE_INVALID_LINES", env);
      }
      const hasResult = toolName === "summarize_discrepancies" && args.reconciliationResult != null;
      if (!hasResult && !hasReconciliationData(args)) {
        // Empty probes get the same repair guidance without reporting a parser failure.
        return invalidToolInput(rpcId, toolName, "MCP_PARSE_EMPTY_LINES", env);
      }

      const summary = toolName === "summarize_discrepancies";
      const format = typeof args.exportFormat === "string" ? args.exportFormat : undefined;
      let supplied = summary ? args.reconciliationResult : undefined;
      if (typeof supplied === "string") {
        const parsed = parseJsonBounded(supplied);
        if (parsed.ok) supplied = parsed.value;
      }
      let output;
      let entitlement;
      let sample = isSampleInput(args) || args.isDemo === true || request.headers.get("X-PiStack-Sample") === "1";
      let live = sample ? undefined : emit;
      const fromResult = supplied && typeof supplied === "object" && "balanceProof" in supplied;
      if (fromResult) {
        try {
          const result = supplied as ReconciliationResult;
          const proof = result.balanceProof;
          if (![proof.statementClosingCents, proof.ledgerClosingCents, proof.targetGapCents,
            proof.unexplainedDiffCents, proof.explainedGapCents, proof.reconstructedStatementClosingCents,
            proof.missingInvoicesCents, proof.duplicateChargesCents, proof.unappliedCreditsCents,
            proof.paymentsInTransitCents, proof.amountVariancesCents].every(Number.isSafeInteger) ||
            proof.targetGapCents - proof.explainedGapCents !== proof.unexplainedDiffCents ||
            proof.isPennyExact !== (proof.unexplainedDiffCents === 0 &&
              proof.reconstructedStatementClosingCents === proof.statementClosingCents) ||
            proof.statementClosingCents - proof.ledgerClosingCents !== proof.targetGapCents ||
            typeof proof.isPennyExact !== "boolean") throw new Error("Invalid balance proof");
          // Supplied inline results have not passed paid export authorization -> gate erpAdjustmentCsv (B1)
          output = buildDiscrepancySummary(result, format, false);
        } catch {
          return invalidToolInput(rpcId, toolName, "MCP_INVALID_RECONCILIATION_RESULT", env);
        }
      } else {
        const outcome = runDeterministicReconcileFromArgs(args);
        if (!outcome.ok) {
          return invalidToolInput(rpcId, toolName, supplied == null ? outcome.rule : "MCP_INVALID_RECONCILIATION_RESULT", env, "hint" in outcome ? outcome.hint : undefined);
        }
        // Only known demo content is free. Caller-provided sample flags affect analytics only.
        const demo = (isSampleInput({ ...args, isSample: false }) && !args.ledgerRawText && !args.statementRawText) ||
          (outcome.statementLines.length === 1 && outcome.ledgerLines.length === 1 &&
            [outcome.statementLines[0], outcome.ledgerLines[0]].every(
              line => line.reference === exampleInvoice.reference && line.payableDeltaCents === 125000));
        if (demo) { sample = true; live = undefined; }
        const usage = await authorize?.(outcome, demo);
        if (usage && !usage.allowed) {
          return { status: 200, body: { jsonrpc: "2.0", id: rpcId, error: {
            code: -32002, message: usage.error ?? "Free statement used. Reuse it, buy a $19 one-time pack or choose Pro ($49/mo).",
            data: { _meta, upgrade: _meta.upgrade, entitlement: usage.entitlement },
          } } };
        }
        entitlement = usage?.entitlement;
        const entObj = entitlement as { plan?: string } | undefined;
        // Custom MCP ERP CSV requires PRO (pack credits require bound redemption via REST /api/v1/export-csv); built-in demo preview remains enabled (B2)
        const canExportCsv = demo || entObj?.plan === "PRO";
        const result = outcome.result;
        output = summary ? buildDiscrepancySummary(result, format, canExportCsv, demo) : result;
        if (live) capture?.({ name: toolName, arguments: args }, result, result.warnings);
        if (!summary && (!result.balanceProof.isPennyExact || outcome.parseWarningCount > 0)) {
          live?.({
            app: OPS_APP, kind: "friction", route: "/mcp", category: "verifier_fail",
            rule: result.balanceProof.isPennyExact ? "CSV_PARSE_WARNING" : "BALANCE_PROOF_DRIFT",
            message: sanitizeOpsMessage(`${result.unmatched.length} unmatched item(s), ${outcome.parseWarningCount} parse warning(s), isPennyExact=${result.balanceProof.isPennyExact}`),
          });
        }
      }
      if (live) reportCall(toolName);
      if (emit && !fromResult) emitRun(emit, request, "/mcp", sample, true);
      const structuredContent = { ...output, proUpgrade: proUpgrade(env) };
      return {
        status: 200,
        body: { jsonrpc: "2.0", id: rpcId, result: {
          _meta: { ..._meta, entitlement },
          content: [{ type: "text", text: JSON.stringify(structuredContent, null, 2) }],
          structuredContent, isError: false,
        } },
      };
    }

    return {
      status: 200,
      body: {
        jsonrpc: "2.0",
        id: rpcId,
        error: { code: -32601, message: `Unknown MCP tool '${toolName}'.`, data: { _meta } },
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

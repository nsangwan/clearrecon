import { mt940Tag } from "../engine/mt940";
import { checkedClosing, checkSource, ImportError, LedgerImportError, importHelp } from "../engine/imports";
import { parseMoneyToCents, parseMoneyWithDrCr } from "../engine/money";
import { normalizeDate, normalizeInvoiceRef } from "../engine/normalize";
import { parseLedgerCsv, parseStatementCsv, type ParsedLedgerResult } from "../engine/parsers";
import type { LedgerSourceFormat, SourceVerificationStatus, StatementLineType, SupplierStatementLine } from "../engine/types";

export interface ExtractedStatementPayload {
  importId?: string;
  vendorName?: string;
  currency: string;
  statementCutoffDate?: string;
  openingBalanceCents: number;
  openingBalanceExplicit?: boolean;
  extractedClosingBalanceCents?: number;
  computedClosingBalanceCents: number;
  balanceDiscrepancyCents: number;
  balanceEquationVerified: boolean;
  sourceVerificationStatus: SourceVerificationStatus;
  extractionMethod:
    | "WORKERS_AI_LLAMA_3_3_70B"
    | "DETERMINISTIC_MT940"
    | "DETERMINISTIC_TABULAR_CSV"
    | "DETERMINISTIC_REGEX_PARSER"
    | "DETERMINISTIC_VERIFIED_FALLBACK";
  tokensUsed: number;
  lines: SupplierStatementLine[];
  warnings: string[];
  unparsedTransactionRows?: number;
}

function isAgingSummaryHeader(line: string): boolean {
  let hits = 0;
  if (/\bcurrent\b/i.test(line)) hits++;
  if (/\b(?:1\s*[-–]\s*30|0\s*[-–]\s*30|30\s*days?)\b/i.test(line)) hits++;
  if (/\b(?:31\s*[-–]\s*60|60\s*days?)\b/i.test(line)) hits++;
  if (/\b(?:61\s*[-–]\s*90|90\s*days?)\b/i.test(line)) hits++;
  if (/\b(?:90\+|over\s+90|91\+|120\+?)\b/i.test(line)) hits++;
  return hits >= 3;
}

function isPageHeaderNoise(line: string): boolean {
  return (
    /^page\s+\d+\s+of\s+\d+\b/i.test(line) ||
    /^statement\s+of\s+account\b.*\bcontinued\b/i.test(line)
  );
}

function computeVerificationStatus(
  extractedClosingCents: number | undefined,
  computedClosingCents: number,
  hasLines: boolean
): { status: SourceVerificationStatus; verified: boolean } {
  if (!hasLines) return { status: "INCOMPLETE", verified: false };
  if (extractedClosingCents === undefined) {
    return { status: "NO_SOURCE_CLOSING", verified: false };
  }
  if (extractedClosingCents === computedClosingCents) {
    return { status: "VERIFIED", verified: true };
  }
  return { status: "MISMATCH", verified: false };
}

function inferCurrencyFromText(rawText: string, fallback = "USD"): string {
  const codeMatch = rawText.match(/\bCurrency\s*[:=-]?\s*(USD|GBP|EUR|INR|AUD|CAD|NZD|SGD)\b/i);
  if (codeMatch) return codeMatch[1].toUpperCase();
  if (rawText.includes("£") || /\bGBP\b/.test(rawText)) return "GBP";
  if (rawText.includes("€") || /\bEUR\b/.test(rawText)) return "EUR";
  if (rawText.includes("₹") || /\bINR\b/.test(rawText)) return "INR";
  return fallback.toUpperCase();
}

function inferVendorFromText(rawText: string): string | undefined {
  const patterns = [
    /STATEMENT\s+OF\s+ACCOUNT\s*[—–:-]\s*([^\n|]+)/i,
    /(?:Vendor|Supplier|From)\s*:\s*([^\n|]+)/i,
  ];
  for (const pat of patterns) {
    const m = rawText.match(pat);
    if (m && m[1]?.trim()) {
      return m[1].trim();
    }
  }
  const nonEmptyLines = rawText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (nonEmptyLines.length >= 2) {
    const first = nonEmptyLines[0];
    const headerContext = nonEmptyLines.slice(1, 4).join(" ");
    if (
      first.length >= 3 &&
      first.length <= 80 &&
      !/\d/.test(first) &&
      !/^(?:vendor|supplier|account|customer)?\s*statement\b/i.test(first) &&
      !/^(?:date|invoice|ref|type|opening|closing|bill\s+to)\b/i.test(first) &&
      /\b(?:statement|account|bill\s+to|remit\s+to)\b/i.test(headerContext)
    ) {
      return first;
    }
  }
  return undefined;
}

function inferCutoffFromText(rawText: string): string | undefined {
  const m = rawText.match(
    /(?:Statement\s+(?:Cutoff|Date|As\s+Of)|Period\s+Ending|Closing\s+Date)\s*[:=-]?\s*([0-9]{1,4}[\s./-][A-Za-z0-9]{1,9}[\s./-][0-9]{2,4})/i
  );
  if (m && m[1]) {
    const norm = normalizeDate(m[1].trim());
    if (norm !== "1970-01-01") return norm;
  }
  return undefined;
}

function extractBalanceFromLabeledLine(line: string, labelRegex: RegExp, ledger: boolean): number | undefined {
  const labelMatch = line.match(labelRegex);
  if (!labelMatch || labelMatch.index === undefined) return undefined;
  let tail = line.slice(labelMatch.index + labelMatch[0].length);
  // Strip recognized date metadata and connector words (as of, on, at, dated) so years/days are never parsed as money.
  // B1 (R17): NEVER strip a leading minus sign attached to a monetary value (e.g. "-€150,00" or "-150.00")!
  // Only strip a hyphen when it is clearly a presentation separator followed by whitespace (" - ").
  tail = tail
    .replace(/\b\d{4}[-/.]\d{1,2}[-/.]\d{1,2}\b/g, " ")
    .replace(/\b\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}\b/g, " ")
    .replace(/\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d{1,2},?\s+\d{2,4}\b/gi, " ")
    .replace(/\b\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?,?\s+\d{2,4}\b/gi, " ")
    .replace(/^(?:\s+|\(\s*\)|[:—–=,]|-(?=\s)|\b(?:as\s+of|on|at|dated|for|is|was)\b)+/gi, "")
    .replace(/[\u00A0\u202F ]+/g, " ")
    .trim();
  if (!tail || !/\d/.test(tail)) return undefined;
  // Validate the ENTIRE remaining monetary field via parseMoneyWithDrCr (never match a partial suffix inside a malformed field like €1_150,00!).
  try {
    const parsed = parseMoneyWithDrCr(tail);
    return parsed.drCr === (ledger ? "DR" : "CR") ? -Math.abs(parsed.cents) : parsed.cents;
  } catch {
    return undefined;
  }
}

function extractOpeningAndClosingTotals(rawText: string, ledger: boolean): {
  openingCents: number;
  openingExplicit: boolean;
  unparseableOpening: boolean;
  closingCents?: number;
  unparseableClosing: boolean;
} {
  const openingValues = new Set<number>();
  const explicitClosingValues = new Set<number>();
  const genericDueValues = new Set<number>();
  let unparseableOpening = false;
  let unparseableClosing = false;

  const openLabel = /\b(?:Opening\s+Balance|Balance\s+Brought\s+Forward|Balance\s+B\/F)\b/i;
  // B2 (R17): Give explicit closing-balance labels strict precedence over generic payment-demand labels ("Total Due"),
  // keep malformed flags sticky, and detect conflicting values across repeated labels.
  const explicitCloseLabel = /\b(?:Closing\s+Balance(?:\s+Due)?|Ending\s+Balance|Balance\s+C\/F)\b/i;
  const genericDueLabel = /\b(?:Statement\s+Total\s+Due|Total\s+Amount\s+Due|Total\s+Due)\b/i;

  for (const rawLine of rawText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (openLabel.test(line)) {
      const parsedOpen = extractBalanceFromLabeledLine(line, openLabel, ledger);
      if (parsedOpen !== undefined) {
        openingValues.add(parsedOpen);
      } else {
        unparseableOpening = true;
      }
    }
    if (explicitCloseLabel.test(line)) {
      const parsedClose = extractBalanceFromLabeledLine(line, explicitCloseLabel, ledger);
      if (parsedClose !== undefined) {
        explicitClosingValues.add(parsedClose);
      } else {
        unparseableClosing = true;
      }
    } else if (genericDueLabel.test(line)) {
      const parsedDue = extractBalanceFromLabeledLine(line, genericDueLabel, ledger);
      if (parsedDue !== undefined) {
        genericDueValues.add(parsedDue);
      } else {
        unparseableClosing = true;
      }
    }
  }

  if (openingValues.size > 1) unparseableOpening = true;
  const openingExplicit = openingValues.size === 1 && !unparseableOpening;
  const openingCents = openingExplicit ? [...openingValues][0] : 0;

  let closingCents: number | undefined;
  if (explicitClosingValues.size > 1) {
    unparseableClosing = true;
  } else if (explicitClosingValues.size === 1) {
    closingCents = [...explicitClosingValues][0];
  } else if (genericDueValues.size > 1) {
    unparseableClosing = true;
  } else if (genericDueValues.size === 1) {
    closingCents = [...genericDueValues][0];
  }

  return { openingCents, openingExplicit, unparseableOpening, closingCents, unparseableClosing };
}

/**
 * Deterministic regex & fixed-width statement parser for unstructured PDF text, OCR dumps, and email statements.
 */
export function extractStatementDeterministic(
  rawText: string,
  defaultCurrency = "USD"
): ExtractedStatementPayload {
  return extractTransactions(rawText, defaultCurrency, false);
}

export function parseLedgerInput(
  text: string,
  format?: LedgerSourceFormat,
  currency = "USD",
  targetVendorName?: string
): ParsedLedgerResult {
  try {
    return readLedger(text, format, currency, targetVendorName);
  } catch (error) {
    if (error instanceof ImportError) throw new LedgerImportError(error.message);
    throw error;
  }
}

function readLedger(text: string, format: LedgerSourceFormat | undefined, currency: string, targetVendorName?: string): ParsedLedgerResult {
  const parsed = parseLedgerCsv(text, format, currency, targetVendorName);
  if (parsed.lines.length) return parsed;

  const extracted = extractTransactions(text, currency, true);
  if (!extracted.lines.length) return parsed;
  return {
    format: parsed.format,
    openingBalanceCents: extracted.openingBalanceCents,
    warnings: extracted.warnings,
    lines: extracted.lines.map(({ debitCents, creditCents, ...line }, i) => ({
      ...line, id: `led-${i + 1}`, sourceFormat: parsed.format,
    })),
  };
}

const UTF8_ENCODER = new TextEncoder();
export function utf8ByteLength(text: string): number {
  return UTF8_ENCODER.encode(text).length;
}

function looksLikeUnparsedTransactionRow(rawLine: string): boolean {
  const trimmed = rawLine.trim();
  if (!trimmed || trimmed.length < 6) return false;
  // Require at least one digit (covers currency symbols, ISO codes, decimals, and bare whole numbers like "50").
  if (!/\d/.test(trimmed)) return false;
  // Ignore obvious non-transaction metadata lines (page numbers, phone/fax/tax IDs, postal codes, pure headers).
  if (
    /^(?:page\s+\d+|tel(?:ephone)?|phone|fax|gstin|vat|tin|abn|ein|iban|swift|bic|account\s*(?:no|number|#)|statement\s*(?:date|period|no|#))\b/i.test(
      trimmed
    )
  ) {
    return false;
  }
  // Any skipped row containing a transaction keyword, document reference, or date alongside a number is an unresolved candidate.
  const hasTxnSignal =
    /\b(?:invoice|inv|bill|credit\s*(?:note|memo)|debit\s*note|payment|pmt|pay|wire|ach|eft|cheque|check|remittance|receipt|charge|refund)\b/i.test(
      trimmed
    ) ||
    /\b(?:INV|CM|CN|CRN|PMT|CHK|ACH)[-_#]?\d+\b/i.test(trimmed) ||
    /\b(?:\d{4}-\d{2}-\d{2}|\d{1,2}[/-]\d{1,2}[/-]\d{2,4}|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+\d{1,2})\b/i.test(
      trimmed
    );
  return hasTxnSignal;
}

function extractTransactions(rawText: string, defaultCurrency: string, ledger: boolean): ExtractedStatementPayload {
  checkSource(rawText);
  const currency = inferCurrencyFromText(rawText, defaultCurrency);
  const vendorName = inferVendorFromText(rawText);
  const statementCutoffDate = inferCutoffFromText(rawText);
  const { openingCents, openingExplicit, unparseableOpening, closingCents, unparseableClosing } =
    extractOpeningAndClosingTotals(rawText, ledger);

  // Check if input is actually delimited CSV or TSV first
  const nonEmptyLines = rawText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const commaOrTabRich = nonEmptyLines.filter((l) => l.includes(",") || l.includes("\t") || l.includes(";"));
  if (!ledger && (mt940Tag.test(rawText) || commaOrTabRich.length >= 2 || nonEmptyLines[0]?.includes("|") || nonEmptyLines.length === 1)) {
    const csvParsed = parseStatementCsv(rawText, defaultCurrency);
    if (csvParsed.lines.length > 0) {
      const open = mt940Tag.test(rawText) ? csvParsed.openingBalanceCents : csvParsed.openingBalanceCents || openingCents;
      const close = csvParsed.extractedClosingBalanceCents ?? closingCents;
      const computed = checkedClosing(open, csvParsed.lines);
      const diff = close !== undefined ? close - computed : 0;
      if (diff !== 0) {
        throw new ImportError("Check opening and closing balances against the sum of all signed amounts.");
      }
      const currencies = new Set(csvParsed.lines.map(line => line.currency));
      if (currencies.size !== 1) throw new ImportError("Split the table by currency. " + importHelp);
      let ver = computeVerificationStatus(close, computed, csvParsed.lines.length > 0);
      const tabularWarnings = [...csvParsed.warnings];
      if (unparseableOpening) {
        tabularWarnings.push(
          "Incomplete statement coverage: labeled opening balance could not be parsed unambiguously. Source verification withheld."
        );
        ver = { verified: false, status: "INCOMPLETE" };
      }
      if (unparseableClosing || csvParsed.hasIncompleteControlTotals) {
        if (unparseableClosing) {
          tabularWarnings.push(
            "Incomplete statement coverage: labeled closing balance could not be parsed unambiguously. Source verification withheld."
          );
        }
        ver = { verified: false, status: "INCOMPLETE" };
      }
      return {
        vendorName,
        currency: csvParsed.lines[0].currency,
        statementCutoffDate,
        openingBalanceCents: open,
        openingBalanceExplicit: openingExplicit || csvParsed.openingBalanceCents !== 0,
        extractedClosingBalanceCents: close,
        computedClosingBalanceCents: computed,
        balanceDiscrepancyCents: diff,
        balanceEquationVerified: ver.verified,
        sourceVerificationStatus: ver.status,
        extractionMethod: mt940Tag.test(rawText) ? "DETERMINISTIC_MT940" : "DETERMINISTIC_TABULAR_CSV",
        tokensUsed: 0,
        lines: csvParsed.lines,
        warnings: tabularWarnings,
      };
    }
  }

  const lines: SupplierStatementLine[] = [];
  const warnings: string[] = [];

  // Match transaction lines starting with a date token
  const datePrefixRegex =
    /^(\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}[\s./-][A-Za-z]{3,9}[\s./,-]+\d{2,4}|[A-Za-z]{3,9}\s+\d{1,2},?\s+\d{2,4}|\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4})\s+(.+)$/;

  let seq = 1;
  let skipNextAgingRow = false;
  let unparsedTransactionRows = 0;
  const unparsedSamples: string[] = [];
  for (const rawLine of nonEmptyLines) {
    if (isPageHeaderNoise(rawLine)) {
      continue;
    }
    if (isAgingSummaryHeader(rawLine)) {
      skipNextAgingRow = true;
      continue;
    }
    if (skipNextAgingRow) {
      skipNextAgingRow = false;
      // Only skip the immediate numeric aging bucket row if it has >= 3 monetary tokens and no date prefix
      const amtTokens = rawLine.match(/[$£€₹]?\s*\d[\d,]*\.\d{2}/g);
      if (amtTokens && amtTokens.length >= 3 && !datePrefixRegex.test(rawLine)) {
        continue;
      }
    }
    if (
      /\b(?:opening\s+balance|closing\s+balance|ending\s+balance|balance\s+b\/f|balance\s+c\/f|statement\s+cutoff)\b/i.test(
        rawLine
      )
    ) {
      continue;
    }

    const dm = rawLine.match(datePrefixRegex);
    // Accept compact reference/amount pairs without treating prose or totals as rows.
    const compact = (dm?.[2] ?? rawLine).match(
      /^(?:(Invoice|Bill|Payment|Credit Note)\s+)?([A-Za-z#][A-Za-z_#/-]*\d[\w#/-]*)(?:\s*[:—–-]\s*|\s+)((?:(?:USD|EUR|GBP|INR|AUD|CAD|NZD|SGD|CHF)\s+)?[+-]?\(?[$£€₹¥]?\s*\d+(?:[.,]\d{2,3})*(?:[.,]\d{1,2})?\)?(?:\s*(?:USD|EUR|GBP|INR|AUD|CAD|NZD|SGD|CHF))?(?:\s+(?:DR|CR)\.?)?)$/i
    );
    if (!dm && !compact) {
      if (looksLikeUnparsedTransactionRow(rawLine)) {
        unparsedTransactionRows++;
        if (unparsedSamples.length < 3) unparsedSamples.push(rawLine.slice(0, 80));
      }
      continue;
    }
    const normDate = normalizeDate(dm?.[1]);
    if (dm && normDate === "1970-01-01") {
      if (looksLikeUnparsedTransactionRow(rawLine)) {
        unparsedTransactionRows++;
        if (unparsedSamples.length < 3) unparsedSamples.push(rawLine.slice(0, 80));
      }
      continue;
    }

    let rest = dm?.[2].trim() ?? rawLine;

    // Extract trailing monetary token (e.g. "$1,250.00 DR", "-$1,130.00 CR", "($195.00)", "1.250,50", "485")
    // If line has a running balance at the very end (two trailing monetary amounts), inspect last 1-2 amounts
    const amountRegex =
      /((?:(?:USD|EUR|GBP|INR|AUD|CAD|NZD|SGD|CHF)\s+)?[+-]?\(?[$£€₹¥]?\s*\d[\d,.]*(?:[.,]\d{1,2})?\)?(?:\s*(?:USD|EUR|GBP|INR|AUD|CAD|NZD|SGD|CHF))?(?:\s*(?:DR|CR)\.?)?)\s*$/i;
    let amountToken: string;
    if (compact) {
      amountToken = compact[3];
      rest = compact[2];
    } else {
      const trailingMatch = rest.match(amountRegex);
      if (!trailingMatch) {
        if (looksLikeUnparsedTransactionRow(rawLine)) {
          unparsedTransactionRows++;
          if (unparsedSamples.length < 3) unparsedSamples.push(rawLine.slice(0, 80));
        }
        continue;
      }
      amountToken = trailingMatch[1].trim();
      rest = rest.slice(0, trailingMatch.index).trim();
    }

    // Check if there was a second-to-last monetary column (meaning last column was Running Balance!)
    const secondAmountMatch = rest.match(
      /\s+([+-]?\(?[$£€₹¥]?\s*\d[\d,.]*[.,]\d{2}\)?(?:\s*(?:DR|CR)\.?)?)\s*$/i
    );
    let effectiveAmountToken = amountToken;
    if (secondAmountMatch) {
      // Only treat trailing column as running balance if rest before secondAmountMatch still has a doc ref!
      const beforeSecond = rest.slice(0, secondAmountMatch.index).trim();
      if (beforeSecond.length >= 3) {
        effectiveAmountToken = secondAmountMatch[1].trim();
        rest = beforeSecond;
      }
    }

    let parsedAmt;
    try {
      parsedAmt = parseMoneyWithDrCr(effectiveAmountToken);
    } catch {
      if (looksLikeUnparsedTransactionRow(rawLine)) {
        unparsedTransactionRows++;
        if (unparsedSamples.length < 3) unparsedSamples.push(rawLine.slice(0, 80));
      }
      continue;
    }
    const amountCents = Math.abs(parsedAmt.cents);
    if (amountCents === 0) continue;

    // Extract reference (first whitespace-delimited token)
    const refMatch = rest.match(/^([A-Za-z0-9#/_-]+)\s*(.*)$/);
    const reference = refMatch ? refMatch[1].trim() : `LINE-${seq}`;
    let remainder = refMatch ? refMatch[2].trim() : rest;

    // Determine type from explicit keyword or DR/CR/sign/ref prefix
    let type: StatementLineType = "INVOICE";
    const typeKeywordMatch = remainder.match(
      /^(Tax\s+Invoice|Invoice|Credit\s+Note|Credit\s+Memo|Debit\s+Note|Payment|Remittance|Wire|Bill)\b\s*[-:—]?\s*/i
    );
    let explicitType = compact?.[1]?.toUpperCase() ?? "";
    if (typeKeywordMatch) {
      explicitType = typeKeywordMatch[1].toUpperCase();
      remainder = remainder.slice(typeKeywordMatch[0].length).trim();
    }

    if (
      explicitType.includes("CREDIT") ||
      /^(?:CN|CRN|CM)[-_#\d]/i.test(reference) ||
      /\bcredit\s*(?:note|memo)\b/i.test(remainder)
    ) {
      type = "CREDIT_NOTE";
    } else if (
      explicitType.includes("PAYMENT") ||
      explicitType.includes("REMITTANCE") ||
      explicitType.includes("WIRE") ||
      /^(?:PMT|PAY|WIRE|ACH|CHQ|REM)[-_#\d]/i.test(reference)
    ) {
      type = "PAYMENT";
    } else if (parsedAmt.drCr === (ledger ? "DR" : "CR") || parsedAmt.cents < 0) {
      type = /^(?:CN|CRN|CM)/i.test(reference) ? "CREDIT_NOTE" : "PAYMENT";
    } else {
      type = "INVOICE";
    }

    const payableDeltaCents = type === "INVOICE" ? amountCents : -amountCents;

    lines.push({
      id: `stmt-${seq++}`,
      date: normDate,
      reference,
      normalizedRef: normalizeInvoiceRef(reference),
      type,
      amountCents,
      payableDeltaCents,
      debitCents: type === "INVOICE" ? amountCents : undefined,
      creditCents: type !== "INVOICE" ? amountCents : undefined,
      currency,
      description: remainder || undefined,
    });
  }

  const computedClosing =
    openingCents + lines.reduce((acc, l) => acc + l.payableDeltaCents, 0);
  const discrepancy = closingCents !== undefined ? closingCents - computedClosing : 0;
  let ver = computeVerificationStatus(closingCents, computedClosing, lines.length > 0);

  if (unparseableOpening) {
    warnings.push(
      "Incomplete statement coverage: labeled opening balance could not be parsed unambiguously. Source verification withheld."
    );
    ver = { verified: false, status: "INCOMPLETE" };
  }
  if (unparseableClosing) {
    warnings.push(
      "Incomplete statement coverage: labeled closing balance could not be parsed unambiguously. Source verification withheld."
    );
    ver = { verified: false, status: "INCOMPLETE" };
  }

  if (unparsedTransactionRows > 0) {
    warnings.push(
      `Incomplete statement coverage: ${unparsedTransactionRows} transaction-like row(s) could not be parsed (${unparsedSamples.join(" | ")}). Source verification withheld.`
    );
    ver = { verified: false, status: "INCOMPLETE" };
  }

  if (lines.length === 0) {
    warnings.push("No structured statement lines matched deterministic date/amount patterns.");
  } else if (closingCents !== undefined && discrepancy !== 0) {
    warnings.push(
      `Extracted lines sum to ${computedClosing} cents vs stated closing balance ${closingCents} cents (diff: ${discrepancy} cents).`
    );
  }

  return {
    vendorName,
    currency,
    statementCutoffDate,
    openingBalanceCents: openingCents,
    openingBalanceExplicit: openingExplicit,
    extractedClosingBalanceCents: closingCents,
    computedClosingBalanceCents: computedClosing,
    balanceDiscrepancyCents: discrepancy,
    balanceEquationVerified: ver.verified,
    sourceVerificationStatus: ver.status,
    extractionMethod: "DETERMINISTIC_REGEX_PARSER",
    tokensUsed: 0,
    lines,
    warnings,
    unparsedTransactionRows,
  };
}

interface AiExtractedLineRaw {
  date?: string;
  reference?: string;
  type?: string;
  amount?: string | number;
  currency?: string;
  description?: string;
}

interface AiExtractionJson {
  vendorName?: string;
  currency?: string;
  statementCutoffDate?: string;
  openingBalance?: string | number;
  closingBalance?: string | number;
  lines?: AiExtractedLineRaw[];
}

export interface WorkersAiRunner {
  run(model: string, inputs: Record<string, unknown>): Promise<unknown>;
}

/**
 * Hybrid 2027 Unstructured Statement Extractor:
 * Calls Cloudflare Workers AI (@cf/meta/llama-3.3-70b-instruct-fp8-fast) when available and under workspace
 * monthly token cap, then enforces 100% deterministic integer-cent balance-equation verification with
 * automatic fallback to our deterministic tabular/regex parser!
 */
export const MAX_AI_EXTRACTION_BYTES = 4_000;
export const AI_EXTRACTION_MAX_OUTPUT_TOKENS = 1_800;
const AI_EXTRACTION_PROMPT_FRAMING_BYTES = 1_100;

/**
 * Byte-based upper-bound token reservation for unstructured statement extraction.
 * Uses UTF-8 byte length (1 byte = 1 token worst-case in byte-level BPE) + prompt/framing bytes + max_tokens output cap.
 */
export function estimateExtractionReservationTokens(rawText: string): number {
  const effectiveBytes = Math.min(utf8ByteLength(rawText), MAX_AI_EXTRACTION_BYTES);
  return AI_EXTRACTION_PROMPT_FRAMING_BYTES + effectiveBytes + AI_EXTRACTION_MAX_OUTPUT_TOKENS;
}

export async function extractUnstructuredStatement(options: {
  rawText: string;
  defaultCurrency?: string;
  ai?: WorkersAiRunner;
  allowAi?: boolean;
}): Promise<ExtractedStatementPayload> {
  const defaultCurrency = (options.defaultCurrency || "USD").toUpperCase();
  const deterministic = extractStatementDeterministic(options.rawText, defaultCurrency);

  // B1 (R11): Whenever deterministic extraction (CSV, MT940, or regex) has independently verified
  // source coverage and balance equation, return it immediately — never burn AI tokens or allow AI to alter verified facts.
  if (
    deterministic.lines.length > 0 &&
    deterministic.balanceEquationVerified &&
    deterministic.sourceVerificationStatus === "VERIFIED"
  ) {
    return deterministic;
  }

  // Never pass a truncated statement to Workers AI (B1: prevents omitting offsetting transactions while still returning VERIFIED).
  if (
    !options.ai ||
    options.allowAi === false ||
    !/\d/.test(options.rawText) ||
    utf8ByteLength(options.rawText) > MAX_AI_EXTRACTION_BYTES ||
    /^(?:date|reference|ref|invoice)[,;\t]/im.test(options.rawText)
  ) {
    return deterministic;
  }

  const systemPrompt = `You extract supplier statement lines into strict JSON.
Return ONLY a JSON object matching:
{
  "vendorName": "string",
  "currency": "USD",
  "statementCutoffDate": "YYYY-MM-DD",
  "openingBalance": "0.00",
  "closingBalance": "3752.50",
  "lines": [
    {
      "date": "YYYY-MM-DD",
      "reference": "INV-00842",
      "type": "INVOICE" | "CREDIT_NOTE" | "PAYMENT",
      "amount": "1250.00",
      "description": "string"
    }
  ]
}
Rules:
- "amount" must be the positive decimal string magnitude (e.g. "1487.50").
- Use "INVOICE" for bills/charges/debits, "CREDIT_NOTE" for credit memos/returns, "PAYMENT" for payments/wires/remittances.
- Never omit duplicate invoice lines if the vendor listed them twice.`;

  const fullText = options.rawText;
  const conservativeInputTokens = utf8ByteLength(systemPrompt) + utf8ByteLength(fullText) + 200;
  let capturedTokensUsed = 0;

  try {
    const rawResp = await options.ai.run("@cf/meta/llama-3.3-70b-instruct-fp8-fast", {
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: fullText },
      ],
      temperature: 0,
      max_tokens: AI_EXTRACTION_MAX_OUTPUT_TOKENS,
    });

    const respObj =
      typeof rawResp === "object" && rawResp !== null
        ? (rawResp as { response?: unknown; usage?: { total_tokens?: number } })
        : {};
    const textOut =
      typeof respObj.response === "string"
        ? respObj.response
        : JSON.stringify(respObj.response ?? "");
    // Capture billable usage immediately after provider execution so malformed JSON / validation throws never discard it (H2).
    capturedTokensUsed =
      typeof respObj.usage?.total_tokens === "number" && respObj.usage.total_tokens > 0
        ? Math.trunc(respObj.usage.total_tokens)
        : conservativeInputTokens + utf8ByteLength(textOut);
    const tokensUsed = capturedTokensUsed;

    const jsonMatch = textOut.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      return {
        ...deterministic,
        tokensUsed,
        warnings: [
          ...deterministic.warnings,
          "Workers AI returned non-JSON output; fell back to deterministic parser.",
        ],
      };
    }

    const parsed = JSON.parse(jsonMatch[0]) as AiExtractionJson;
    const currency = (parsed.currency || deterministic.currency || defaultCurrency).toUpperCase();
    // B2/H1 (R12): Independently extracted deterministic opening/closing balances are authoritative —
    // including an explicit $0.00 opening balance! Never let AI replace explicit opening or invent opening when deterministic parsed lines.
    const openingBalanceCents =
      deterministic.openingBalanceExplicit || deterministic.openingBalanceCents !== 0 || deterministic.lines.length > 0
        ? deterministic.openingBalanceCents
        : parsed.openingBalance !== undefined
          ? parseMoneyToCents(parsed.openingBalance)
          : 0;
    const authoritativeClosingCents = deterministic.extractedClosingBalanceCents;
    const aiParsedClosingCents =
      parsed.closingBalance !== undefined ? parseMoneyToCents(parsed.closingBalance) : undefined;
    const extractedClosingBalanceCents =
      authoritativeClosingCents !== undefined
        ? authoritativeClosingCents
        : deterministic.lines.length === 0
          ? aiParsedClosingCents
          : undefined;

    const aiLines: SupplierStatementLine[] = [];
    for (let i = 0; i < (parsed.lines ?? []).length; i++) {
      const item = parsed.lines![i];
      if (item.amount === undefined) throw new Error("Missing extracted amount");
      const amountCents = Math.abs(parseMoneyToCents(item.amount));
      if (amountCents === 0) throw new Error("Empty extracted amount");

      const rawType = (item.type || "INVOICE").toUpperCase();
      const type: StatementLineType =
        rawType === "CREDIT_NOTE"
          ? "CREDIT_NOTE"
          : rawType === "PAYMENT"
            ? "PAYMENT"
            : "INVOICE";
      const reference = (item.reference || `AI-${i + 1}`).trim();
      const payableDeltaCents = type === "INVOICE" ? amountCents : -amountCents;

      aiLines.push({
        id: `stmt-${i + 1}`,
        date: normalizeDate(item.date),
        reference,
        normalizedRef: normalizeInvoiceRef(reference),
        type,
        amountCents,
        payableDeltaCents,
        debitCents: type === "INVOICE" ? amountCents : undefined,
        creditCents: type !== "INVOICE" ? amountCents : undefined,
        currency,
        description: item.description?.trim() || undefined,
      });
    }

    const computedClosing =
      openingBalanceCents + aiLines.reduce((acc, l) => acc + l.payableDeltaCents, 0);
    const diff =
      extractedClosingBalanceCents !== undefined
        ? extractedClosingBalanceCents - computedClosing
        : 0;
    const aiVer = computeVerificationStatus(extractedClosingBalanceCents, computedClosing, aiLines.length > 0);
    const aiVerified = aiVer.verified;

    // If deterministic parser verified the closing balance equation to 0 cents and AI missed/hallucinated, use deterministic!
    if (!aiVerified && deterministic.lines.length > 0 && deterministic.balanceEquationVerified) {
      return {
        ...deterministic,
        extractionMethod: "DETERMINISTIC_VERIFIED_FALLBACK",
        tokensUsed,
        warnings: [
          ...deterministic.warnings,
          "Workers AI extraction failed penny balance verification; used penny-verified deterministic extraction.",
        ],
      };
    }

    // B2: Workers AI can only resolve an incomplete deterministic extraction if:
    //  1) Every AI-extracted reference appears verbatim in the source text and is not duplicated beyond source occurrences;
    //  2) Every explicit document reference in the source text (e.g. INV-2, CM-1) is covered by AI;
    //  3) AI returns at least deterministic.lines.length + deterministic.unparsedTransactionRows lines.
    const requiredMinLines =
      deterministic.lines.length + (deterministic.unparsedTransactionRows ?? 0);

    const sourceUpper = fullText.toUpperCase();
    const aiRefCounts = new Map<string, number>();
    let aiRefsGroundedInSource = aiLines.length > 0;
    for (const line of aiLines) {
      const refUpper = line.reference.toUpperCase();
      if (!refUpper || refUpper.startsWith("AI-") || !sourceUpper.includes(refUpper)) {
        aiRefsGroundedInSource = false;
        break;
      }
      aiRefCounts.set(refUpper, (aiRefCounts.get(refUpper) ?? 0) + 1);
    }
    if (aiRefsGroundedInSource) {
      for (const [refUpper, count] of aiRefCounts.entries()) {
        const occurrences = sourceUpper.split(refUpper).length - 1;
        if (count > occurrences) {
          aiRefsGroundedInSource = false;
          break;
        }
      }
    }
    const sourceDocRefs = new Set(
      (sourceUpper.match(/\b(?:INV|CM|CN|CRN|PMT|CHK|ACH|BILL)[-_#]?\d+\b/g) ?? []).map((r) => r.trim())
    );
    const allSourceRefsCovered = [...sourceDocRefs].every((ref) => aiRefCounts.has(ref));

    // Verify each AI-extracted monetary magnitude appears in the source text (blocks 10x amount distortion like $50 -> $500).
    const aiAmountsGroundedInSource = aiLines.every((line) => {
      const whole = Math.floor(line.amountCents / 100);
      const frac = String(line.amountCents % 100).padStart(2, "0");
      const candidates = [
        `${whole}.${frac}`,
        `${whole},${frac}`,
        whole.toLocaleString("en-US") + "." + frac,
        ...(frac === "00" ? [String(whole), whole.toLocaleString("en-US")] : []),
      ];
      return candidates.some((c) => {
        const escaped = c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        return new RegExp(`(?<![\\d.,])${escaped}(?![\\d.,])`).test(fullText);
      });
    });

    if (
      aiVerified &&
      aiRefsGroundedInSource &&
      allSourceRefsCovered &&
      aiAmountsGroundedInSource &&
      extractedClosingBalanceCents !== undefined &&
      aiLines.length >= requiredMinLines &&
      Number.isSafeInteger(computedClosing)
    ) {
      // B1/B2 (R11): AI extraction can provide candidate lines for review, but can NEVER self-certify VERIFIED
      // over an unverified deterministic source status (INCOMPLETE, NO_SOURCE_CLOSING, MISMATCH).
      const finalStatus: SourceVerificationStatus =
        deterministic.sourceVerificationStatus === "NO_SOURCE_CLOSING"
          ? "NO_SOURCE_CLOSING"
          : diff !== 0
            ? "MISMATCH"
            : "INCOMPLETE";
      const persistedClosing =
        finalStatus === "NO_SOURCE_CLOSING" ? undefined : authoritativeClosingCents ?? extractedClosingBalanceCents;
      return {
        vendorName: parsed.vendorName || deterministic.vendorName,
        currency,
        statementCutoffDate: parsed.statementCutoffDate
          ? normalizeDate(parsed.statementCutoffDate)
          : deterministic.statementCutoffDate,
        openingBalanceCents,
        extractedClosingBalanceCents: persistedClosing,
        computedClosingBalanceCents: computedClosing,
        balanceDiscrepancyCents: diff,
        balanceEquationVerified: aiVerified,
        sourceVerificationStatus: finalStatus,
        extractionMethod: "WORKERS_AI_LLAMA_3_3_70B",
        tokensUsed,
        lines: aiLines,
        warnings: [
          "AI-assisted extraction from unstructured/unverified source requires human completeness review before sign-off.",
        ],
      };
    }

    return {
      ...deterministic,
      tokensUsed,
    };
  } catch (err) {
    return {
      ...deterministic,
      tokensUsed: capturedTokensUsed,
      warnings: [
        ...deterministic.warnings,
        `Workers AI unavailable (${err instanceof Error ? err.message : "runtime fallback"}); used deterministic parser.`,
      ],
    };
  }
}

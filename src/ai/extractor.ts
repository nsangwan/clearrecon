import { mt940Tag } from "../engine/mt940";
import { checkedClosing, checkSource, ImportError, importHelp } from "../engine/imports";
import { parseMoneyToCents, parseMoneyWithDrCr } from "../engine/money";
import { normalizeDate, normalizeInvoiceRef } from "../engine/normalize";
import { parseLedgerCsv, parseStatementCsv, type ParsedLedgerResult } from "../engine/parsers";
import type { LedgerSourceFormat, StatementLineType, SupplierStatementLine } from "../engine/types";

export interface ExtractedStatementPayload {
  vendorName?: string;
  currency: string;
  statementCutoffDate?: string;
  openingBalanceCents: number;
  extractedClosingBalanceCents?: number;
  computedClosingBalanceCents: number;
  balanceDiscrepancyCents: number;
  balanceEquationVerified: boolean;
  extractionMethod:
    | "WORKERS_AI_LLAMA_3_3_70B"
    | "DETERMINISTIC_MT940"
    | "DETERMINISTIC_TABULAR_CSV"
    | "DETERMINISTIC_REGEX_PARSER"
    | "DETERMINISTIC_VERIFIED_FALLBACK";
  tokensUsed: number;
  lines: SupplierStatementLine[];
  warnings: string[];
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

function extractOpeningAndClosingTotals(rawText: string, ledger: boolean): {
  openingCents: number;
  closingCents?: number;
} {
  let openingCents = 0;
  let closingCents: number | undefined;

  const openMatch = rawText.match(
    /(?:Opening\s+Balance|Balance\s+Brought\s+Forward|Balance\s+B\/F)[^\n\d(-]*([-(]?[$£€₹]?\s*[\d,]+(?:\.\d{1,2})?\)?(?:\s*(?:DR|CR))?)/i
  );
  if (openMatch && openMatch[1]) {
    try {
      const parsed = parseMoneyWithDrCr(openMatch[1]);
      openingCents = parsed.drCr === (ledger ? "DR" : "CR") ? -Math.abs(parsed.cents) : parsed.cents;
    } catch {
      openingCents = 0;
    }
  }

  const closeMatch = rawText.match(
    /(?:Closing\s+Balance(?:\s+Due)?|Ending\s+Balance|Total\s+(?:Amount\s+)?Due|Balance\s+C\/F|Statement\s+Total\s+Due)[^\n\d(-]*([-(]?[$£€₹]?\s*[\d,]+(?:\.\d{1,2})?\)?(?:\s*(?:DR|CR))?)/i
  );
  if (closeMatch && closeMatch[1]) {
    try {
      const parsed = parseMoneyWithDrCr(closeMatch[1]);
      closingCents = parsed.drCr === (ledger ? "DR" : "CR") && parsed.cents > 0 ? -parsed.cents : parsed.cents;
    } catch {
      closingCents = undefined;
    }
  }

  return { openingCents, closingCents };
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
  currency = "USD"
): ParsedLedgerResult {
  const parsed = parseLedgerCsv(text, format, currency);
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

function extractTransactions(rawText: string, defaultCurrency: string, ledger: boolean): ExtractedStatementPayload {
  checkSource(rawText);
  const currency = inferCurrencyFromText(rawText, defaultCurrency);
  const vendorName = inferVendorFromText(rawText);
  const statementCutoffDate = inferCutoffFromText(rawText);
  const { openingCents, closingCents } = extractOpeningAndClosingTotals(rawText, ledger);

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
      return {
        vendorName,
        currency: csvParsed.lines[0].currency,
        statementCutoffDate,
        openingBalanceCents: open,
        extractedClosingBalanceCents: close,
        computedClosingBalanceCents: computed,
        balanceDiscrepancyCents: diff,
        balanceEquationVerified: close !== undefined ? diff === 0 : csvParsed.lines.length > 0,
        extractionMethod: mt940Tag.test(rawText) ? "DETERMINISTIC_MT940" : "DETERMINISTIC_TABULAR_CSV",
        tokensUsed: 0,
        lines: csvParsed.lines,
        warnings: csvParsed.warnings,
      };
    }
  }

  const lines: SupplierStatementLine[] = [];
  const warnings: string[] = [];

  // Match transaction lines starting with a date token
  const datePrefixRegex =
    /^(\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}[\s./-][A-Za-z]{3,9}[\s./,-]+\d{2,4}|[A-Za-z]{3,9}\s+\d{1,2},?\s+\d{2,4}|\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4})\s+(.+)$/;

  let seq = 1;
  for (const rawLine of nonEmptyLines) {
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
    if (!dm && !compact) continue;
    const normDate = normalizeDate(dm?.[1]);
    if (dm && normDate === "1970-01-01") continue;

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
      if (!trailingMatch) continue;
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
  const verified = closingCents !== undefined ? discrepancy === 0 : lines.length > 0;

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
    extractedClosingBalanceCents: closingCents,
    computedClosingBalanceCents: computedClosing,
    balanceDiscrepancyCents: discrepancy,
    balanceEquationVerified: verified,
    extractionMethod: "DETERMINISTIC_REGEX_PARSER",
    tokensUsed: 0,
    lines,
    warnings,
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
export async function extractUnstructuredStatement(options: {
  rawText: string;
  defaultCurrency?: string;
  ai?: WorkersAiRunner;
  allowAi?: boolean;
}): Promise<ExtractedStatementPayload> {
  const defaultCurrency = (options.defaultCurrency || "USD").toUpperCase();
  const deterministic = extractStatementDeterministic(options.rawText, defaultCurrency);

  // If input is already a clean tabular CSV/TSV with verified balance, no need to burn AI tokens
  if (
    (deterministic.extractionMethod === "DETERMINISTIC_TABULAR_CSV" || deterministic.extractionMethod === "DETERMINISTIC_MT940") &&
    deterministic.lines.length > 0 &&
    deterministic.balanceEquationVerified
  ) {
    return deterministic;
  }

  // Do not let the model turn an empty table or a truncated prefix into a successful import.
  if (!options.ai || options.allowAi === false || !/\d/.test(options.rawText) ||
      options.rawText.length > 14_000 || /^(?:date|reference|ref|invoice)[,;\t]/im.test(options.rawText)) {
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

  const clippedText = options.rawText.slice(0, 14_000);
  const estimatedInputTokens = Math.ceil((systemPrompt.length + clippedText.length) / 4);

  try {
    const rawResp = await options.ai.run("@cf/meta/llama-3.3-70b-instruct-fp8-fast", {
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: clippedText },
      ],
      temperature: 0,
      max_tokens: 2048,
    });

    const respObj =
      typeof rawResp === "object" && rawResp !== null
        ? (rawResp as { response?: unknown; usage?: { total_tokens?: number } })
        : {};
    const textOut =
      typeof respObj.response === "string"
        ? respObj.response
        : JSON.stringify(respObj.response ?? "");
    const tokensUsed =
      typeof respObj.usage?.total_tokens === "number" && respObj.usage.total_tokens > 0
        ? respObj.usage.total_tokens
        : estimatedInputTokens + Math.ceil(textOut.length / 4);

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
    const openingBalanceCents =
      parsed.openingBalance !== undefined
        ? parseMoneyToCents(parsed.openingBalance)
        : deterministic.openingBalanceCents;
    const extractedClosingBalanceCents =
      parsed.closingBalance !== undefined
        ? parseMoneyToCents(parsed.closingBalance)
        : deterministic.extractedClosingBalanceCents;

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
    const aiVerified =
      aiLines.length > 0 && (extractedClosingBalanceCents === undefined || diff === 0);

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

    if (aiVerified && extractedClosingBalanceCents !== undefined &&
        aiLines.length >= deterministic.lines.length && Number.isSafeInteger(computedClosing)) {
      return {
        vendorName: parsed.vendorName || deterministic.vendorName,
        currency,
        statementCutoffDate: parsed.statementCutoffDate
          ? normalizeDate(parsed.statementCutoffDate)
          : deterministic.statementCutoffDate,
        openingBalanceCents,
        extractedClosingBalanceCents,
        computedClosingBalanceCents: computedClosing,
        balanceDiscrepancyCents: diff,
        balanceEquationVerified: aiVerified,
        extractionMethod: "WORKERS_AI_LLAMA_3_3_70B",
        tokensUsed,
        lines: aiLines,
        warnings: aiVerified
          ? []
          : [
              `AI-extracted lines sum to ${computedClosing} cents vs stated closing balance ${String(extractedClosingBalanceCents)} cents.`,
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
      warnings: [
        ...deterministic.warnings,
        `Workers AI unavailable (${err instanceof Error ? err.message : "runtime fallback"}); used deterministic parser.`,
      ],
    };
  }
}

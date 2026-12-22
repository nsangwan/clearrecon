import { mt940Tag, parseMt940 } from "./mt940";
import { checkedClosing, checkSource, ImportError, importHelp, normalizeExport, rowLimitMessage } from "./imports";
import { parseMoneyToCents, parseMoneyWithDrCr } from "./money";
import { normalizeDate, normalizeInvoiceRef } from "./normalize";
import type {
  ApLedgerLine,
  LedgerSourceFormat,
  StatementLineType,
  SupplierStatementLine,
} from "./types";

/**
 * Parses CSV or TSV text into rows of string cells, handling quoted newlines,
 * escaped double quotes (""), UTF-8 BOM, and auto-detecting comma vs tab vs semicolon delimiters.
 */
export function parseDelimitedTable(rawText: string): string[][] {
  const cleaned = rawText.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (!cleaned.trim()) return [];

  // A Markdown alignment row distinguishes pipe tables from pipes in CSV descriptions.
  const table = cleaned.trim().split("\n");
  const cells = (line: string) => line.trim().replace(/^\||\|$/g, "").split("|").map(c => c.trim());
  if (table[0].includes("|") && table[1]?.includes("|")) {
    const alignment = cells(table[1]);
    if (alignment.length >= 2 && alignment.every(c => /^:?-+:?$/.test(c))) {
      if (table.length > 10002) throw new ImportError(rowLimitMessage);
      const data = table.slice(2).filter(line => line.trim());
      if (data.some(line => !line.includes("|"))) throw new ImportError(importHelp);
      return [cells(table[0]), ...data.map(cells)];
    }
  }

  const delimiter = detectDelimiter(cleaned);
  const rows: string[][] = [];
  let currentRow: string[] = [];
  let currentCell = "";
  let inQuotes = false;

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (inQuotes) {
      if (ch === '"') {
        if (cleaned[i + 1] === '"') {
          currentCell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        currentCell += ch;
      }
    } else if (ch === '"' && currentCell.trim() === "") {
      inQuotes = true;
    } else if (ch === delimiter) {
      if (currentRow.length >= 511) throw new ImportError("Limit the export to 512 columns.");
      currentRow.push(currentCell.trim());
      currentCell = "";
    } else if (ch === "\n") {
      currentRow.push(currentCell.trim());
      if (currentRow.some((c) => c !== "")) {
        if (rows.length >= 10010) throw new ImportError(rowLimitMessage);
        rows.push(currentRow);
      }
      currentRow = [];
      currentCell = "";
    } else {
      currentCell += ch;
    }
  }

  if (inQuotes) throw new ImportError("Close the unterminated CSV quote. " + importHelp);
  if (currentCell !== "" || currentRow.length > 0) {
    currentRow.push(currentCell.trim());
    if (currentRow.some((c) => c !== "")) {
      rows.push(currentRow);
    }
  }

  return rows;
}

const HEADERLESS_REF_RE = /^[A-Za-z#][A-Za-z_#/-]*\d[\w#/-]*$/;
const HEADERLESS_DATE_RE =
  /^(?:\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}|\d{1,2}[\s./-][A-Za-z]{3,9}[\s./,-]+\d{2,4}|[A-Za-z]{3,9}\s+\d{1,2},?\s+\d{2,4})$/;
const HEADERLESS_MONEY_RE =
  /^(?:[+-]?\s*)?(?:(?:USD|EUR|GBP|INR|AUD|CAD|NZD|SGD|CHF|JPY)\s*)?\(?\s*[+-]?\s*[$£€₹¥]?\s*\d[\d,.\s']*\d?\)?(?:\s*(?:USD|EUR|GBP|INR|AUD|CAD|NZD|SGD|CHF|JPY))?(?:\s*(?:DR|CR)\.?)?$/i;

function isLikelyMoneyCell(cell: string): boolean {
  const s = cell.trim();
  if (!s || s.length > 64 || !/\d/.test(s) || !HEADERLESS_MONEY_RE.test(s)) return false;
  try {
    return parseMoneyWithDrCr(s).cents !== 0;
  } catch {
    return false;
  }
}

function rowLooksLikeHeader(row: string[]): boolean {
  const keywords = new Set([
    "date", "invoice", "bill", "num", "ref", "reference", "vch", "voucher",
    "transaction", "amount", "total", "debit", "credit", "particulars",
    "contactname", "description", "balance", "type", "vendor", "supplier",
  ]);
  return row.some((cell) => {
    const tokens = cleanHeaderKey(cell).split(" ");
    return tokens.some((tok) => keywords.has(tok));
  });
}

function transactionTable(text: string) {
  const parsed = parseDelimitedTable(text);
  const rows = normalizeExport(parsed);
  if (rows !== parsed) return { rows, signed: true };
  // Headerless 2-col [Reference, Amount] or 3-col [Date, Reference, Amount] rows
  // must have unambiguous references and monetary amounts on every sampled row.
  if (rows.length >= 1 && !rowLooksLikeHeader(rows[0])) {
    const sample = rows.slice(0, 5);
    const width = sample[0].length;
    if ((width === 2 || width === 3) && sample.every((r) => r.length === width)) {
      const isDated = width === 3;
      const allValid = sample.every((r) => {
        if (isDated && !HEADERLESS_DATE_RE.test(r[0].trim())) return false;
        const refCell = r[width - 2].trim();
        const amtCell = r[width - 1].trim();
        return HEADERLESS_REF_RE.test(refCell) && isLikelyMoneyCell(amtCell);
      });
      if (allValid) {
        rows.unshift(isDated ? ["Date", "Reference", "Amount"] : ["Reference", "Amount"]);
      }
    }
  }
  // Commas inside plain-text amounts do not make an OCR line a CSV header.
  if (rows.length > 1 && !rows.slice(0, 10).some(row => row.length > 1 &&
      row.some(cell => /^[a-z*#][a-z*# /_-]{0,63}$/i.test(cell) && rowLooksLikeHeader([cell])))) return { rows: [], signed: false };
  return { rows, signed: false };
}

function detectDelimiter(text: string): string {
  const sampleLines = text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .slice(0, 8);
  let tabs = 0;
  let commas = 0;
  let semicolons = 0;

  for (const line of sampleLines) {
    let inQ = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (c === '"') inQ = !inQ;
      else if (!inQ) {
        if (c === "\t") tabs++;
        else if (c === ",") commas++;
        else if (c === ";") semicolons++;
      }
    }
  }

  if (tabs > commas && tabs >= sampleLines.length) return "\t";
  if (semicolons > commas && (commas === 0 || semicolons >= sampleLines.length)) return ";";
  return ",";
}

function cleanHeaderKey(h: string): string {
  return h
    .replace(/^\*/, "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9#]+/g, " ")
    .trim();
}

/**
 * Finds the actual table header row when messy exports include title banner rows at top
 * (e.g. QuickBooks / Tally / Zoho 2-4 line report headers).
 */
function findHeaderRowIndex(rows: string[][]): number {
  const headerKeywords = [
    "date",
    "invoice",
    "bill",
    "num",
    "ref",
    "reference",
    "vch",
    "voucher",
    "transaction",
    "amount",
    "total",
    "debit",
    "credit",
    "particulars",
    "contactname",
  ];

  let bestIdx = 0;
  let bestScore = -1;
  const limit = Math.min(rows.length, 10);

  for (let idx = 0; idx < limit; idx++) {
    const row = rows[idx];
    if (row.length < 2) continue;
    let score = 0;
    for (const cell of row) {
      const norm = cleanHeaderKey(cell);
      if (!norm) continue;
      if (headerKeywords.some((kw) => norm.includes(kw))) {
        score++;
      }
    }
    if (row.some(c => /^(?:amount|total|debit|credit|spend|gross|net|összeg)$/i.test(c)) &&
        row.some(c => /^(?:date|reference|ref|invoice|transaction number|created_utc|könyvelés dátuma)$/i.test(c))) return idx;
    if (score > bestScore) {
      bestScore = score;
      bestIdx = idx;
    }
  }

  return bestIdx;
}

export function detectLedgerFormat(headers: string[], sampleRows: string[][]): LedgerSourceFormat {
  const rawJoined = headers.map((h) => h.trim().toLowerCase()).join(" | ");
  const normHeaders = headers.map(cleanHeaderKey);

  // 1. Xero signatures: *ContactName, *InvoiceNumber, *InvoiceDate, or ACCPAY values
  const hasXeroStarHeader = headers.some(
    (h) => /^\*(?:contactname|invoicenumber|invoicedate|duedate)/i.test(h.trim())
  );
  const hasXeroCols =
    normHeaders.includes("contactname") &&
    (normHeaders.includes("invoicenumber") || normHeaders.includes("invoicedate"));
  const hasAccPayCell = sampleRows.some((r) =>
    r.some((c) => /^(?:ACCPAY|ACCPAYCREDIT|ACCPAYPAYMENT)$/i.test(c.trim()))
  );
  if (hasXeroStarHeader || hasXeroCols || hasAccPayCell) {
    return "XERO";
  }

  // 2. Tally signatures: Vch Type / Voucher Type / Vch No. / Particulars or Cr/Dr cells
  const hasTallyHeaders =
    normHeaders.some((h) => h === "vch type" || h === "voucher type" || h === "vch no") ||
    (normHeaders.includes("particulars") &&
      (normHeaders.includes("debit") || normHeaders.includes("credit") || rawJoined.includes("vch")));
  const hasTallyDrCrAmounts =
    sampleRows.length > 0 &&
    sampleRows.some((r) => r.some((c) => /\d+(?:\.\d+)?\s*(?:Cr|Dr)\.?$/i.test(c.trim()))) &&
    normHeaders.includes("particulars");
  if (hasTallyHeaders || hasTallyDrCrAmounts) {
    return "TALLY";
  }

  // 3. QuickBooks Online signatures: Transaction Type + Num / Open Balance / Memo/Description / A/P Paid
  const hasQboHeaders =
    normHeaders.includes("transaction type") &&
    (normHeaders.includes("num") ||
      normHeaders.includes("open balance") ||
      normHeaders.includes("memo description") ||
      normHeaders.includes("a p paid") ||
      normHeaders.includes("vendor"));
  if (hasQboHeaders) {
    return "QUICKBOOKS_ONLINE";
  }

  // 4. Zoho Books signatures: Bill Number + Bill Date / Bill Status / BCY Total / Entity Type + Transaction#
  const hasZohoHeaders =
    (normHeaders.includes("bill number") &&
      (normHeaders.includes("bill date") || normHeaders.includes("bill status"))) ||
    normHeaders.includes("bcy total") ||
    (normHeaders.includes("entity type") &&
      (normHeaders.includes("transaction#") || normHeaders.includes("vendor name")));
  if (hasZohoHeaders) {
    return "ZOHO_BOOKS";
  }

  return "GENERIC_CSV";
}

function findCol(normHeaders: string[], candidates: string[]): number {
  for (const cand of candidates) {
    const exact = normHeaders.findIndex((h) => h === cand);
    if (exact !== -1) return exact;
  }
  for (const cand of candidates) {
    // Short abbreviations (e.g. "cr", "dr", "fx", "ref") must match whole words so
    // "description" does not match "cr" and "address" does not match "dr".
    if (cand.length <= 3) {
      const partial = normHeaders.findIndex((h) => h.split(" ").includes(cand));
      if (partial !== -1) return partial;
    } else {
      const partial = normHeaders.findIndex((h) => h.includes(cand));
      if (partial !== -1) return partial;
    }
  }
  return -1;
}

function isSummaryOrTotalRow(row: string[]): "OPENING" | "CLOSING" | "TOTAL" | null {
  const joined = row.join(" ").toLowerCase();
  if (/\b(?:opening\s+balance|balance\s+b\/f|brought\s+forward)\b/i.test(joined)) {
    return "OPENING";
  }
  if (/\b(?:closing\s+balance|balance\s+c\/f|ending\s+balance|total\s+amount\s+due|balance\s+due)\b/i.test(joined)) {
    return "CLOSING";
  }
  const firstNonEmpty = row.find((c) => c.trim() !== "")?.trim().toLowerCase() ?? "";
  if (/^(?:total|grand\s+total|subtotal|sub-total)\b/.test(firstNonEmpty)) {
    return "TOTAL";
  }
  return null;
}

function rowSummary(row: string[], dateCol: number, refCol: number, signed: boolean) {
  if (signed && !/^(?:Opening|Closing) Balance$/.test(row[0])) {
    const date = normalizeDate(row[0], true);
    if ((date === "1970-01-01" && row[0] !== date) || !Number.isFinite(Date.parse(date)) ||
          new Date(date).toISOString().slice(0, 10) !== date) throw new ImportError("Check the transaction date. " + importHelp);
  }
  if (signed) return isSummaryOrTotalRow([row[0]]);
  if (dateCol < 0 || !HEADERLESS_DATE_RE.test(row[dateCol] ?? "")) return isSummaryOrTotalRow(row);
  // A description like "payment of balance due" is still a transaction.
  return refCol < 0 ? null : isSummaryOrTotalRow([row[refCol] ?? ""]);
}

function classifyTypeFromLabel(
  rawType: string,
  ref: string,
  signedHint: number,
  format: LedgerSourceFormat | "STATEMENT"
): StatementLineType {
  const t = rawType.trim().toUpperCase();
  const r = ref.trim().toUpperCase();

  if (format === "TALLY") {
    if (t.includes("PURCHASE")) return "INVOICE";
    if (t.includes("DEBIT NOTE") || t.includes("CREDIT NOTE")) return "CREDIT_NOTE";
    if (t.includes("PAYMENT") || t.includes("BANK") || t.includes("CONTRA")) return "PAYMENT";
  }

  if (
    t === "ACCPAYCREDIT" ||
    t.includes("VENDOR CREDIT") ||
    t.includes("CREDIT NOTE") ||
    t.includes("CREDIT MEMO") ||
    t === "CREDIT" ||
    t === "CN" ||
    t === "CRN" ||
    (format !== "TALLY" && t.includes("DEBIT NOTE"))
  ) {
    return "CREDIT_NOTE";
  }

  if (
    t === "ACCPAYPAYMENT" ||
    t.includes("PAYMENT") ||
    t.includes("REMITTANCE") ||
    t.includes("WIRE") ||
    t.includes("CHECK") ||
    t.includes("CHEQUE") ||
    t === "PMT" ||
    t === "ACH"
  ) {
    return "PAYMENT";
  }

  if (
    t === "ACCPAY" ||
    t.includes("INVOICE") ||
    t.includes("BILL") ||
    t.includes("EXPENSE") ||
    t.includes("CHARGE")
  ) {
    return "INVOICE";
  }

  // Fallback inference from reference prefix or sign
  if (/^(?:CN|CRN|CREDIT|DN)[-_#\s0-9]/i.test(r)) return "CREDIT_NOTE";
  if (/^(?:PMT|PAY|WIRE|ACH|CHQ|CHK|REM)[-_#\s0-9]/i.test(r)) return "PAYMENT";
  if (signedHint < 0) return "PAYMENT";

  return "INVOICE";
}

export interface ParsedLedgerResult {
  format: LedgerSourceFormat;
  lines: ApLedgerLine[];
  openingBalanceCents: number;
  warnings: string[];
}

export function parseLedgerCsv(
  csvText: string,
  forceFormat?: LedgerSourceFormat,
  defaultCurrency = "USD"
): ParsedLedgerResult {
  const warnings: string[] = [];
  checkSource(csvText);
  if (mt940Tag.test(csvText)) {
    const parsed = parseMt940(csvText);
    const format = forceFormat ?? "GENERIC_CSV";
    return { ...parsed, format, lines: parsed.lines.map((line, i) => ({
      ...line, id: `led-${i + 1}`, sourceFormat: format,
    })) };
  }
  const { rows, signed } = transactionTable(csvText);
  if (rows.length < 2) {
    return {
      format: forceFormat ?? "GENERIC_CSV",
      lines: [],
      openingBalanceCents: 0,
      warnings: rows.length === 0 ? ["AP Ledger input is empty."] : ["AP Ledger contains headers only."],
    };
  }

  const headerIdx = findHeaderRowIndex(rows);
  const headers = rows[headerIdx];
  const dataRows = rows.slice(headerIdx + 1);
  const format = forceFormat ?? detectLedgerFormat(headers, dataRows.slice(0, 12));
  const normHeaders = headers.map(cleanHeaderKey);

  const dateCol = findCol(normHeaders, [
    "invoicedate",
    "bill date",
    "transaction date",
    "date",
    "vch date",
  ]);
  const refCol = findCol(normHeaders, [
    "invoicenumber",
    "bill number",
    "supplier inv no",
    "num",
    "transaction#",
    "vch no",
    "reference#",
    "reference",
    "ref",
    "doc",
    "invoice",
  ]);
  const altRefCol = findCol(normHeaders, ["reference", "memo description", "particulars", "notes"]);
  const typeCol = findCol(normHeaders, [
    "transaction type",
    "vch type",
    "voucher type",
    "entity type",
    "type",
    "bill status",
  ]);
  const vendorCol = findCol(normHeaders, [
    "contactname",
    "contact",
    "vendor name",
    "vendor",
    "particulars",
    "supplier",
    "name",
  ]);
  const currencyCol = findCol(normHeaders, ["currency code", "currency", "curr"]);
  const descCol = findCol(normHeaders, [
    "memo description",
    "payee",
    "description",
    "particulars",
    "memo",
    "notes",
    "narration",
  ]);
  const amountCol = findCol(normHeaders, [
    "total",
    "bcy total",
    "invoicetotal",
    "amount",
    "open balance",
    "amountdue",
    "gross",
  ]);
  const debitCol = findCol(normHeaders, ["debit", "dr"]);
  const creditCol = findCol(normHeaders, ["credit", "cr"]);

  const preferDayFirst = format === "TALLY" || signed;
  const lines: ApLedgerLine[] = [];
  let openingBalanceCents = 0;

  for (let i = 0; i < dataRows.length; i++) {
    const row = dataRows[i];
    if (row.every((c) => c.trim() === "")) continue;
    const summaryKind = rowSummary(row, dateCol, refCol, signed);
    if (summaryKind === "TOTAL" || summaryKind === "CLOSING") {
      continue;
    }
    if (summaryKind === "OPENING") {
      const cellWithNum = [...row].reverse().find((c) => /\d/.test(c));
      if (cellWithNum) {
        try {
          openingBalanceCents = parseMoneyToCents(cellWithNum);
        } catch {
          throw new ImportError(importHelp);
        }
      }
      continue;
    }

    const rawDate = dateCol !== -1 ? row[dateCol] ?? "" : row[0] ?? "";
    let rawRef = refCol !== -1 ? row[refCol] ?? "" : "";
    if (!rawRef && altRefCol !== -1 && altRefCol !== vendorCol) {
      rawRef = row[altRefCol] ?? "";
    }
    const rawType = typeCol !== -1 ? row[typeCol] ?? "" : "";
    const currency =
      (currencyCol !== -1 && row[currencyCol]?.trim()
        ? row[currencyCol].trim().toUpperCase()
        : defaultCurrency.toUpperCase());
    const vendorName = vendorCol !== -1 ? row[vendorCol]?.trim() : undefined;
    const description = descCol !== -1 ? row[descCol]?.trim() : undefined;

    let amountCents = 0;
    let signedHint = 1;

    try {
      if (format === "TALLY" && (debitCol !== -1 || creditCol !== -1)) {
        const dr = debitCol !== -1 ? Math.abs(parseMoneyToCents(row[debitCol])) : 0;
        const cr = creditCol !== -1 ? Math.abs(parseMoneyToCents(row[creditCol])) : 0;
        if (dr && cr) throw new ImportError(importHelp);
        if (cr > 0) {
          // In Tally Sundry Creditor ledger, Credit = Purchase/Invoice increasing payable
          amountCents = cr;
          signedHint = 1;
        } else if (dr > 0) {
          // Debit = Payment or Debit Note reducing payable
          amountCents = dr;
          signedHint = -1;
        }
      } else if (amountCol !== -1 && (row[amountCol] ?? "").trim() !== "") {
        const parsed = parseMoneyWithDrCr(row[amountCol]);
        amountCents = Math.abs(parsed.cents);
        if (parsed.drCr) {
          signedHint = parsed.drCr === "CR" ? 1 : -1;
        } else {
          signedHint = parsed.cents < 0 ? -1 : 1;
        }
      } else if (debitCol !== -1 || creditCol !== -1) {
        const dr = debitCol !== -1 ? Math.abs(parseMoneyToCents(row[debitCol])) : 0;
        const cr = creditCol !== -1 ? Math.abs(parseMoneyToCents(row[creditCol])) : 0;
        if (dr && cr) throw new ImportError(importHelp);
        // In generic AP liability ledger: Credit increases AP (+1), Debit decreases AP (-1)
        if (cr > 0 && dr === 0) {
          amountCents = cr;
          signedHint = 1;
        } else if (dr > 0 && cr === 0) {
          amountCents = dr;
          signedHint = -1;
        } else {
          const net = cr - dr;
          amountCents = Math.abs(net);
          signedHint = net >= 0 ? 1 : -1;
        }
      } else {
        if (amountCol === -1 && debitCol === -1 && creditCol === -1) continue;
        throw new ImportError(importHelp);
      }
    } catch {
      throw new ImportError(`Invalid ledger amount at record ${headerIdx + i + 2}. ` + importHelp);
    }

    if (lines.length >= 10000) throw new ImportError(rowLimitMessage);
    if (!amountCents || row.length > headers.length) {
      throw new ImportError(`Check nonzero amount and column count at record ${headerIdx + i + 2}. ` + importHelp);
    }

    const lineType = classifyTypeFromLabel(rawType, signed ? "" : rawRef, signedHint, format);
    const payableDeltaCents = lineType === "INVOICE" ? amountCents : -amountCents;
    if (rawRef.length > 512) throw new ImportError("Shorten transaction references to 512 characters or fewer.");
    const cleanRef = rawRef.trim() || `ROW-${i + 1}`;

    lines.push({
      id: `led-${i + 1}`,
      date: normalizeDate(rawDate, preferDayFirst),
      reference: cleanRef,
      normalizedRef: normalizeInvoiceRef(cleanRef),
      type: lineType,
      amountCents,
      payableDeltaCents,
      currency,
      description,
      vendorName,
      sourceFormat: format,
    });
  }

  checkedClosing(openingBalanceCents, lines);
  return { format, lines, openingBalanceCents, warnings };
}

export interface ParsedStatementResult {
  lines: SupplierStatementLine[];
  openingBalanceCents: number;
  extractedClosingBalanceCents?: number;
  warnings: string[];
}

export function parseStatementCsv(
  csvText: string,
  defaultCurrency = "USD"
): ParsedStatementResult {
  const warnings: string[] = [];
  checkSource(csvText);
  if (mt940Tag.test(csvText)) return parseMt940(csvText);
  const { rows, signed } = transactionTable(csvText);
  if (rows.length < 2) {
    return {
      lines: [],
      openingBalanceCents: 0,
      warnings:
        rows.length === 0
          ? ["Supplier Statement input is empty."]
          : ["Supplier Statement contains headers only."],
    };
  }

  const headerIdx = findHeaderRowIndex(rows);
  const headers = rows[headerIdx];
  const dataRows = rows.slice(headerIdx + 1);
  const normHeaders = headers.map(cleanHeaderKey);

  const dateCol = findCol(normHeaders, ["invoice date", "doc date", "transaction date", "bill date", "date"]);
  const refCol = findCol(normHeaders, [
    "invoice number",
    "invoice #",
    "invoice no",
    "bill number",
    "voucher",
    "vch no",
    "transaction#",
    "doc ref",
    "document",
    "ref",
    "reference",
    "invoice",
    "bill",
    "num",
  ]);
  const typeCol = findCol(normHeaders, ["type", "doc type", "transaction type", "kind"]);
  const debitCol = findCol(normHeaders, ["debit", "charges", "billed", "dr"]);
  const creditCol = findCol(normHeaders, ["credit", "payments", "credits", "cr"]);
  const amountCol = findCol(normHeaders, ["amount", "total", "gross", "subtotal", "net", "value", "open balance", "amount due", "balance due",
    ...(normHeaders.includes("invoice number") && normHeaders.includes("balance") && debitCol < 0 && creditCol < 0 ? ["balance"] : [])]);
  const balanceCol = findCol(normHeaders, ["running balance", "balance"]);
  const currencyCol = findCol(normHeaders, ["currency", "curr"]);
  const descCol = findCol(normHeaders, ["description", "payee", "details", "memo", "notes", "particulars"]);
  const fxCol = findCol(normHeaders, ["fx rate", "exchange rate", "fx"]);

  const lines: SupplierStatementLine[] = [];
  let openingBalanceCents = 0;
  let extractedClosingBalanceCents: number | undefined;

  for (let i = 0; i < dataRows.length; i++) {
    const row = dataRows[i];
    if (row.every((c) => c.trim() === "")) continue;
    const summaryKind = rowSummary(row, dateCol, refCol, signed);
    if (summaryKind === "OPENING") {
      const targetCell =
        (balanceCol !== -1 ? row[balanceCol] : undefined) ||
        (amountCol !== -1 ? row[amountCol] : undefined) ||
        [...row].reverse().find((c) => /\d/.test(c));
      if (targetCell) {
        try {
          openingBalanceCents = parseMoneyToCents(targetCell);
        } catch {
          throw new ImportError(importHelp);
        }
      }
      continue;
    }
    if (summaryKind === "CLOSING" || summaryKind === "TOTAL") {
      if (summaryKind === "CLOSING") {
        const targetCell =
          (balanceCol !== -1 ? row[balanceCol] : undefined) ||
          (amountCol !== -1 ? row[amountCol] : undefined) ||
          [...row].reverse().find((c) => /\d/.test(c));
        if (targetCell) {
          try {
            extractedClosingBalanceCents = parseMoneyToCents(targetCell);
          } catch {
            throw new ImportError(importHelp);
          }
        }
      }
      continue;
    }

    const rawDate = dateCol !== -1 ? row[dateCol] ?? "" : row[0] ?? "";
    const rawRef = refCol !== -1 ? row[refCol] ?? "" : row[1] ?? "";
    const rawType = typeCol !== -1 ? row[typeCol] ?? "" : "";
    const currency =
      currencyCol !== -1 && row[currencyCol]?.trim()
        ? row[currencyCol].trim().toUpperCase()
        : defaultCurrency.toUpperCase();
    const description = descCol !== -1 ? row[descCol]?.trim() : undefined;
    const fxRate = fxCol !== -1 ? row[fxCol]?.trim() : undefined;

    let amountCents = 0;
    let debitCents: number | undefined;
    let creditCents: number | undefined;
    let signedHint = 1;

    try {
      // Note: On a Supplier Statement (vendor's AR perspective), Debit = Invoice billed (+payable),
      // Credit = Payment or Credit Note reducing what customer owes (-payable).
      const hasDebitCredit =
        (debitCol !== -1 && (row[debitCol] ?? "").trim() !== "") ||
        (creditCol !== -1 && (row[creditCol] ?? "").trim() !== "");

      if (hasDebitCredit) {
        const dr = debitCol !== -1 ? Math.abs(parseMoneyToCents(row[debitCol])) : 0;
        const cr = creditCol !== -1 ? Math.abs(parseMoneyToCents(row[creditCol])) : 0;
        if (dr && cr) throw new ImportError(importHelp);
        debitCents = dr > 0 ? dr : undefined;
        creditCents = cr > 0 ? cr : undefined;
        if (dr > 0 && cr === 0) {
          amountCents = dr;
          signedHint = 1;
        } else if (cr > 0 && dr === 0) {
          amountCents = cr;
          signedHint = -1;
        } else {
          const net = dr - cr;
          amountCents = Math.abs(net);
          signedHint = net >= 0 ? 1 : -1;
        }
      } else if (amountCol !== -1 && (row[amountCol] ?? "").trim() !== "") {
        const parsed = parseMoneyWithDrCr(row[amountCol]);
        amountCents = Math.abs(parsed.cents);
        if (parsed.drCr) {
          signedHint = parsed.drCr === "CR" ? -1 : 1;
        } else {
          signedHint = parsed.cents < 0 ? -1 : 1;
        }
      } else {
        if (amountCol === -1 && debitCol === -1 && creditCol === -1) continue;
        throw new ImportError(importHelp);
      }
    } catch {
      throw new ImportError(`Invalid statement amount at record ${headerIdx + i + 2}. ` + importHelp);
    }

    if (lines.length >= 10000) throw new ImportError(rowLimitMessage);
    if (!amountCents || row.length > headers.length) {
      throw new ImportError(`Check nonzero amount and column count at record ${headerIdx + i + 2}. ` + importHelp);
    }

    let lineType = classifyTypeFromLabel(rawType, signed ? "" : rawRef, signedHint, "STATEMENT");
    // If credit column was populated without explicit type, distinguish CN vs PMT
    if (signedHint < 0 && lineType === "INVOICE") {
      lineType = /^(?:CN|CRN|CREDIT)/i.test(rawRef.trim()) || /credit/i.test(description ?? "")
        ? "CREDIT_NOTE"
        : "PAYMENT";
    }

    const payableDeltaCents = lineType === "INVOICE" ? amountCents : -amountCents;
    if (rawRef.length > 512) throw new ImportError("Shorten transaction references to 512 characters or fewer.");
    const cleanRef = rawRef.trim() || `STMT-${i + 1}`;

    lines.push({
      id: `stmt-${i + 1}`,
      date: normalizeDate(rawDate, signed),
      reference: cleanRef,
      normalizedRef: normalizeInvoiceRef(cleanRef),
      type: lineType,
      amountCents,
      payableDeltaCents,
      debitCents,
      creditCents,
      currency,
      description,
      fxRate,
    });
  }

  const closing = checkedClosing(openingBalanceCents, lines);
  if (extractedClosingBalanceCents !== undefined && closing !== extractedClosingBalanceCents) {
    throw new ImportError("Check the opening balance, signed transactions and closing balance.");
  }
  return {
    lines,
    openingBalanceCents,
    extractedClosingBalanceCents,
    warnings,
  };
}

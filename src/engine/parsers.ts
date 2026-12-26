import { mt940Tag, parseMt940 } from "./mt940";
import { checkedClosing, checkSource, ImportError, importHelp, normalizeExport, rowLimitMessage } from "./imports";
import {
  isCurrencyCompatibleWithSettlement,
  normalizeStandaloneCurrencyToken,
  parseMoneyToCents,
  parseMoneyWithDrCr,
  parseMoneyWithMetadata,
} from "./money";
import { inferDayFirstFromColumn, normalizeDate, normalizeInvoiceRef } from "./normalize";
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

  // 3. NetSuite signatures: Document Number + Transaction Type with Bill/Bill Credit/Bill Payment (check BEFORE QBO!)
  const hasNetSuiteHeaders =
    normHeaders.includes("document number") &&
    (normHeaders.includes("transaction type") || normHeaders.includes("type"));
  const hasNetSuiteValues = sampleRows.some((r) =>
    r.some((c) => /^(?:Bill Credit|Bill Payment|Vendor Bill|Vendor Credit)$/i.test(c.trim()))
  );
  if (hasNetSuiteHeaders && (hasNetSuiteValues || normHeaders.includes("subsidiary") || normHeaders.includes("amount foreign currency"))) {
    return "NETSUITE";
  }

  // 4. QuickBooks Online signatures: Transaction Type + Num / Open Balance / Memo/Description / A/P Paid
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

  // 5. Zoho Books signatures: Bill Number + Bill Date / Bill Status / BCY Total / Entity Type + Transaction#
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

const BALANCE_OPEN_RE = /\b(?:opening\s+balance|balance\s+brought\s+forward|balance\s+b\/f|brought\s+forward)\b/i;
const BALANCE_EXPLICIT_CLOSE_RE =
  /\b(?:closing\s+balance(?:\s+due)?|ending\s+balance|balance\s+c\/f|carried\s+forward|statement\s+balance)\b/i;
const BALANCE_GENERIC_DUE_RE = /\b(?:statement\s+total\s+due|total\s+amount\s+due|balance\s+due|total\s+due)\b/i;

function isSummaryOrTotalRow(row: string[]): "OPENING" | "CLOSING" | "TOTAL" | null {
  const joined = row.join(" ");
  if (BALANCE_OPEN_RE.test(joined)) {
    return "OPENING";
  }
  if (BALANCE_EXPLICIT_CLOSE_RE.test(joined) || BALANCE_GENERIC_DUE_RE.test(joined)) {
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
    t === "CREDIT_NOTE" ||
    t === "CREDIT_MEMO" ||
    t.includes("BILL CREDIT") ||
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
    t === "PAYMENT_REVERSAL" ||
    t === "ACCPAYPAYMENT" ||
    t.includes("BILL PAYMENT") ||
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
  if (/^(?:CN|CRN|CM|CREDIT|DN)[-_#\s0-9]/i.test(r)) return "CREDIT_NOTE";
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
  defaultCurrency = "USD",
  targetVendorName?: string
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
    "document number",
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

  const rawDatesCol = dataRows.map((r) => (dateCol !== -1 ? r[dateCol] ?? "" : r[0] ?? ""));
  const dateInference =
    format === "TALLY" || signed
      ? { dayFirst: true, inferred: false, warning: undefined }
      : inferDayFirstFromColumn(rawDatesCol, false);
  if (dateInference.warning) warnings.push(dateInference.warning);
  const preferDayFirst = dateInference.dayFirst;
  const lines: ApLedgerLine[] = [];
  const ledgerOpeningEntries: Array<{ vendorKey?: string; cents: number }> = [];
  const ledgerSettlementCcy = defaultCurrency.toUpperCase();
  const normVendorKey = (v: string | undefined) =>
    (v ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const targetVKey =
    targetVendorName && targetVendorName.trim() && targetVendorName.trim().toLowerCase() !== "supplier"
      ? normVendorKey(targetVendorName)
      : "";

  // B2/B3 (R28): Validate ledger opening balances with currency, Dr/Cr column polarity, and vendor ownership (both pre-header and table-body).
  for (let i = 0; i < headerIdx; i++) {
    const row = rows[i];
    if (row.every((c) => c.trim() === "")) continue;
    const rowVendor = vendorCol !== -1 ? row[vendorCol]?.trim() : undefined;
    const rowVKey = rowVendor ? normVendorKey(rowVendor) : undefined;
    for (const ctrl of resolveRowBalanceControls(row, ledgerSettlementCcy, currencyCol, "LEDGER", debitCol, creditCol)) {
      if (ctrl.kind !== "OPENING") continue;
      if (targetVKey && rowVKey && rowVKey !== targetVKey) continue;
      if (!ctrl.ok) {
        throw new ImportError(`Invalid ledger opening balance: ${ctrl.reason}`);
      }
      ledgerOpeningEntries.push({ vendorKey: rowVKey, cents: ctrl.cents });
    }
  }

  for (let i = 0; i < dataRows.length; i++) {
    const row = dataRows[i];
    if (row.every((c) => c.trim() === "")) continue;
    const summaryKind = rowSummary(row, dateCol, refCol, signed);
    if (summaryKind === "TOTAL" || summaryKind === "CLOSING") {
      continue;
    }
    if (summaryKind === "OPENING") {
      const rowVendor = vendorCol !== -1 ? row[vendorCol]?.trim() : undefined;
      const rowVKey = rowVendor ? normVendorKey(rowVendor) : undefined;
      // Ignore another vendor's opening balance when a specific vendor is being reconciled (B2 R28).
      if (targetVKey && rowVKey && rowVKey !== targetVKey) {
        continue;
      }
      const resolved = resolveRowBalanceControls(row, ledgerSettlementCcy, currencyCol, "LEDGER", debitCol, creditCol);
      const openCtrls = resolved.filter((c) => c.kind === "OPENING");
      if (openCtrls.length === 0) {
        throw new ImportError("Unrecognized or ambiguous ledger opening balance row. " + importHelp);
      }
      for (const ctrl of openCtrls) {
        if (!ctrl.ok) {
          throw new ImportError(`Invalid ledger opening balance: ${ctrl.reason}`);
        }
        ledgerOpeningEntries.push({ vendorKey: rowVKey, cents: ctrl.cents });
      }
      continue;
    }

    const rawDate = dateCol !== -1 ? row[dateCol] ?? "" : row[0] ?? "";
    let rawRef = refCol !== -1 ? row[refCol] ?? "" : "";
    if (!rawRef && altRefCol !== -1 && altRefCol !== vendorCol) {
      rawRef = row[altRefCol] ?? "";
    }
    const rawType = typeCol !== -1 ? row[typeCol] ?? "" : "";
    const explicitRowCcy = currencyCol !== -1 && row[currencyCol]?.trim() ? row[currencyCol].trim() : undefined;
    const vendorName = vendorCol !== -1 ? row[vendorCol]?.trim() : undefined;
    const description = descCol !== -1 ? row[descCol]?.trim() : undefined;

    let amountCents = 0;
    let signedHint = 1;
    const rowMonetaryCcys: string[] = [];

    try {
      if (format === "TALLY" && (debitCol !== -1 || creditCol !== -1)) {
        const drParsed = debitCol !== -1 ? parseMoneyWithMetadata(row[debitCol]) : { cents: 0, drCr: null, declaredCurrencies: [] };
        const crParsed = creditCol !== -1 ? parseMoneyWithMetadata(row[creditCol]) : { cents: 0, drCr: null, declaredCurrencies: [] };
        rowMonetaryCcys.push(...drParsed.declaredCurrencies, ...crParsed.declaredCurrencies);
        const dr = Math.abs(drParsed.cents);
        const cr = Math.abs(crParsed.cents);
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
        const parsed = parseMoneyWithMetadata(row[amountCol]);
        rowMonetaryCcys.push(...parsed.declaredCurrencies);
        amountCents = Math.abs(parsed.cents);
        if (parsed.drCr) {
          signedHint = parsed.drCr === "CR" ? 1 : -1;
        } else {
          signedHint = parsed.cents < 0 ? -1 : 1;
        }
      } else if (debitCol !== -1 || creditCol !== -1) {
        const drParsed = debitCol !== -1 ? parseMoneyWithMetadata(row[debitCol]) : { cents: 0, drCr: null, declaredCurrencies: [] };
        const crParsed = creditCol !== -1 ? parseMoneyWithMetadata(row[creditCol]) : { cents: 0, drCr: null, declaredCurrencies: [] };
        rowMonetaryCcys.push(...drParsed.declaredCurrencies, ...crParsed.declaredCurrencies);
        const dr = Math.abs(drParsed.cents);
        const cr = Math.abs(crParsed.cents);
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
    } catch (e) {
      if (e instanceof ImportError) throw e;
      throw new ImportError(`Invalid ledger amount at record ${headerIdx + i + 2}. ` + importHelp);
    }
    const currency = resolveRowTransactionCurrency(explicitRowCcy, defaultCurrency, rowMonetaryCcys);

    if (lines.length >= 10000) throw new ImportError(rowLimitMessage);
    if (!amountCents || row.length > headers.length) {
      throw new ImportError(`Check nonzero amount and column count at record ${headerIdx + i + 2}. ` + importHelp);
    }

    const isPaymentReversal = rawType.trim().toUpperCase() === "PAYMENT_REVERSAL";
    const lineType = isPaymentReversal
      ? "PAYMENT"
      : classifyTypeFromLabel(rawType, signed ? "" : rawRef, signedHint, format);
    const payableDeltaCents = isPaymentReversal
      ? amountCents
      : lineType === "INVOICE"
        ? amountCents
        : -amountCents;
    if (rawRef.length > 512) throw new ImportError("Shorten transaction references to 512 characters or fewer.");
    const cleanRef = rawRef.trim() || `ROW-${i + 1}`;

    const normDate = normalizeDate(rawDate, preferDayFirst);
    const invalidDate = dateCol !== -1 && Boolean(rawDate.trim()) && normDate === "1970-01-01";
    if (invalidDate) {
      warnings.push(`Invalid calendar date "${rawDate.trim()}" on ledger line ${cleanRef}; excluded from automatic matching.`);
    }

    lines.push({
      id: `led-${i + 1}`,
      date: normDate,
      ...(invalidDate ? { invalidDate: true } : {}),
      reference: cleanRef,
      normalizedRef: normalizeInvoiceRef(cleanRef),
      type: lineType,
      amountCents,
      payableDeltaCents,
      ...(isPaymentReversal ? { isReversal: true } : {}),
      currency,
      description,
      vendorName,
      sourceFormat: format,
    });
  }

  // B1 (R30 Option A): Resolve the effective vendor BEFORE aggregating opening balances!
  // If no explicit vendor was supplied, infer it when transaction lines belong to strictly one vendor.
  const distinctLineVendors = new Set(lines.map((l) => normVendorKey(l.vendorName)).filter(Boolean));
  const effectiveVKey =
    targetVKey || (distinctLineVendors.size === 1 ? [...distinctLineVendors][0] : "");
  const applicableOpenings = ledgerOpeningEntries.filter((e) => {
    if (effectiveVKey) {
      if (e.vendorKey) return e.vendorKey === effectiveVKey;
      // Unlabeled opening row only applies when no other vendor exists in the ledger
      return distinctLineVendors.size <= 1 && ledgerOpeningEntries.every((o) => !o.vendorKey || o.vendorKey === effectiveVKey);
    }
    return true;
  });
  const distinctOpeningVendors = new Set(applicableOpenings.map((e) => e.vendorKey).filter(Boolean));
  const combinedVendors = new Set([...distinctLineVendors, ...distinctOpeningVendors]);
  let openingBalanceCents = 0;
  if (!effectiveVKey && combinedVendors.size > 1) {
    // Truly ambiguous multi-vendor ledger (multiple transaction vendors without target): do not apply opening balance.
    openingBalanceCents = 0;
  } else {
    const uniqueVals = new Set(applicableOpenings.map((e) => e.cents));
    if (uniqueVals.size > 1) {
      throw new ImportError("Conflicting opening balances detected in AP ledger.");
    }
    openingBalanceCents = uniqueVals.size === 1 ? [...uniqueVals][0] : 0;
  }
  checkedClosing(openingBalanceCents, lines);

  return { format, lines, openingBalanceCents, warnings };
}

export interface ParsedStatementResult {
  lines: SupplierStatementLine[];
  openingBalanceCents: number;
  extractedClosingBalanceCents?: number;
  hasIncompleteControlTotals?: boolean;
  warnings: string[];
}

function parseSignedStatementBalance(
  cell: string,
  extraPolarityIndicators: Array<"DR" | "CR" | undefined> = [],
  side: "STATEMENT" | "LEDGER" = "STATEMENT"
): { ok: true; cents: number; declaredCurrencies: string[] } | { ok: false; reason: string } {
  const parsed = parseMoneyWithMetadata(cell);
  const indicators = new Set<"DR" | "CR">();
  if (parsed.drCr) indicators.add(parsed.drCr);
  for (const ind of extraPolarityIndicators) {
    if (ind) indicators.add(ind);
  }
  if (indicators.size > 1) {
    return { ok: false, reason: "Conflicting DR/CR polarity indicators on balance." };
  }
  // Statement side: DR = +payable, CR = -payable. Ledger (AP liability) side: CR = +payable, DR = -payable.
  const positivePolarity = side === "LEDGER" ? "CR" : "DR";
  const negativePolarity = side === "LEDGER" ? "DR" : "CR";
  if (indicators.has(positivePolarity) && parsed.cents < 0) {
    return { ok: false, reason: `Contradictory negative amount with ${positivePolarity} indicator.` };
  }
  if (indicators.has(negativePolarity)) {
    return { ok: true, cents: -Math.abs(parsed.cents), declaredCurrencies: parsed.declaredCurrencies };
  }
  return { ok: true, cents: parsed.cents, declaredCurrencies: parsed.declaredCurrencies };
}

function extractStandaloneDrCr(cell: string | undefined): "DR" | "CR" | undefined {
  if (!cell) return undefined;
  const m = cell.trim().match(/^(DR|CR)\.?$/i);
  return m ? (m[1].toUpperCase() as "DR" | "CR") : undefined;
}

function extractAllLabelDrCr(cell: string | undefined): Array<"DR" | "CR"> {
  if (!cell) return [];
  const out: Array<"DR" | "CR"> = [];
  for (const m of cell.matchAll(/\b(DR|CR)\.?\b/gi)) {
    out.push(m[1].toUpperCase() as "DR" | "CR");
  }
  return out;
}

const ISO_CCY_RE = /\b(USD|EUR|GBP|INR|AUD|CAD|NZD|SGD|CHF|JPY|HUF|AED|ZAR|MXN|BRL)\b/gi;
const STANDALONE_ISO_CCY_RE = /^(USD|EUR|GBP|INR|AUD|CAD|NZD|SGD|CHF|JPY|HUF|AED|ZAR|MXN|BRL)$/i;

const NON_CURRENCY_3LETTER = new Set([
  "JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC",
  "MON", "TUE", "WED", "THU", "FRI", "SAT", "SUN",
  "THE", "FOR", "DUE", "NET", "TAX", "VAT", "GST", "INV", "PMT", "ACH", "EFT", "REF",
  "DOC", "BAL", "END", "SUM", "QTY", "AMT", "INC", "LTD", "LLC", "PTY", "EST", "UTC",
]);

function resolveRowTransactionCurrency(
  explicitRowCcy: string | undefined,
  defaultCurrency: string,
  monetaryDeclaredCcys: string[]
): string {
  const uniqueMon = [...new Set(monetaryDeclaredCcys.map((c) => c.toUpperCase()))];
  if (explicitRowCcy) {
    const normRowCcy = normalizeStandaloneCurrencyToken(explicitRowCcy) ?? explicitRowCcy.trim().toUpperCase();
    for (const d of uniqueMon) {
      if (!isCurrencyCompatibleWithSettlement(d, normRowCcy)) {
        throw new ImportError(`Transaction amount currency (${d}) conflicts with Currency column (${normRowCcy}).`);
      }
    }
    return normRowCcy;
  }
  const baseCcy = defaultCurrency.toUpperCase();
  if (uniqueMon.length === 0) return baseCcy;
  const isoCodes = uniqueMon.filter((c) => /^[A-Z]{3}$/.test(c));
  if (isoCodes.length > 1) {
    throw new ImportError(`Conflicting currencies on transaction amount (${isoCodes.join(", ")}).`);
  }
  if (isoCodes.length === 1) return isoCodes[0];
  if (uniqueMon.includes("$") && !isCurrencyCompatibleWithSettlement("$", baseCcy)) {
    return "USD";
  }
  return baseCcy;
}

function extractExplicitCurrencies(text: string | undefined): string[] {
  if (!text) return [];
  const found: string[] = [];
  // Strip balance label phrases and dates so remaining 3-letter tokens (e.g. "sek", "cny", "usd") are evaluated case-insensitively (B3 R29).
  const qualifier = text
    .replace(BALANCE_OPEN_RE, " ")
    .replace(BALANCE_EXPLICIT_CLOSE_RE, " ")
    .replace(BALANCE_GENERIC_DUE_RE, " ")
    .replace(/\b\d{4}[-/.]\d{1,2}[-/.]\d{1,2}\b/g, " ")
    .replace(/\b\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}\b/g, " ")
    .replace(/\b(?:as\s+of|on|at|dated|for|per|and|the|due|end|net|sub|amt|bal|total)\b/gi, " ");
  for (const m of qualifier.matchAll(/[({\[]\s*([A-Za-z]{3})\s*[)}\]]/g)) {
    const code = m[1].toUpperCase();
    if (!NON_CURRENCY_3LETTER.has(code)) found.push(code);
  }
  for (const rawTok of qualifier.split(/[\s(),;:/\[\]{}\-]+/)) {
    const tok = rawTok.trim();
    if (!tok) continue;
    if (/^[A-Za-z]{3}$/.test(tok)) {
      const upper = tok.toUpperCase();
      if (!NON_CURRENCY_3LETTER.has(upper)) {
        const norm = normalizeStandaloneCurrencyToken(upper);
        if (norm) found.push(norm);
      }
      continue;
    }
    const norm = normalizeStandaloneCurrencyToken(tok);
    if (norm) found.push(norm);
  }
  if (text.includes("€")) found.push("EUR");
  if (text.includes("£")) found.push("GBP");
  if (text.includes("₹")) found.push("INR");
  if (text.includes("¥")) found.push("JPY");
  return [...new Set(found)];
}

type BalanceControlKind = "OPENING" | "CLOSING_EXPLICIT" | "CLOSING_GENERIC";
type BalanceControlResolution =
  | { ok: true; kind: BalanceControlKind; cents: number }
  | { ok: false; kind: BalanceControlKind; reason: string };

/**
 * Single shared resolver for labeled opening/closing balance controls across BOTH pre-header and table-summary rows.
 * Uses the exact same vocabulary as isSummaryOrTotalRow(), associates each label strictly with its own value
 * and immediately following consecutive standalone DR/CR polarity cells, and stops at any unrelated label or amount.
 */
function resolveRowBalanceControls(
  row: string[],
  settlementCurrency: string,
  currencyCol = -1,
  side: "STATEMENT" | "LEDGER" = "STATEMENT",
  debitCol = -1,
  creditCol = -1
): BalanceControlResolution[] {
  const expectedCcy = settlementCurrency.toUpperCase();
  const results: BalanceControlResolution[] = [];
  for (let col = 0; col < row.length; col++) {
    const cell = row[col].trim();
    if (!cell) continue;
    const isOpen = BALANCE_OPEN_RE.test(cell);
    const isExplicitClose = !isOpen && BALANCE_EXPLICIT_CLOSE_RE.test(cell);
    const isGenericDue = !isOpen && !isExplicitClose && BALANCE_GENERIC_DUE_RE.test(cell);
    if (!isOpen && !isExplicitClose && !isGenericDue) continue;
    const kind: BalanceControlKind = isOpen
      ? "OPENING"
      : isExplicitClose
        ? "CLOSING_EXPLICIT"
        : "CLOSING_GENERIC";

    const labelRe = isOpen
      ? BALANCE_OPEN_RE
      : isExplicitClose
        ? BALANCE_EXPLICIT_CLOSE_RE
        : BALANCE_GENERIC_DUE_RE;
    const m = cell.match(labelRe);
    const inlineTail =
      m && m.index !== undefined
        ? cell
            .slice(m.index + m[0].length)
            .replace(/\b\d{4}[-/.]\d{1,2}[-/.]\d{1,2}\b/g, " ")
            .replace(/\b\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}\b/g, " ")
            .replace(/^(?:\s+|\(\s*\)|[:—–=,]|-(?=\s)|\b(?:as\s+of|on|at|dated)\b)+/gi, "")
            .trim()
        : "";

    const labelPolarities = extractAllLabelDrCr(cell);
    const declaredCurrencies = new Set<string>(extractExplicitCurrencies(cell));
    let candidate: string | undefined;
    let valCol = col;
    let drCrSelectionError: string | undefined;
    if (inlineTail && /\d/.test(inlineTail)) {
      candidate = inlineTail;
      valCol = col;
    } else if (debitCol >= 0 && creditCol >= 0 && (debitCol > col || creditCol > col)) {
      // B2 (R29): When dedicated Debit & Credit columns exist, inspect BOTH columns so zero-filled Debit ("0.00") never masks nonzero Credit!
      const drCell = row[debitCol]?.trim() ?? "";
      const crCell = row[creditCol]?.trim() ?? "";
      const drPopulated = drCell !== "" && drCell !== "-" && drCell !== "—" && drCell !== "–";
      const crPopulated = crCell !== "" && crCell !== "-" && crCell !== "—" && crCell !== "–";
      if (drPopulated || crPopulated) {
        let drCents = 0;
        let crCents = 0;
        try {
          if (drPopulated) drCents = parseMoneyToCents(drCell);
          if (crPopulated) crCents = parseMoneyToCents(crCell);
        } catch {
          drCrSelectionError = "Malformed debit/credit values on balance row.";
        }
        if (!drCrSelectionError) {
          if (drCents !== 0 && crCents !== 0) {
            drCrSelectionError = "Ambiguous simultaneous debit and credit values on balance row.";
          } else if (drCents !== 0) {
            candidate = drCell;
            valCol = debitCol;
          } else if (crCents !== 0) {
            candidate = crCell;
            valCol = creditCol;
          } else {
            // Both populated zero (or one zero, one empty): explicit zero!
            candidate = drPopulated ? drCell : crCell;
            valCol = drPopulated ? debitCol : creditCol;
          }
        }
      }
    } else {
      for (let next = col + 1; next < row.length; next++) {
        const nextCell = row[next].trim();
        if (!nextCell) continue;
        if (
          !/\d/.test(nextCell) ||
          BALANCE_OPEN_RE.test(nextCell) ||
          BALANCE_EXPLICIT_CLOSE_RE.test(nextCell) ||
          BALANCE_GENERIC_DUE_RE.test(nextCell)
        ) {
          candidate = undefined;
        } else {
          candidate = nextCell;
          valCol = next;
        }
        break;
      }
    }
    if (drCrSelectionError) {
      results.push({ ok: false, kind, reason: drCrSelectionError });
      continue;
    }

    // Collect ALL immediately following consecutive standalone DR/CR or currency cells (ISO 3-letter codes OR symbols like £/€/₹)
    // for BOTH inline and adjacent values, stopping at the first non-empty unrelated cell.
    const trailingPolarities: Array<"DR" | "CR"> = [];
    let lastConsumedCol = valCol;
    if (candidate) {
      for (let pIdx = valCol + 1; pIdx < row.length; pIdx++) {
        const pCell = row[pIdx].trim();
        if (!pCell) continue;
        const pol = extractStandaloneDrCr(pCell);
        if (pol) {
          trailingPolarities.push(pol);
          lastConsumedCol = pIdx;
          continue;
        }
        const standaloneCcy = normalizeStandaloneCurrencyToken(pCell);
        if (standaloneCcy) {
          declaredCurrencies.add(standaloneCcy);
          lastConsumedCol = pIdx;
          continue;
        }
        break;
      }
      if (currencyCol >= 0 && currencyCol < row.length) {
        const mappedCcyCell = row[currencyCol]?.trim();
        if (mappedCcyCell) {
          // Any non-empty value in the mapped Currency column MUST be validated (never silently ignored!)
          const normMapped = normalizeStandaloneCurrencyToken(mappedCcyCell) ?? mappedCcyCell.toUpperCase();
          declaredCurrencies.add(normMapped);
        }
      }
    }
    col = lastConsumedCol;

    if (!candidate) {
      // Ignore a trailing descriptive echo like "Brought forward" in a memo column when an opening balance was already resolved on this row.
      if (kind === "OPENING" && /^brought\s+forward$/i.test(cell) && results.some((r) => r.kind === "OPENING" && r.ok)) {
        continue;
      }
      results.push({ ok: false, kind, reason: `${kind.toLowerCase()} balance could not be parsed.` });
      continue;
    }
    // B3 (R28): Enforce Debit/Credit column polarity semantics on balance rows (and reject simultaneous non-zero Debit + Credit!).
    const columnPolarities: Array<"DR" | "CR"> = [];
    if (debitCol >= 0 && creditCol >= 0) {
      const drCell = row[debitCol]?.trim() ?? "";
      const crCell = row[creditCol]?.trim() ?? "";
      if (drCell && /\d/.test(drCell) && crCell && /\d/.test(crCell)) {
        try {
          const drNonZero = parseMoneyToCents(drCell) !== 0;
          const crNonZero = parseMoneyToCents(crCell) !== 0;
          if (drNonZero && crNonZero) {
            results.push({ ok: false, kind, reason: "Ambiguous simultaneous debit and credit values on balance row." });
            continue;
          }
        } catch {
          results.push({ ok: false, kind, reason: "Malformed debit/credit values on balance row." });
          continue;
        }
      }
    }
    if (debitCol >= 0 && valCol === debitCol) columnPolarities.push("DR");
    if (creditCol >= 0 && valCol === creditCol) columnPolarities.push("CR");
    try {
      const res = parseSignedStatementBalance(
        candidate,
        [...labelPolarities, ...trailingPolarities, ...columnPolarities],
        side
      );
      if (!res.ok) {
        results.push({ ok: false, kind, reason: res.reason });
        continue;
      }
      // Include every currency marker consumed by parseMoneyWithDrCr (handles USD150.00, 150.00USD, A$150, £150, etc.)
      for (const ccy of res.declaredCurrencies) declaredCurrencies.add(ccy);
      const incompatibleCcys = [...declaredCurrencies].filter(
        (c) => !isCurrencyCompatibleWithSettlement(c, expectedCcy)
      );
      if (incompatibleCcys.length > 0 || declaredCurrencies.size > 1) {
        results.push({
          ok: false,
          kind,
          reason: `Conflicting or foreign currency on ${kind.toLowerCase()} balance (${[...declaredCurrencies].join(", ")} vs settlement ${expectedCcy}).`,
        });
        continue;
      }
      results.push({ ok: true, kind, cents: res.cents });
    } catch {
      results.push({
        ok: false,
        kind,
        reason: `${kind.toLowerCase()} balance "${candidate.slice(0, 40)}" could not be parsed.`,
      });
    }
  }
  return results;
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

  const rawStmtDates = dataRows.map((r) => (dateCol !== -1 ? r[dateCol] ?? "" : r[0] ?? ""));
  const stmtDateInference = signed
    ? { dayFirst: true, inferred: false, warning: undefined }
    : inferDayFirstFromColumn(rawStmtDates, false);
  if (stmtDateInference.warning) warnings.push(stmtDateInference.warning);
  const stmtPreferDayFirst = stmtDateInference.dayFirst;

  const lines: SupplierStatementLine[] = [];
  const openingValues = new Set<number>();
  const explicitClosingValues = new Set<number>();
  const genericDueValues = new Set<number>();
  let hasIncompleteControlTotals = false;

  const applyRowControls = (controls: BalanceControlResolution[], strictThrowOnMalformed: boolean) => {
    for (const ctrl of controls) {
      if (!ctrl.ok) {
        if (strictThrowOnMalformed && !/conflicting|contradictory/i.test(ctrl.reason)) {
          throw new ImportError(importHelp);
        }
        hasIncompleteControlTotals = true;
        warnings.push(`Incomplete statement coverage: ${ctrl.reason}`);
      } else if (ctrl.kind === "OPENING") {
        openingValues.add(ctrl.cents);
      } else if (ctrl.kind === "CLOSING_EXPLICIT") {
        explicitClosingValues.add(ctrl.cents);
      } else {
        genericDueValues.add(ctrl.cents);
      }
    }
  };

  // B1/B2/B3 (R19–R28): Use the single shared resolver with settlement currency, currencyCol, and debit/credit cols for BOTH pre-header and table-summary rows.
  const settlementCcy = defaultCurrency.toUpperCase();
  for (let i = 0; i < headerIdx; i++) {
    const row = rows[i];
    if (row.every((c) => c.trim() === "")) continue;
    applyRowControls(resolveRowBalanceControls(row, settlementCcy, currencyCol, "STATEMENT", debitCol, creditCol), false);
  }

  for (let i = 0; i < dataRows.length; i++) {
    const row = dataRows[i];
    if (row.every((c) => c.trim() === "")) continue;
    const summaryKind = rowSummary(row, dateCol, refCol, signed);
    if (summaryKind === "OPENING" || summaryKind === "CLOSING") {
      const resolved = resolveRowBalanceControls(row, settlementCcy, currencyCol, "STATEMENT", debitCol, creditCol);
      if (resolved.length > 0) {
        applyRowControls(resolved, true);
      } else {
        // Fail closed if a summary row matched classification but could not be resolved by the shared control resolver.
        hasIncompleteControlTotals = true;
        warnings.push(`Incomplete statement coverage: unrecognized ${summaryKind.toLowerCase()} balance layout.`);
      }
      continue;
    }
    if (summaryKind === "TOTAL") {
      continue;
    }

    const rawDate = dateCol !== -1 ? row[dateCol] ?? "" : row[0] ?? "";
    const rawRef = refCol !== -1 ? row[refCol] ?? "" : row[1] ?? "";
    const rawType = typeCol !== -1 ? row[typeCol] ?? "" : "";
    const explicitRowCcy = currencyCol !== -1 && row[currencyCol]?.trim() ? row[currencyCol].trim() : undefined;
    const description = descCol !== -1 ? row[descCol]?.trim() : undefined;
    const fxRate = fxCol !== -1 ? row[fxCol]?.trim() : undefined;

    let amountCents = 0;
    let debitCents: number | undefined;
    let creditCents: number | undefined;
    let signedHint = 1;
    const rowMonetaryCcys: string[] = [];

    try {
      // Note: On a Supplier Statement (vendor's AR perspective), Debit = Invoice billed (+payable),
      // Credit = Payment or Credit Note reducing what customer owes (-payable).
      const hasDebitCredit =
        (debitCol !== -1 && (row[debitCol] ?? "").trim() !== "") ||
        (creditCol !== -1 && (row[creditCol] ?? "").trim() !== "");

      if (hasDebitCredit) {
        const drParsed = debitCol !== -1 ? parseMoneyWithMetadata(row[debitCol]) : { cents: 0, drCr: null, declaredCurrencies: [] };
        const crParsed = creditCol !== -1 ? parseMoneyWithMetadata(row[creditCol]) : { cents: 0, drCr: null, declaredCurrencies: [] };
        rowMonetaryCcys.push(...drParsed.declaredCurrencies, ...crParsed.declaredCurrencies);
        const dr = Math.abs(drParsed.cents);
        const cr = Math.abs(crParsed.cents);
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
        const parsed = parseMoneyWithMetadata(row[amountCol]);
        rowMonetaryCcys.push(...parsed.declaredCurrencies);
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
    } catch (e) {
      if (e instanceof ImportError) throw e;
      throw new ImportError(`Invalid statement amount at record ${headerIdx + i + 2}. ` + importHelp);
    }
    const currency = resolveRowTransactionCurrency(explicitRowCcy, defaultCurrency, rowMonetaryCcys);

    if (lines.length >= 10000) throw new ImportError(rowLimitMessage);
    if (!amountCents || row.length > headers.length) {
      throw new ImportError(`Check nonzero amount and column count at record ${headerIdx + i + 2}. ` + importHelp);
    }

    const isPaymentReversal = rawType.trim().toUpperCase() === "PAYMENT_REVERSAL";
    let lineType: StatementLineType = isPaymentReversal
      ? "PAYMENT"
      : classifyTypeFromLabel(rawType, signed ? "" : rawRef, signedHint, "STATEMENT");
    // If credit column was populated without explicit type, distinguish CN vs PMT
    if (!isPaymentReversal && signedHint < 0 && lineType === "INVOICE") {
      lineType = /^(?:CN|CRN|CREDIT)/i.test(rawRef.trim()) || /credit/i.test(description ?? "")
        ? "CREDIT_NOTE"
        : "PAYMENT";
    }

    const payableDeltaCents = isPaymentReversal
      ? amountCents
      : lineType === "INVOICE"
        ? amountCents
        : -amountCents;
    if (rawRef.length > 512) throw new ImportError("Shorten transaction references to 512 characters or fewer.");
    const cleanRef = rawRef.trim() || `STMT-${i + 1}`;

    const normDate = normalizeDate(rawDate, stmtPreferDayFirst);
    const invalidDate = dateCol !== -1 && Boolean(rawDate.trim()) && normDate === "1970-01-01";
    if (invalidDate) {
      warnings.push(`Invalid calendar date "${rawDate.trim()}" on statement line ${cleanRef}; excluded from automatic matching.`);
    }

    lines.push({
      id: `stmt-${i + 1}`,
      date: normDate,
      ...(invalidDate ? { invalidDate: true } : {}),
      reference: cleanRef,
      normalizedRef: normalizeInvoiceRef(cleanRef),
      type: lineType,
      amountCents,
      payableDeltaCents,
      ...(isPaymentReversal ? { isReversal: true } : {}),
      debitCents,
      creditCents,
      currency,
      description,
      fxRate,
    });
  }

  if (openingValues.size > 1) {
    hasIncompleteControlTotals = true;
    warnings.push("Incomplete statement coverage: conflicting opening balances detected in supplier statement.");
  }
  let extractedClosingBalanceCents: number | undefined;
  if (explicitClosingValues.size > 1) {
    hasIncompleteControlTotals = true;
    warnings.push("Incomplete statement coverage: conflicting closing balances detected in supplier statement.");
  } else if (explicitClosingValues.size === 1) {
    extractedClosingBalanceCents = [...explicitClosingValues][0];
  } else if (genericDueValues.size > 1) {
    hasIncompleteControlTotals = true;
    warnings.push("Incomplete statement coverage: conflicting payment-due totals detected in supplier statement.");
  } else if (genericDueValues.size === 1) {
    extractedClosingBalanceCents = [...genericDueValues][0];
  }
  const openingBalanceCents = openingValues.size === 1 ? [...openingValues][0] : 0;

  const closing = checkedClosing(openingBalanceCents, lines);
  if (!hasIncompleteControlTotals && extractedClosingBalanceCents !== undefined && closing !== extractedClosingBalanceCents) {
    throw new ImportError("Check the opening balance, signed transactions and closing balance.");
  }

  return {
    lines,
    openingBalanceCents,
    extractedClosingBalanceCents,
    hasIncompleteControlTotals,
    warnings,
  };
}

import { parseMoneyToCents, parseMoneyWithDrCr } from "./money";
import { normalizeDate, normalizeInvoiceRef } from "./normalize";
import type { ApLedgerLine, StatementLineType, SupplierStatementLine } from "./types";

type Fields = Record<string, unknown>;

export const inputAliases = {
  statementCsv: ["statement_csv", "supplier_csv", "supplierCsv", "vendor_csv", "vendorCsv"],
  statementRawText: ["statement_raw_text", "statementText", "statement_text"],
  statementLines: [
    "statement_lines", "statement_rows", "statementRows", "vendor_rows", "vendorRows",
    "supplier_lines", "supplierLines", "supplier_rows", "supplierRows", "vendor_lines", "vendorLines",
    "statement_items", "statementItems", "statement_entries", "statementEntries",
    "statement_transactions", "statementTransactions",
  ],
  ledgerCsv: ["ledger_csv", "ap_csv", "apCsv", "books_csv", "booksCsv"],
  ledgerRawText: ["ledger_raw_text", "ledgerText", "ledger_text"],
  ledgerLines: [
    "ledger_lines", "ledger_rows", "ledgerRows", "ap_rows", "apRows", "ap_lines", "apLines",
    "ledger_items", "ledgerItems", "ledger_entries", "ledgerEntries",
    "ledger_transactions", "ledgerTransactions",
  ],
  vendorName: ["vendor_name"],
  statementCutoffDate: ["statement_cutoff_date"],
  forceLedgerFormat: ["force_ledger_format"],
  statementOpening: ["statement_opening"],
  ledgerOpening: ["ledger_opening"],
  maxWriteOff: ["max_write_off"],
  statementOpeningCents: ["statement_opening_cents"],
  ledgerOpeningCents: ["ledger_opening_cents"],
  maxWriteOffCents: ["max_write_off_cents"],
  writeOffAccount: ["write_off_account"],
  cutoffIgnoreDays: ["cutoff_ignore_days"],
  reconciliationResult: ["reconciliation_result"],
  exportFormat: ["export_format"],
  isSample: ["is_sample"],
};

export const sideAliases = {
  statement: ["statement", "supplierStatement", "supplier_statement", "vendorStatement", "vendor_statement"],
  ledger: ["ledger", "apLedger", "ap_ledger", "erpLedger", "erp_ledger", "books"],
};

export const lineAliases = {
  amountCents: ["amount_cents", "totalCents", "total_cents"],
  amount: [
    "total", "total_amount", "totalAmount", "net_amount", "netAmount", "gross_amount", "grossAmount",
    "value", "amount_due", "amountDue", "invoice_amount", "invoiceAmount", "bill_amount", "billAmount",
    "open_balance", "openBalance", "line_amount", "lineAmount", "subtotal", "sub_total", "amt", "balance",
  ],
  reference: [
    "invoice_number", "invoiceNumber", "invoice_id", "invoiceId", "ref", "doc_ref", "docRef",
    "invoice_no", "invoiceNo", "doc_number", "docNumber", "document_number", "documentNumber",
    "document_ref", "documentRef", "bill_number", "billNumber", "bill_id", "billId",
    "voucher_no", "voucherNo", "voucher_number", "voucherNumber", "ref_no", "refNo",
    "reference_number", "referenceNumber", "tx_id", "txId", "transaction_id", "transactionId",
    "num", "number",
  ],
  date: [
    "doc_date", "docDate", "posting_date", "postingDate", "invoice_date", "invoiceDate",
    "bill_date", "billDate", "transaction_date", "transactionDate", "txn_date", "txnDate",
    "issue_date", "issueDate",
  ],
  type: [
    "doc_type", "docType", "transaction_type", "transactionType", "line_type", "lineType",
    "voucher_type", "voucherType", "kind",
  ],
  description: ["memo", "narration", "notes", "note", "details", "particulars"],
  vendorName: ["vendor_name", "vendor", "supplier", "supplier_name", "supplierName", "contact_name", "contactName"],
  currency: ["currency_code", "currencyCode", "ccy", "curr"],
  credit: ["credit_amount", "creditAmount", "cr"],
  debit: ["debit_amount", "debitAmount", "dr"],
};

function normalizeFieldKey(key: string): string {
  return key
    .replace(/^\*/, "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

const NORMALIZED_LINE_KEY_MAP: Record<string, string> = (() => {
  const map: Record<string, string> = Object.create(null);
  for (const [canonical, names] of Object.entries(lineAliases)) {
    map[normalizeFieldKey(canonical)] = canonical;
    for (const name of names) {
      map[normalizeFieldKey(name)] ??= canonical;
    }
  }
  for (const base of ["id", "reference", "date", "type", "amount", "amountCents", "debit", "credit", "currency", "description", "vendorName"]) {
    map[normalizeFieldKey(base)] = base;
  }
  return map;
})();

function canonicalize(input: Fields, aliases: Record<string, string[]>) {
  const result: Fields = Object.assign(Object.create(null), input);
  for (const [key, names] of Object.entries(aliases)) {
    for (const name of names) {
      if (result[name] !== undefined) result[key] ??= result[name];
    }
  }
  return result;
}

function unwrapRows(value: unknown): unknown {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const wrapper = value as Fields;
    for (const key of ["rows", "transactions", "lines", "entries", "items", "invoices", "records", "data"]) {
      if (Object.hasOwn(wrapper, key) && wrapper[key] != null) return wrapper[key];
    }
    throw new TypeError("Expected a row wrapper");
  }
  return value;
}

function tryJsonRows(text: unknown): unknown {
  if (typeof text !== "string" || !/^\s*[\[{]/.test(text)) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    // Bracketed headers can still be valid CSV.
    return undefined;
  }
}

function normalizeRow(item: unknown): Fields {
  if (!item || typeof item !== "object" || Array.isArray(item)) throw new TypeError("Invalid row");
  const raw = item as Fields;
  const row = canonicalize(raw, lineAliases);
  let hasExplicitAmount = Object.hasOwn(raw, "amount");
  // Fold case/space-variant own keys (e.g. "Date", "Invoice Number", "Total Amount")
  // without touching inherited prototype properties.
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    const norm = normalizeFieldKey(key);
    if (norm === "amount") hasExplicitAmount = true;
    const canonical = NORMALIZED_LINE_KEY_MAP[norm];
    if (canonical && row[canonical] === undefined) {
      row[canonical] = value;
    }
  }
  // A running balance or other amount alias must not displace existing debit/credit columns.
  if ((hasInput(row.debit) || hasInput(row.credit)) && !hasExplicitAmount) {
    delete row.amount;
  }
  if (typeof row.reference === "number") row.reference = String(row.reference);
  if (typeof row.amountCents === "string" && /^[+-]?\d+$/.test(row.amountCents.trim())) {
    row.amountCents = Number(row.amountCents);
  }
  if (row.amountCents != null && !Number.isSafeInteger(row.amountCents)) {
    throw new TypeError("Expected integer cents");
  }
  if (row.vendorName != null && typeof row.vendorName !== "string") {
    throw new TypeError("Expected a supplier name");
  }
  return row;
}

function hasInput(value: unknown) {
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "string") return value.trim() !== "";
  return value != null;
}

export function normalizeReconciliationArgs(input: Fields): Fields {
  const args = canonicalize(input, inputAliases);
  for (const key of ["statementOpening", "ledgerOpening", "maxWriteOff"]) {
    const value = args[key];
    const cents = key + "Cents";
    if (args[cents] != null || value == null) continue;
    if (typeof value !== "number" && typeof value !== "string") throw new TypeError("Expected a decimal amount");
    args[cents] = parseMoneyToCents(value);
  }
  for (const [side, names] of Object.entries(sideAliases)) {
    const lines = side + "Lines";
    const csv = side + "Csv";
    const raw = side + "RawText";
    if (![args[lines], args[csv], args[raw]].some(hasInput)) {
      const shorthand = unwrapRows(names.map(name => args[name]).find(hasInput));
      if (typeof shorthand === "string") {
        args[csv] = shorthand;
      } else if (shorthand != null) {
        args[lines] = shorthand;
      }
    }
  }

  // Unscoped rows supply the statement by default, or the missing ledger.
  const rows = args.rows ?? args.transactions;
  if (rows != null) {
    if (![args.statementLines, args.statementCsv, args.statementRawText].some(hasInput)) args.statementLines = rows;
    else if (![args.ledgerLines, args.ledgerCsv, args.ledgerRawText].some(hasInput)) args.ledgerLines = rows;
  }
  for (const side of Object.keys(sideAliases)) {
    const key = side + "Lines";
    const csv = side + "Csv";
    const raw = side + "RawText";
    let items = unwrapRows(args[key]);
    if (typeof items === "string") {
      const trimmed = items.trim();
      if (!trimmed) {
        items = [];
      } else if (/^[\[{]/.test(trimmed)) {
        items = JSON.parse(trimmed);
      } else {
        if (!hasInput(args[csv])) args[csv] = items;
        delete args[key];
        continue;
      }
    }
    if (!hasInput(items)) {
      const decodedCsv = tryJsonRows(args[csv]);
      if (decodedCsv !== undefined) {
        items = decodedCsv;
        delete args[csv];
      } else {
        const decodedRaw = tryJsonRows(args[raw]);
        if (decodedRaw !== undefined) {
          items = decodedRaw;
          delete args[raw];
        }
      }
    }
    items = unwrapRows(items);
    if (items == null) continue;
    if (!Array.isArray(items)) throw new TypeError("Expected a row array");
    if (items.length > 0 && items.every(entry => typeof entry === "string")) {
      const joined = (items as string[]).map(s => s.trim()).filter(Boolean).join("\n");
      if (joined && !hasInput(args[csv])) args[csv] = joined;
      delete args[key];
      continue;
    }
    args[key] = items.map(normalizeRow);
  }
  if (typeof args.ledgerCsv !== "string" || !args.ledgerCsv.trim()) args.ledgerCsv = args.ledgerRawText;
  const ledgerRows = args.ledgerLines as RawLineInput[] | undefined;
  const statementRows = args.statementLines as RawLineInput[] | undefined;
  args.vendorName ??= ledgerRows?.find(row => row.vendorName)?.vendorName
    ?? statementRows?.find(row => row.vendorName)?.vendorName;
  return args;
}

export interface RawLineInput {
  id?: string;
  vendorName?: string;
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

export function normalizeJsonStatementLines(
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
      const parsed = parseMoneyWithDrCr(it.amount);
      amountCents = Math.abs(parsed.cents);
      signedHint = parsed.drCr === "CR" ? -1 : parsed.drCr === "DR" ? 1 : (parsed.cents < 0 ? -1 : 1);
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

export function normalizeJsonLedgerLines(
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
      const parsed = parseMoneyWithDrCr(it.amount);
      amountCents = Math.abs(parsed.cents);
      signedHint = parsed.drCr === "DR" ? -1 : parsed.drCr === "CR" ? 1 : (parsed.cents < 0 ? -1 : 1);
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
      vendorName: it.vendorName,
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

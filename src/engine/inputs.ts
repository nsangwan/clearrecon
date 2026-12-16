import { parseMoneyToCents } from "./money";
import { normalizeDate, normalizeInvoiceRef } from "./normalize";
import type { ApLedgerLine, StatementLineType, SupplierStatementLine } from "./types";

type Fields = Record<string, unknown>;

export const inputAliases = {
  statementCsv: ["statement_csv", "supplier_csv"],
  statementRawText: ["statement_raw_text", "statementText", "statement_text"],
  statementLines: ["statement_lines", "statement_rows", "vendor_rows", "supplier_lines"],
  ledgerCsv: ["ledger_csv", "ap_csv"],
  ledgerRawText: ["ledger_raw_text", "ledgerText", "ledger_text"],
  ledgerLines: ["ledger_lines", "ledger_rows", "ap_rows", "ap_lines"],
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
  statement: ["statement", "supplierStatement", "supplier_statement"],
  ledger: ["ledger", "apLedger", "ap_ledger"],
};

export const lineAliases = {
  amountCents: ["amount_cents"],
  amount: [
    "total", "total_amount", "net_amount", "gross_amount", "value",
    "amount_due", "invoice_amount", "amountDue", "balance",
  ],
  reference: [
    "invoice_number", "invoice_id", "ref", "doc_ref", "invoice_no", "invoiceNo",
    "doc_number", "docNumber", "document_number", "bill_number", "bill_id", "voucher_no", "number",
  ],
  date: ["doc_date", "posting_date"],
  vendorName: ["vendor_name"],
  credit: ["credit_amount"],
  debit: ["debit_amount"],
};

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
  const row = canonicalize(item as Fields, lineAliases);
  // A running balance or other amount alias must not displace existing debit/credit columns.
  if ((row.debit !== undefined || row.credit !== undefined) && !Object.hasOwn(item, "amount")) {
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
    let items = unwrapRows(args[key]);
    if (typeof items === "string") items = items.trim() ? JSON.parse(items) : [];
    if (!hasInput(items)) {
      const decoded = tryJsonRows(args[csv]);
      if (decoded !== undefined) {
        items = decoded;
        delete args[csv];
      }
    }
    items = unwrapRows(items);
    if (items == null) continue;
    if (!Array.isArray(items)) throw new TypeError("Expected a row array");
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

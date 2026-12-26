import { sampleFlag } from "./demo";
import { parseMoneyToCents, parseMoneyWithDrCr } from "./money";
import { normalizeDate, normalizeInvoiceRef } from "./normalize";
import type { ApLedgerLine, StatementLineType, SupplierStatementLine } from "./types";

type Fields = Record<string, unknown>;

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
export const MAX_JSON_ROWS = 10_000;
const MAX_UNWRAP_DEPTH = 8;
const MAX_JSON_UNWRAP_DEPTH = 3;
const MAX_JSON_STRING_BYTES = 1_500_000;
const TOOL_ARG_WRAPPERS = ["input", "data", "payload", "body", "params", "arguments", "args"] as const;

export const inputAliases = {
  statementCsv: [
    "statement_csv", "supplier_csv", "supplierCsv", "vendor_csv", "vendorCsv",
    "supplier_statement_csv", "supplierStatementCsv", "vendor_statement_csv", "vendorStatementCsv",
    "statement_csv_text", "statementCsvText", "csv_text", "csvText",
    "statement_tsv", "statementTsv", "supplier_statement_tsv", "supplierStatementTsv",
  ],
  statementRawText: [
    "statement_raw_text", "statementText", "statement_text",
    "supplier_statement_text", "supplierStatementText", "vendor_statement_text", "vendorStatementText",
    "raw_text", "rawText",
  ],
  statementLines: [
    "statement_lines", "statement_rows", "statementRows", "vendor_rows", "vendorRows",
    "bankRows", "bank_rows",
    "supplier_lines", "supplierLines", "supplier_rows", "supplierRows", "vendor_lines", "vendorLines",
    "statement_items", "statementItems", "statement_entries", "statementEntries",
    "statement_transactions", "statementTransactions",
    "supplier_items", "supplierItems", "supplier_entries", "supplierEntries",
    "supplier_transactions", "supplierTransactions",
    "vendor_items", "vendorItems", "vendor_entries", "vendorEntries",
    "vendor_transactions", "vendorTransactions",
  ],
  ledgerCsv: [
    "ledger_csv", "ap_csv", "apCsv", "books_csv", "booksCsv",
    "ap_ledger_csv", "apLedgerCsv", "erp_ledger_csv", "erpLedgerCsv", "erp_csv", "erpCsv",
    "ledger_csv_text", "ledgerCsvText",
    "ledger_tsv", "ledgerTsv", "ap_ledger_tsv", "apLedgerTsv",
  ],
  ledgerRawText: [
    "ledger_raw_text", "ledgerText", "ledger_text",
    "ap_text", "apText", "ap_raw_text", "apRawText", "erp_text", "erpText",
  ],
  ledgerLines: [
    "ledger_lines", "ledger_rows", "ledgerRows", "ap_rows", "apRows", "ap_lines", "apLines",
    "ledger_items", "ledgerItems", "ledger_entries", "ledgerEntries",
    "ledger_transactions", "ledgerTransactions",
    "ap_items", "apItems", "ap_entries", "apEntries", "ap_transactions", "apTransactions",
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
  statement: [
    "statement", "supplierStatement", "supplier_statement", "vendorStatement", "vendor_statement",
    "statementData", "statement_data", "supplierData", "supplier_data", "vendorData", "vendor_data",
  ],
  ledger: [
    "ledger", "apLedger", "ap_ledger", "erpLedger", "erp_ledger", "books",
    "ledgerData", "ledger_data", "apData", "ap_data", "erpData", "erp_data",
  ],
};

export const lineAliases = {
  amountCents: ["amount_cents", "totalCents", "total_cents"],
  amount: [
    "transactionAmount", "transaction_amount", "txnAmount", "txn_amount",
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

const NORMALIZED_INPUT_KEY_MAP: Record<string, string> = (() => {
  const map: Record<string, string> = Object.create(null);
  for (const [canonical, names] of Object.entries(inputAliases)) {
    map[normalizeFieldKey(canonical)] = canonical;
    for (const name of names) {
      map[normalizeFieldKey(name)] ??= canonical;
    }
  }
  for (const names of Object.values(sideAliases)) {
    for (const name of names) {
      map[normalizeFieldKey(name)] ??= name;
    }
  }
  for (const base of ["currency", "rows", "transactions", "lines", "sessionId", "isDemo"]) {
    map[normalizeFieldKey(base)] = base;
  }
  return map;
})();

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function parseJsonBounded(raw: string): { ok: true; value: unknown } | { ok: false } {
  if (raw.length > MAX_JSON_STRING_BYTES) return { ok: false };
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { ok: false };
  }
  for (let depth = 0; depth < MAX_JSON_UNWRAP_DEPTH && typeof value === "string"; depth++) {
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > MAX_JSON_STRING_BYTES || !/^[\[{"]/.test(trimmed)) break;
    try {
      value = JSON.parse(trimmed);
    } catch {
      break;
    }
  }
  return { ok: true, value };
}

export function unwrapToolArgs(args: Record<string, unknown>): Record<string, unknown> {
  // Preserve outer options, prefer explicit top-level fields on conflicts,
  // bound nesting depth, decode stringified wrapper objects, and stay prototype-safe.
  const fields = Object.create(null) as Record<string, unknown>;
  let layer: Record<string, unknown> | undefined = args;
  for (let depth = 0; layer && depth < MAX_UNWRAP_DEPTH; depth++) {
    const current: Record<string, unknown> = layer;
    let nextLayer: Record<string, unknown> | undefined;
    let unwrappedKey: string | undefined;

    for (const key of TOOL_ARG_WRAPPERS) {
      if (!Object.hasOwn(current, key)) continue;
      const candidate = current[key];
      if (isPlainObject(candidate) && Object.keys(candidate).length) {
        nextLayer = candidate;
        unwrappedKey = key;
        break;
      }
      if (typeof candidate === "string" && /^\s*[\{"]/.test(candidate)) {
        const parsed = parseJsonBounded(candidate);
        if (parsed.ok && isPlainObject(parsed.value) && Object.keys(parsed.value).length) {
          nextLayer = parsed.value;
          unwrappedKey = key;
          break;
        }
      }
    }

    for (const [key, value] of Object.entries(current)) {
      if (UNSAFE_KEYS.has(key) || key === unwrappedKey) continue;
      if (TOOL_ARG_WRAPPERS.some(name => key === name)) {
        const wrapper = tryJsonRows(value) ?? value;
        if (!hasInput(wrapper) || (isPlainObject(wrapper) && !Object.keys(wrapper).length)) continue;
      }
      const field = NORMALIZED_INPUT_KEY_MAP[normalizeFieldKey(key)];
      if (ROW_INPUT_FIELDS.has(field) && !hasRowInput(value)) continue;
      fields[key] ??= value;
    }

    layer = nextLayer;
  }
  return fields;
}

const EXTRACT_TEXT_KEYS = [
  "rawText", "raw_text", "statementRawText", "statement_raw_text",
  "statementText", "statement_text", "supplierStatementText", "supplier_statement_text",
  "vendorStatementText", "vendor_statement_text",
  "statementCsv", "statement_csv", "supplierStatementCsv", "supplier_statement_csv",
  "vendorStatementCsv", "vendor_statement_csv",
  "statementTsv", "statement_tsv", "supplierCsv", "supplier_csv",
  "vendorCsv", "vendor_csv", "csvText", "csv_text", "tsvText", "tsv_text",
  "text", "statement", "supplierStatement",
  "supplier_statement", "vendorStatement", "vendor_statement",
  "content", "fileContent", "file_content", "fileText", "file_text",
  "extractedText", "extracted_text", "csv", "tsv", "body",
  "document", "documentText", "document_text",
  "ocrText", "ocr_text", "ocr", "pdfText", "pdf_text", "emailText", "email_text", "email",
  "lines", "rows", "transactions", "raw", "markdown", "data", "payload", "input", "params", "arguments", "args",
] as const;

const EXACT_EXTRACT_TEXT_KEYS = new Set<string>(EXTRACT_TEXT_KEYS);
const NORMALIZED_EXTRACT_TEXT_KEYS = new Set(EXTRACT_TEXT_KEYS.map(normalizeFieldKey));
const EXTRACT_CURRENCY_KEYS = ["defaultCurrency", "default_currency", "currency", "currencyCode", "currency_code", "ccy"] as const;
const NORMALIZED_EXTRACT_CURRENCY_KEYS = new Set(EXTRACT_CURRENCY_KEYS.map(normalizeFieldKey));

function extractCurrencyFromFields(fields: Record<string, unknown>): string | undefined {
  for (const key of EXTRACT_CURRENCY_KEYS) {
    if (!Object.hasOwn(fields, key)) continue;
    const val = fields[key];
    if (typeof val === "string" && val.trim()) {
      return val.trim().toUpperCase();
    }
  }
  for (const [key, value] of Object.entries(fields)) {
    if (UNSAFE_KEYS.has(key)) continue;
    if (!NORMALIZED_EXTRACT_CURRENCY_KEYS.has(normalizeFieldKey(key))) continue;
    if (typeof value === "string" && value.trim()) {
      return value.trim().toUpperCase();
    }
  }
  return undefined;
}

function coerceExtractTextValue(value: unknown, depth = 0): { rawText: string; currency?: string } {
  if (depth >= MAX_UNWRAP_DEPTH) return { rawText: "" };
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^[\[{"]/.test(trimmed)) {
      const parsed = parseJsonBounded(trimmed);
      if (parsed.ok) return coerceExtractTextValue(parsed.value, depth + 1);
    }
    return { rawText: value };
  }
  if (Array.isArray(value) && value.length > 0 && value.every((entry) => typeof entry === "string")) {
    return { rawText: (value as string[]).map((s) => s.trim()).filter(Boolean).join("\n") };
  }
  if (isPlainObject(value)) {
    const nestedCurrency = extractCurrencyFromFields(value);
    for (const key of EXTRACT_TEXT_KEYS) {
      if (!Object.hasOwn(value, key)) continue;
      const candidate = coerceExtractTextValue(value[key], depth + 1);
      if (candidate.rawText.trim()) {
        return { rawText: candidate.rawText, currency: candidate.currency ?? nestedCurrency };
      }
    }
    for (const [key, nested] of Object.entries(value)) {
      if (UNSAFE_KEYS.has(key) || EXACT_EXTRACT_TEXT_KEYS.has(key)) continue;
      if (!NORMALIZED_EXTRACT_TEXT_KEYS.has(normalizeFieldKey(key))) continue;
      const candidate = coerceExtractTextValue(nested, depth + 1);
      if (candidate.rawText.trim()) {
        return { rawText: candidate.rawText, currency: candidate.currency ?? nestedCurrency };
      }
    }
  }
  return { rawText: "" };
}

function extractFieldsFromObject(obj: Fields) {
  const { rawText, currency } = coerceExtractTextValue(obj);
  const sample = obj.isSample ?? obj.is_sample;
  const isSample = sampleFlag(sample);
  return { rawText, defaultCurrency: currency ?? "USD", ...(isSample ? { isSample } : {}) };
}

export function parseExtractStatementBody(
  rawBody: string,
  contentTypeHeader: string
): { ok: true; rawText: string; defaultCurrency: string; isSample?: boolean } | { ok: false; error: string } {
  const contentType = contentTypeHeader.toLowerCase();
  const trimmed = rawBody.trim();

  const isForm = contentType.startsWith("application/x-www-form-urlencoded");
  if (contentType.startsWith("text/") || isForm) {
    // A decoded empty JSON envelope is still empty, never literal statement text.
    if (/^[\[{"]/.test(trimmed) || trimmed === "null") {
      const parsed = parseJsonBounded(trimmed);
      if (parsed.ok) {
        if (isPlainObject(parsed.value)) return { ok: true, ...extractFieldsFromObject(parsed.value) };
        const { rawText, currency } = coerceExtractTextValue(parsed.value);
        return { ok: true, rawText, defaultCurrency: currency ?? "USD" };
      }
    }
    if (!isForm) return { ok: true, rawText: rawBody, defaultCurrency: "USD" };
    const formObj = Object.create(null) as Record<string, unknown>;
    for (const [k, v] of new URLSearchParams(rawBody).entries()) {
      if (!UNSAFE_KEYS.has(k) && formObj[k] === undefined) formObj[k] = v;
    }
    const extracted = extractFieldsFromObject(formObj);
    // Handle `curl -d '2026-03-31 INV-1001 1250.00'` (raw text without key=value form pairs).
    if (!extracted.rawText.trim() && trimmed && !rawBody.includes("=") && !/^[\[{]/.test(trimmed)) {
      return { ok: true, rawText: rawBody, defaultCurrency: extracted.defaultCurrency };
    }
    return { ok: true, ...extracted };
  }

  if (!trimmed) {
    return { ok: true, rawText: "", defaultCurrency: "USD" };
  }

  const parsed = parseJsonBounded(rawBody);
  if (!parsed.ok) {
    // Allow headerless / non-JSON plain text or CSV payloads, while keeping explicit JSON strict.
    const isExplicitJson = contentType.includes("json");
    if (!isExplicitJson && !/^[\[{]/.test(trimmed)) {
      return { ok: true, rawText: rawBody, defaultCurrency: "USD" };
    }
    return {
      ok: false,
      error: "Invalid JSON body. Send JSON with a rawText string or Content-Type: text/plain.",
    };
  }

  if (typeof parsed.value === "string") {
    return { ok: true, rawText: parsed.value, defaultCurrency: "USD" };
  }
  if (Array.isArray(parsed.value)) {
    const joined = coerceExtractTextValue(parsed.value);
    return { ok: true, rawText: joined.rawText, defaultCurrency: "USD" };
  }
  if (isPlainObject(parsed.value)) {
    const extracted = extractFieldsFromObject(parsed.value);
    return { ok: true, ...extracted };
  }
  return { ok: true, rawText: "", defaultCurrency: "USD" };
}

export function parseReconcileRequestBody(
  rawBody: string,
  contentTypeHeader: string
): { ok: true; rawObj: Record<string, unknown> } | { ok: false; error: string } {
  const contentType = contentTypeHeader.toLowerCase();
  const trimmed = rawBody.trim();

  if (contentType.startsWith("application/x-www-form-urlencoded")) {
    // Handle `curl -d '{"statementLines":...}'` without `-H 'Content-Type: application/json'`.
    if (/^[\{"]/.test(trimmed)) {
      const parsed = parseJsonBounded(trimmed);
      if (parsed.ok && isPlainObject(parsed.value)) {
        return { ok: true, rawObj: parsed.value };
      }
    }
    const formObj = Object.create(null) as Record<string, unknown>;
    for (const [k, v] of new URLSearchParams(rawBody).entries()) {
      if (!UNSAFE_KEYS.has(k) && formObj[k] === undefined) {
        formObj[k] = v;
      }
    }
    if (trimmed && !rawBody.includes("=") && !/^[\[{]/.test(trimmed)) {
      return { ok: true, rawObj: { statementCsv: rawBody } };
    }
    return { ok: true, rawObj: formObj };
  }

  if (contentType.startsWith("text/")) {
    if (/^[\[{"]/.test(trimmed)) {
      const parsedTextJson = parseJsonBounded(trimmed);
      if (parsedTextJson.ok && isPlainObject(parsedTextJson.value)) {
        return { ok: true, rawObj: parsedTextJson.value };
      }
    }
    return { ok: true, rawObj: { statementCsv: rawBody } };
  }

  const parsed = parseJsonBounded(rawBody || "{}");
  if (!parsed.ok) {
    return {
      ok: false,
      error: "Invalid JSON body. Send a JSON object with statementCsv/statementLines and ledgerCsv/ledgerLines.",
    };
  }
  if (!isPlainObject(parsed.value)) {
    return {
      ok: false,
      error: "Expected a JSON object with statementCsv/statementLines and ledgerCsv/ledgerLines.",
    };
  }
  return { ok: true, rawObj: parsed.value };
}

function canonicalize(input: Fields, aliases: Record<string, string[]>) {
  const result: Fields = Object.create(null);
  for (const [key, value] of Object.entries(input)) {
    if (!UNSAFE_KEYS.has(key)) result[key] = value;
  }
  for (const [key, names] of Object.entries(aliases)) {
    for (const name of names) {
      if (result[name] !== undefined) result[key] ??= result[name];
    }
  }
  return result;
}

const ROW_WRAPPER_KEYS = [
  "rows", "transactions", "lines", "entries", "items", "invoices", "records", "data",
  "bills", "payments", "vouchers", "documents",
  "statementLines", "statement_lines", "statementRows", "statement_rows",
  "statementCsv", "statement_csv", "statementText", "statement_text",
  "statementRawText", "statement_raw_text",
  "ledgerLines", "ledger_lines", "ledgerRows", "ledger_rows",
  "ledgerCsv", "ledger_csv", "ledgerText", "ledger_text",
  "ledgerRawText", "ledger_raw_text",
  "csv", "csvText", "csv_text", "tsv", "tsvText", "tsv_text", "text", "rawText", "raw_text", "content",
  "payload", "input", "body", "params", "arguments", "args",
] as const;

function looksLikeSingleRowObject(wrapper: Fields): boolean {
  for (const key of Object.keys(wrapper)) {
    if (UNSAFE_KEYS.has(key)) continue;
    const canonical = NORMALIZED_LINE_KEY_MAP[normalizeFieldKey(key)];
    if (canonical && (canonical === "amount" || canonical === "amountCents" || canonical === "debit" || canonical === "credit" || canonical === "reference")) {
      return true;
    }
  }
  return false;
}

// Only skip empty containers during source selection. Never filter individual rows or money.
const ROW_INPUT_FIELDS = new Set([
  "rows", "transactions", "lines", ...Object.values(sideAliases).flat(),
  "statementLines", "statementCsv", "statementRawText", "ledgerLines", "ledgerCsv", "ledgerRawText",
]);

function hasRowInput(value: unknown) {
  return hasInput(tryJsonRows(value) ?? value);
}

function unwrapRows(value: unknown, depth = 0): unknown {
  if (depth >= MAX_UNWRAP_DEPTH) return value;
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const wrapper = value as Fields;
    let emptyWrapper = false;
    for (const key of ROW_WRAPPER_KEYS) {
      if (!Object.hasOwn(wrapper, key)) continue;
      if (hasRowInput(wrapper[key])) return unwrapRows(wrapper[key], depth + 1);
      emptyWrapper = true;
    }
    if (looksLikeSingleRowObject(wrapper)) {
      return [wrapper];
    }
    if (emptyWrapper) return [];
    throw new TypeError("Expected a row wrapper");
  }
  return value;
}

function tryJsonRows(text: unknown): unknown {
  if (typeof text !== "string" || !/^\s*[\[{"]/.test(text)) return undefined;
  const parsed = parseJsonBounded(text);
  if (!parsed.ok) {
    // Bracketed headers can still be valid CSV.
    return undefined;
  }
  if (Array.isArray(parsed.value) || isPlainObject(parsed.value)) {
    return parsed.value;
  }
  return undefined;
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
  // Empty spreadsheet cells are absent. A numeric zero remains explicit.
  for (const key of ["debit", "credit", "amount", "amountCents"]) {
    const value = row[key];
    if (value == null || (typeof value === "string" && !value.trim())) delete row[key];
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

export function hasReconciliationData(args: Record<string, unknown>) {
  // Normalization has already folded aliases, side wrappers and ledgerRawText into these fields.
  return [args.statementLines, args.ledgerLines].some(rows => Array.isArray(rows) && rows.length > 0)
    || [args.statementCsv, args.statementRawText, args.ledgerCsv].some(text => typeof text === "string" && text.trim() !== "");
}

export function normalizeReconciliationArgs(input: Fields): Fields {
  const args = canonicalize(input, inputAliases);
  // Fold case/hyphen/space-variant own top-level keys (e.g. "StatementCsv", "ledger-lines")
  // without touching inherited prototype properties.
  for (const [key, value] of Object.entries(input)) {
    if (UNSAFE_KEYS.has(key) || value === undefined) continue;
    const canonical = NORMALIZED_INPUT_KEY_MAP[normalizeFieldKey(key)];
    if (canonical && args[canonical] === undefined) {
      args[canonical] = value;
    }
  }
  // A rows envelope may contain both sides. Only copy recognized side fields,
  // and never replace an explicit outer side or promote nested options.
  for (const key of ["rows", "transactions", "lines"]) {
    const value = tryJsonRows(args[key]) ?? args[key];
    if (!hasInput(value) || (isPlainObject(value) && !Object.keys(value).length)) delete args[key];
    else args[key] = value;
  }
  const envelope = args.rows != null ? "rows" : args.transactions != null ? "transactions" : "lines";
  const nested = args[envelope];
  if (isPlainObject(nested)) {
    for (const [side, names] of Object.entries(sideAliases)) {
      const keys = [side + "Lines", side + "Csv", side + "RawText", ...names];
      const supplied = keys.some(key => hasRowInput(args[key]));
      for (const [key, value] of Object.entries(nested)) {
        const field = NORMALIZED_INPUT_KEY_MAP[normalizeFieldKey(key)];
        if (!keys.includes(field)) continue;
        delete args[envelope];
        if (!supplied && hasRowInput(value) && !hasRowInput(args[field])) args[field] = value;
      }
    }
  }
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
  const data = typeof args.data === "string" ? tryJsonRows(args.data) : args.data;
  const rows = args.rows ?? args.transactions ?? (Array.isArray(data) ? data : undefined);
  if (rows != null) {
    if (![args.statementLines, args.statementCsv, args.statementRawText].some(hasInput)) args.statementLines = rows;
    else if (![args.ledgerLines, args.ledgerCsv, args.ledgerRawText].some(hasInput)) args.ledgerLines = rows;
  }
  // Bare statement wrappers never override an explicit side or become a second ledger.
  if (![args.statementLines, args.statementCsv, args.statementRawText].some(hasInput)) {
    const bare = args.lines ?? [args.csv, args.input, args.data, args.payload, args.body]
      .find(value => hasInput(value) && (Array.isArray(value) || typeof value === "string"));
    if (bare !== undefined) args.statementLines = bare;
  }
  for (const side of Object.keys(sideAliases)) {
    const key = side + "Lines";
    const csv = side + "Csv";
    const raw = side + "RawText";
    if (!hasInput(args[key]) && (Array.isArray(args[csv]) || isPlainObject(args[csv]))) {
      args[key] = args[csv];
      delete args[csv];
    }
    let items = unwrapRows(args[key]);
    if (typeof items === "string") {
      const trimmed = items.trim();
      if (!trimmed) {
        items = [];
      } else if (/^[\[{]/.test(trimmed)) {
        const parsed = parseJsonBounded(trimmed);
        if (!parsed.ok) throw new SyntaxError("Invalid JSON rows");
        items = parsed.value;
      } else if (/^"/.test(trimmed)) {
        const parsed = parseJsonBounded(trimmed);
        if (parsed.ok && (Array.isArray(parsed.value) || isPlainObject(parsed.value))) {
          items = parsed.value;
        } else {
          if (!hasInput(args[csv])) args[csv] = parsed.ok && typeof parsed.value === "string" ? parsed.value : items;
          delete args[key];
          continue;
        }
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
    if (typeof items === "string") {
      if (!hasInput(args[csv])) args[csv] = items;
      delete args[key];
      continue;
    }
    if (items == null) continue;
    if (!Array.isArray(items)) throw new TypeError("Expected a row array");
    if (items.length > MAX_JSON_ROWS) throw new RangeError("Too many rows");
    if (items.length > 0 && items.every(entry => typeof entry === "string")) {
      const strEntries = (items as string[]).map(s => s.trim()).filter(Boolean);
      if (strEntries.length > 0 && strEntries.every(s => s.startsWith("{"))) {
        const parsedRows: unknown[] = [];
        let allJsonObjects = true;
        for (const s of strEntries) {
          const parsed = parseJsonBounded(s);
          if (parsed.ok && isPlainObject(parsed.value)) {
            parsedRows.push(parsed.value);
          } else {
            allJsonObjects = false;
            break;
          }
        }
        if (allJsonObjects) {
          args[key] = parsedRows.map(normalizeRow);
          continue;
        }
      }
      const joined = strEntries.join("\n");
      if (joined && !hasInput(args[csv])) args[csv] = joined;
      delete args[key];
      continue;
    }
    args[key] = items.map(normalizeRow);
  }
  if (typeof args.ledgerCsv !== "string" || !args.ledgerCsv.trim()) args.ledgerCsv = args.ledgerRawText;
  const ledgerRows = args.ledgerLines as RawLineInput[] | undefined;
  const statementRows = args.statementLines as RawLineInput[] | undefined;
  const distinctVendors = new Set(
    [...(ledgerRows ?? []), ...(statementRows ?? [])]
      .map((r) => (typeof r.vendorName === "string" ? r.vendorName.trim() : ""))
      .filter(Boolean)
  );
  if (!args.vendorName && distinctVendors.size === 1) {
    args.vendorName = [...distinctVendors][0];
  }
  if (args.isSample !== undefined) args.isSample = sampleFlag(args.isSample);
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

    const normDate = normalizeDate(it.date);
    const invalidDate = Boolean(typeof it.date === "string" && it.date.trim()) && normDate === "1970-01-01";
    out.push({
      id: it.id || `stmt-${i + 1}`,
      date: normDate,
      ...(invalidDate ? { invalidDate: true } : {}),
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

    const normDate = normalizeDate(it.date);
    const invalidDate = Boolean(typeof it.date === "string" && it.date.trim()) && normDate === "1970-01-01";
    out.push({
      vendorName: it.vendorName,
      id: it.id || `led-${i + 1}`,
      date: normDate,
      ...(invalidDate ? { invalidDate: true } : {}),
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

import { formatPlainDecimal, parseMoneyToCents } from "./money";

export class ImportError extends Error {}

export const rowLimitMessage = "Split the export into at most 10,000 transactions per request.";

export function checkedClosing(opening: number, lines: { payableDeltaCents: number }[]) {
  let running = opening;
  for (const line of lines) {
    running += line.payableDeltaCents;
    if (!Number.isSafeInteger(running)) throw new ImportError("Split the export into smaller monetary totals.");
  }
  return running;
}

export const importHelp =
  "Export one account and currency as UTF-8 CSV with Date, Reference and signed Amount. Check every row, including quotes and decimals. For PDFs, copy the transaction table or use OCR first.";

export function checkSource(text: string) {
  if (/^(?:%PDF-|PK\x03\x04|\xD0\xCF|OFXHEADER:|<OFX\b|<\?xml|<Document\b|\{1:)/i.test(text.trimStart()) ||
      /[\0\uFFFD]/.test(text)) {
    throw new ImportError("Binary files, damaged text, OFX/QFX and XML require conversion. " + importHelp);
  }
  if (/\b(?:cash book )?balance carried forward\b/i.test(text) && /\b(?:meeting|minutes|budget)\b/i.test(text)) {
    throw new ImportError("Separate cash book receipts, payments and prior-period adjustments from meeting notes. " + importHelp);
  }
}

// Normalize known export schemas before fuzzy AP header matching can select a
// running balance, gross amount, expense category or entity as transaction data.
export function normalizeExport(rows: string[][]): string[][] {
  try {
    return mapExport(rows);
  } catch (error) {
    if (error instanceof ImportError) throw error;
    throw new ImportError(importHelp);
  }
}

function mapExport(rows: string[][]): string[][] {
  if (!rows.length) return rows;
  const header = rows[0].map(c => c.toLowerCase());
  const has = (...names: string[]) => names.every(name => header.includes(name));
  if (has("transfer total currency", "currency", "amount")) {
    throw new ImportError("Separate asset quantities from settlement currency and export the fiat transactions. " + importHelp);
  }
  const spend = has("department", "transaction number", "spend") ||
    has("department family", "transaction number", "expense type", "amount");
  const stripe = has("balance_transaction_id", "created_utc", "net", "currency");
  const hungarian = has("könyvelés dátuma", "összeg", "devizanem");
  const bank = header.length === 5 && has("date", "details", "debit", "credit", "balance");
  if (!spend && !stripe && !hungarian && !bank) return rows;

  if (new Set(header).size !== header.length) throw new ImportError("Remove duplicate export headers. " + importHelp);
  const result = [["Date", "Reference", "Amount", "Currency", "Description", "Supplier"]];
  let previous: number | undefined;
  for (const row of rows.slice(1)) {
    const get = (name: string) => row[header.indexOf(name)] ?? "";
    if (row.length !== header.length) throw new ImportError(importHelp);
    if ((stripe && !get("currency")) || (hungarian && !get("devizanem"))) throw new ImportError(importHelp);
    if (spend) {
      const date = get("date").match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
      if (!date) throw new ImportError("Check day/month/year in the spending export.");
      result.push([`${date[3]}-${date[2]}-${date[1]}`, get("transaction number"), get("spend") || get("amount"),
        get("currency") || "GBP", get("description") || get("expense type"), get("supplier name") || get("supplier")]);
    } else if (stripe) {
      result.push([get("created_utc").split(" ")[0], get("balance_transaction_id"), get("net"),
        get("currency"), get("description"), ""]);
    } else if (hungarian) {
      result.push([get("könyvelés dátuma"), get("tranzakcióazonosító"), get("összeg"),
        get("devizanem"), get("közlemény"), get("partner név")]);
    } else {
      const [debit, credit, balance] = ["debit", "credit", "balance"].map(key => {
        const cell = get(key);
        if (cell && !/^[+-]?\d+(?:[.,]\d{1,2})?$/.test(cell)) throw new ImportError(importHelp);
        return parseMoneyToCents(cell);
      });
      if (!get("balance") || debit < 0 || credit < 0 || Boolean(debit) === Boolean(credit) ||
          (previous !== undefined && previous + credit - debit !== balance)) {
        throw new ImportError("Check chronological order and running balances. Each balance must equal the previous balance plus credit minus debit.");
      }
      const opening = balance - credit + debit;
      if (!Number.isSafeInteger(opening)) throw new ImportError(importHelp);
      if (previous === undefined) result.push(["Opening Balance", "", formatPlainDecimal(opening), "", "", ""]);
      previous = balance;
      result.push([get("date"), get("details"), formatPlainDecimal(credit - debit), "", get("details"), ""]);
    }
  }
  if (previous !== undefined) result.push(["Closing Balance", "", formatPlainDecimal(previous), "", "", ""]);
  if (new Set(result.slice(1).map(row => row[3].toUpperCase())).size > 1) {
    throw new ImportError("Split the export by currency. " + importHelp);
  }
  return result;
}

export function checkBothSides(input: Record<string, unknown>, statements: number, ledgers: number) {
  const supplied = (value: unknown) => typeof value === "string" && value.trim() !== "";
  if ((Array.isArray(input.statementLines) && input.statementLines.length > statements) ||
      (Array.isArray(input.ledgerLines) && input.ledgerLines.length > ledgers)) throw new ImportError(importHelp);
  if ((ledgers && !statements && (supplied(input.statementCsv) || supplied(input.statementRawText))) ||
      (statements && !ledgers && supplied(input.ledgerCsv))) throw new ImportError(importHelp);
}

import { ImportError } from "./imports";
import { normalizeInvoiceRef } from "./normalize";
import type { SupplierStatementLine } from "./types";

// Accept only a single, continuous account statement. Intermediate pages
// must close exactly and carry their closing balance into the next page.
export const mt940Tag = /^:(?:60[FM]|61|62[FM]):/m;

export function parseMt940(text: string) {
  const invalid = () => new ImportError(
    "Check MT940 account, currency, :61: transactions and :60:/:62: balances. Supply one complete statement or export signed CSV."
  );
  function cents(sign: string, amount: string) {
    const [units, fraction] = amount.split(",");
    const value = Number(units + fraction.padEnd(2, "0"));
    if (!Number.isSafeInteger(value)) throw invalid();
    return sign === "D" ? -value : value;
  }

  const lines: SupplierStatementLine[] = [];
  let state: "start" | "open" | "between" | "closed" = "start";
  let account = "";
  let pageAccount = "";
  let currency = "";
  let openingBalanceCents = 0;
  let running = 0;
  let previousTag = "";
  let pendingHeader = false;
  for (const raw of text.split(/\r\n?|\n/)) {
    const line = raw.trim();
    if (!line || line === "-" || line === "\x01" || line === "-\x03") continue;
    if (/^:64:[CD]\d{6}[A-Z]{3}\d{1,15},\d{0,2}$/.test(line) && state === "closed") continue;
    if (line.startsWith(":25:")) {
      if (pageAccount || state === "open") throw invalid();
      pageAccount = line.slice(4);
    } else if (line.startsWith(":60") || line.startsWith(":62")) {
      const balance = line.match(/^:(60|62)(F|M):([CD])\d{6}([A-Z]{3})(\d{1,15},\d{0,2})$/);
      if (!balance) throw invalid();
      const [, tag, kind, sign, code, amount] = balance;
      const value = cents(sign, amount);
      if (tag === "60") {
        if (!pageAccount || state === "open") throw invalid();
        if (state === "start") {
          if (kind !== "F") throw invalid();
          account = pageAccount;
          currency = code;
          openingBalanceCents = running = value;
        } else if (kind !== (state === "between" ? "M" : "F") || value !== running || account !== pageAccount || currency !== code) {
          throw invalid();
        }
        pendingHeader = false;
        pageAccount = "";
        state = "open";
      } else {
        if (state !== "open" || currency !== code || running !== value) throw invalid();
        state = kind === "M" ? "between" : "closed";
      }
    } else if (line.startsWith(":61:")) {
      const entry = line.match(/^:61:(\d{2})(\d{2})(\d{2})(?:\d{4})?([CD])([A-Z]?)(\d{1,15},\d{0,2})[NF][A-Z0-9]{3}(.{1,35})$/);
      if (state !== "open" || !entry || lines.length >= 10000) throw invalid();
      const [, year, month, day, sign, funds, amount, ref] = entry;
      if (funds && funds !== currency[2]) throw invalid();
      const date = (Number(year) >= 70 ? "19" : "20") + year + "-" + month + "-" + day;
      if (!Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date) throw invalid();
      const delta = cents(sign, amount);
      running += delta;
      if (!delta || !Number.isSafeInteger(running)) throw invalid();
      const reference = ref.replace(/^NONREF\/\//, "").replace(/\/\/NONREF$/, "");
      if (!reference || reference === "NONREF") {
        throw new ImportError("Supply a transaction reference in :61: or export CSV with an explicit Reference column.");
      }
      lines.push({
        id: `stmt-${lines.length + 1}`, date, currency, reference,
        normalizedRef: normalizeInvoiceRef(reference),
        type: delta > 0 ? "INVOICE" : "PAYMENT", amountCents: Math.abs(delta), payableDeltaCents: delta,
      });
    } else if (line.startsWith(":86:") || (!line.startsWith(":") && ["61", "86"].includes(previousTag))) {
      const last = lines.at(-1);
      if (!last || state !== "open") throw invalid();
      last.description = (last.description ? last.description + "\n" : "") + line.replace(/^:86:/, "");
    } else if (/^:(?:20|28C?):/.test(line) && state !== "open") {
      pendingHeader = true;
    } else {
      throw invalid();
    }
    if (line.startsWith(":")) previousTag = line.slice(1, 3);
  }
  if (pendingHeader || pageAccount || state !== "closed" || !lines.length) throw invalid();
  return { lines, openingBalanceCents, extractedClosingBalanceCents: running, warnings: [] as string[] };
}

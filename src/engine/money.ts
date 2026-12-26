/**
 * 100% Deterministic Integer-Cent Money Arithmetic.
 * Never uses floating-point multiplication (such as parseFloat(x) * 100) to avoid IEEE-754 drift.
 */

export interface ParsedTallyMoney {
  cents: number;
  drCr: "DR" | "CR" | null;
}

export interface ParsedMoneyMetadata extends ParsedTallyMoney {
  declaredCurrencies: string[];
}

const SYMBOL_TO_CURRENCY: Record<string, string> = {
  "€": "EUR",
  "£": "GBP",
  "₹": "INR",
  "¥": "JPY",
  "A$": "AUD",
  "C$": "CAD",
  "NZ$": "NZD",
  "S$": "SGD",
};

/**
 * Normalizes a standalone currency cell (e.g. "SEK", "CNY", "USD", "EUR", "£", "€", "₹", "A$")
 * into an uppercase currency identifier. Accepts any 3-letter ISO code rather than a tiny whitelist.
 */
export function normalizeStandaloneCurrencyToken(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (SYMBOL_TO_CURRENCY[trimmed]) return SYMBOL_TO_CURRENCY[trimmed];
  if (trimmed === "$") return "$";
  if (/^[A-Za-z]{3}$/.test(trimmed)) return trimmed.toUpperCase();
  return undefined;
}

export function isCurrencyCompatibleWithSettlement(declared: string, settlementCurrency: string): boolean {
  const s = settlementCurrency.toUpperCase();
  const d = declared.toUpperCase();
  if (d === s) return true;
  if (d === "$") return ["USD", "AUD", "CAD", "NZD", "SGD", "MXN", "HKD"].includes(s);
  return false;
}

export function parseMoneyWithMetadata(input: string | number | null | undefined): ParsedMoneyMetadata {
  if (input === null || input === undefined) {
    return { cents: 0, drCr: null, declaredCurrencies: [] };
  }
  if (typeof input === "number") {
    if (!Number.isFinite(input)) {
      throw new Error(`Invalid monetary number: ${String(input)}`);
    }
    return { cents: parseDecimalStringToCents(input.toFixed(6)), drCr: null, declaredCurrencies: [] };
  }

  let s = input.trim();
  if (s === "" || s === "-" || s === "—" || s === "–") {
    return { cents: 0, drCr: null, declaredCurrencies: [] };
  }

  let drCr: "DR" | "CR" | null = null;
  const drCrMatch = s.match(/\b(CR|DR)\.?\s*$/i);
  if (drCrMatch) {
    drCr = drCrMatch[1].toUpperCase() === "CR" ? "CR" : "DR";
    s = s.slice(0, drCrMatch.index).trim();
  }

  const parsed = parseCleanMoneyStringWithCurrency(s);
  return { cents: parsed.cents, drCr, declaredCurrencies: parsed.declaredCurrencies };
}

export function parseMoneyWithDrCr(input: string | number | null | undefined): ParsedTallyMoney {
  const { cents, drCr } = parseMoneyWithMetadata(input);
  return { cents, drCr };
}

export function parseMoneyToCents(input: string | number | null | undefined): number {
  return parseMoneyWithDrCr(input).cents;
}

function parseCleanMoneyStringWithCurrency(raw: string): { cents: number; declaredCurrencies: string[] } {
  let s = raw.trim();
  if (!s) return { cents: 0, declaredCurrencies: [] };

  let negative = false;
  const declaredCurrencies: string[] = [];

  // Accounting parentheses: ($1,234.56) or (1234.56)
  if (s.startsWith("(") && s.endsWith(")")) {
    negative = true;
    s = s.slice(1, -1).trim();
  }

  // Capture & strip currency codes/symbols in ONE place so monetary parsing and currency validation can NEVER diverge (B1 R25).
  const prefixMatch = s.match(
    /^(USD|GBP|EUR|INR|AUD|CAD|NZD|SGD|CHF|JPY|HUF|(?:A|C|S|NZ)\$)(?=\s|[$£€₹¥]|[0-9(+\-])/i
  );
  if (prefixMatch) {
    const tok = prefixMatch[1].toUpperCase();
    declaredCurrencies.push(SYMBOL_TO_CURRENCY[tok] ?? tok);
    s = s.slice(prefixMatch[0].length).trim();
  }
  const suffixMatch = s.match(/(USD|GBP|EUR|INR|AUD|CAD|NZD|SGD|CHF|JPY|HUF)$/i);
  if (suffixMatch) {
    declaredCurrencies.push(suffixMatch[1].toUpperCase());
    s = s.slice(0, suffixMatch.index).trim();
  }
  const leadSymMatch = s.match(/^([+-]?)([$£€₹¥])/);
  if (leadSymMatch) {
    const sym = leadSymMatch[2];
    declaredCurrencies.push(SYMBOL_TO_CURRENCY[sym] ?? sym);
    s = (leadSymMatch[1] + s.slice(leadSymMatch[0].length)).trim();
  }
  const trailSymMatch = s.match(/([$£€₹¥])$/);
  if (trailSymMatch) {
    const sym = trailSymMatch[1];
    declaredCurrencies.push(SYMBOL_TO_CURRENCY[sym] ?? sym);
    s = s.slice(0, trailSymMatch.index).trim();
  }
  if (!/\d/.test(s)) throw new Error("Missing monetary digits");

  // Also handle currency-prefixed parentheses like "USD (1,234.56)" or "$(1,234.56)"
  if (s.startsWith("(") && s.endsWith(")")) {
    negative = !negative;
    s = s.slice(1, -1).trim();
  }

  // Leading or trailing minus/plus signs
  if (s.startsWith("-")) {
    negative = !negative;
    s = s.slice(1).trim();
  } else if (s.startsWith("+")) {
    s = s.slice(1).trim();
  }

  if (s.endsWith("-")) {
    negative = !negative;
    s = s.slice(0, -1).trim();
  } else if (s.endsWith("+")) {
    s = s.slice(0, -1).trim();
  }

  // Remove spaces, straight apostrophes, and curly apostrophes (U+2019) used as thousands separators
  s = s.replace(/[\s'’]/g, "");
  if (!s) return { cents: 0, declaredCurrencies };

  // Disambiguate European vs US/UK decimal separator:
  // Case 1: Both '.' and ',' appear -> whichever appears LAST is the decimal separator.
  const lastDot = s.lastIndexOf(".");
  const lastComma = s.lastIndexOf(",");

  // Reject malformed grouping instead of silently deleting extra separators.
  if (lastComma >= 0 && lastDot >= 0) {
    const valid = lastComma > lastDot
      ? /^\d{1,3}(?:\.\d{3})+,\d+$/.test(s)
      : /^\d{1,3}(?:,\d{2})*(?:,\d{3})+\.\d+$/.test(s);
    if (!valid) throw new Error("Invalid monetary grouping");
  }
  let normalized: string;
  if (lastDot !== -1 && lastComma !== -1) {
    if (lastComma > lastDot) {
      // European: 1.234,56 -> 1234.56
      normalized = s.replace(/\./g, "").replace(",", ".");
    } else {
      // US/UK/Indian: 1,234.56 or 1,23,456.78 -> 1234.56 / 123456.78
      normalized = s.replace(/,/g, "");
    }
  } else if (lastComma !== -1) {
    // Only commas exist. If single comma followed by 1 or 2 digits (e.g. "12,50" or "0,99"), treat as decimal;
    // if followed by 3 digits (e.g. "1,250" or "12,500") or multiple commas ("1,234,567"), treat as thousands.
    const commaCount = (s.match(/,/g) ?? []).length;
    const afterComma = s.slice(lastComma + 1);
    if (commaCount === 1 && (afterComma.length === 1 || afterComma.length === 2)) {
      normalized = s.replace(",", ".");
    } else {
      if (!/^\d{1,3}(?:,\d{2})*(?:,\d{3})+$/.test(s)) throw new Error("Invalid monetary grouping");
      normalized = s.replace(/,/g, "");
    }
  } else if (/^\d{1,3}(?:\.\d{3}){2,}$/.test(s)) {
    // Multiple dot thousands groups without decimal comma (e.g. "1.234.567")
    normalized = s.replace(/\./g, "");
  } else {
    normalized = s;
  }

  const absCents = parseDecimalStringToCents(normalized);
  return { cents: negative && absCents !== 0 ? -absCents : absCents, declaredCurrencies };
}

function parseDecimalStringToCents(decimalStr: string): number {
  let s = decimalStr.trim();
  let negative = false;
  if (s.startsWith("-")) {
    negative = true;
    s = s.slice(1);
  } else if (s.startsWith("+")) {
    s = s.slice(1);
  }

  if (!/^\d*(?:\.\d*)?$/.test(s) || s === "" || s === ".") {
    throw new Error(`Cannot parse monetary amount "${decimalStr}"`);
  }

  const [wholePartRaw = "0", fracPartRaw = ""] = s.split(".");
  const wholePart = wholePartRaw === "" ? "0" : wholePartRaw;
  const wholeDollars = Number.parseInt(wholePart, 10);
  if (!Number.isSafeInteger(wholeDollars)) {
    throw new Error(`Monetary amount exceeds safe integer range: "${decimalStr}"`);
  }

  const paddedFrac = (fracPartRaw + "000").slice(0, 3);
  const centsTwoDigits = Number.parseInt(paddedFrac.slice(0, 2), 10);
  const thirdDigit = Number.parseInt(paddedFrac.slice(2, 3), 10);
  const roundedCents = centsTwoDigits + (thirdDigit >= 5 ? 1 : 0);

  const totalAbsCents = wholeDollars * 100 + roundedCents;
  if (!Number.isSafeInteger(totalAbsCents)) {
    throw new Error(`Monetary cents exceeds safe integer range: "${decimalStr}"`);
  }

  return negative && totalAbsCents !== 0 ? -totalAbsCents : totalAbsCents;
}

const CURRENCY_SYMBOLS: Record<string, string> = {
  USD: "$",
  GBP: "£",
  EUR: "€",
  INR: "₹",
  AUD: "A$",
  CAD: "C$",
  NZD: "NZ$",
  SGD: "S$",
};

export function formatCents(cents: number, currency = "USD"): string {
  if (!Number.isInteger(cents)) {
    throw new Error(`formatCents requires integer cents, received ${String(cents)}`);
  }
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  const dollars = Math.trunc(abs / 100);
  const remCents = String(abs % 100).padStart(2, "0");
  const withCommas = String(dollars).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const code = currency.trim().toUpperCase();
  const sym = CURRENCY_SYMBOLS[code] ?? `${code} `;
  return `${sign}${sym}${withCommas}.${remCents}`;
}

export function formatPlainDecimal(cents: number): string {
  if (!Number.isInteger(cents)) {
    throw new Error(`formatPlainDecimal requires integer cents, received ${String(cents)}`);
  }
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  const dollars = Math.trunc(abs / 100);
  const remCents = String(abs % 100).padStart(2, "0");
  return `${sign}${dollars}.${remCents}`;
}

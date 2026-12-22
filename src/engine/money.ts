/**
 * 100% Deterministic Integer-Cent Money Arithmetic.
 * Never uses floating-point multiplication (such as parseFloat(x) * 100) to avoid IEEE-754 drift.
 */

export interface ParsedTallyMoney {
  cents: number;
  drCr: "DR" | "CR" | null;
}

export function parseMoneyWithDrCr(input: string | number | null | undefined): ParsedTallyMoney {
  if (input === null || input === undefined) {
    return { cents: 0, drCr: null };
  }
  if (typeof input === "number") {
    if (!Number.isFinite(input)) {
      throw new Error(`Invalid monetary number: ${String(input)}`);
    }
    return { cents: parseDecimalStringToCents(input.toFixed(6)), drCr: null };
  }

  let s = input.trim();
  if (s === "" || s === "-" || s === "—" || s === "–") {
    return { cents: 0, drCr: null };
  }

  let drCr: "DR" | "CR" | null = null;
  const drCrMatch = s.match(/\b(CR|DR)\.?\s*$/i);
  if (drCrMatch) {
    drCr = drCrMatch[1].toUpperCase() === "CR" ? "CR" : "DR";
    s = s.slice(0, drCrMatch.index).trim();
  }

  return { cents: parseCleanMoneyStringToCents(s), drCr };
}

export function parseMoneyToCents(input: string | number | null | undefined): number {
  return parseMoneyWithDrCr(input).cents;
}

function parseCleanMoneyStringToCents(raw: string): number {
  let s = raw.trim();
  if (!s) return 0;

  let negative = false;

  // Accounting parentheses: ($1,234.56) or (1234.56)
  if (s.startsWith("(") && s.endsWith(")")) {
    negative = true;
    s = s.slice(1, -1).trim();
  }

  // Strip currency codes & symbols ($, £, €, ₹, ¥, USD, GBP, EUR, INR, AUD, CAD, NZD, SGD)
  s = s.replace(/^(?:USD|GBP|EUR|INR|AUD|CAD|NZD|SGD|CHF|JPY|HUF|(?:[ACS]|NZ)(?=\$))(?=\s|[$£€₹¥]|[0-9(+\-])/i, "")
    .replace(/(?:USD|GBP|EUR|INR|AUD|CAD|NZD|SGD|CHF|JPY|HUF)$/i, "").trim()
    .replace(/^([+-]?)[$£€₹¥]/, "$1").replace(/[$£€₹¥]$/, "").trim();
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

  // Remove spaces and apostrophes used as thousands separators
  s = s.replace(/[\s']/g, "");
  if (!s) return 0;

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
  return negative && absCents !== 0 ? -absCents : absCents;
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

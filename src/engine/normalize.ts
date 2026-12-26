/**
 * Deterministic Invoice/Document Reference & Date Normalization + Fuzzy Transposition Distance.
 */

const DOC_PREFIX_PATTERN =
  /^(?:TAX\s*INV(?:OICE)?|SUPPLIER\s*INV(?:OICE)?|INV(?:OICE)?|BILL\s*PMT|BILL|CREDIT\s*NOTE|DEBIT\s*NOTE|CN|CRN|CR|DN|PMT|PAY(?:MENT)?|REM(?:ITTANCE)?|WIRE|ACH|CHQ|CHK|CHECK|REF(?:ERENCE)?|DOC(?:UMENT)?|VCH|VOUCHER|SI|PI|PO|NO|NUM(?:BER)?)(?:[\s#:./_-]+|(?=\d))+/i;

/**
 * Normalizes an invoice or payment reference so equivalent representations match identically:
 * - "INV-00842" -> "842"
 * - "Bill # 00842" -> "842"
 * - "842" -> "842"
 * - "DHL-00912-A" -> "DHL912A"
 */
export function normalizeInvoiceRef(raw: string | null | undefined): string {
  if (!raw) return "";
  let s = raw.trim().toUpperCase();
  s = s.replace(/^[#\s]+/, "");

  let prev = "";
  while (s !== prev) {
    prev = s;
    s = s.replace(DOC_PREFIX_PATTERN, "").trim();
    s = s.replace(/^[#:/_-]+/, "").trim();
  }

  const tokens = s.match(/[A-Z]+|\d+/g);
  if (!tokens || tokens.length === 0) {
    return "";
  }

  return tokens
    .map((tok) => (/^\d+$/.test(tok) ? tok.replace(/^0+(?=\d)/, "") : tok))
    .join("");
}

/**
 * Optimal String Alignment / True Damerau-Levenshtein distance.
 */
export function damerauLevenshtein(a: string, b: string): number {
  if (a === b) return 0;
  const lenA = a.length;
  const lenB = b.length;
  if (lenA === 0) return lenB;
  if (lenB === 0) return lenA;

  const dp: number[][] = Array.from({ length: lenA + 1 }, () =>
    new Array<number>(lenB + 1).fill(0)
  );

  for (let i = 0; i <= lenA; i++) dp[i][0] = i;
  for (let j = 0; j <= lenB; j++) dp[0][j] = j;

  for (let i = 1; i <= lenA; i++) {
    for (let j = 1; j <= lenB; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let best = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + cost
      );
      if (
        i > 1 &&
        j > 1 &&
        a[i - 1] === b[j - 2] &&
        a[i - 2] === b[j - 1]
      ) {
        best = Math.min(best, dp[i - 2][j - 2] + 1);
      }
      dp[i][j] = best;
    }
  }

  return dp[lenA][lenB];
}

export function isSyntheticRef(ref: string | null | undefined): boolean {
  if (!ref) return true;
  return /^(?:ROW|STMT|LED|LINE|AI)-\d+$/i.test(ref.trim());
}

/**
 * Determines whether two normalized references are a typo / transposition / vendor-prefix variant.
 */
export function isFuzzyRefMatch(normA: string, normB: string): boolean {
  if (!normA || !normB) return false;
  if (normA === normB) return true;

  const digitsA = (normA.match(/\d+/g) ?? []).join("");
  const digitsB = (normB.match(/\d+/g) ?? []).join("");
  if (digitsA.length >= 3 && digitsA === digitsB) {
    return true;
  }
  if (
    normA.length >= 3 &&
    normB.length >= 3 &&
    (normA.endsWith(normB) || normB.endsWith(normA))
  ) {
    return true;
  }

  const maxLen = Math.max(normA.length, normB.length);
  const minLen = Math.min(normA.length, normB.length);
  if (minLen < 2) return false;

  const dist = damerauLevenshtein(normA, normB);
  if (maxLen <= 3) {
    return dist === 1;
  }
  return dist <= 2;
}

const MONTH_MAP: Record<string, string> = {
  JAN: "01",
  JANUARY: "01",
  FEB: "02",
  FEBRUARY: "02",
  MAR: "03",
  MARCH: "03",
  APR: "04",
  APRIL: "04",
  MAY: "05",
  JUN: "06",
  JUNE: "06",
  JUL: "07",
  JULY: "07",
  AUG: "08",
  AUGUST: "08",
  SEP: "09",
  SEPT: "09",
  SEPTEMBER: "09",
  OCT: "10",
  OCTOBER: "10",
  NOV: "11",
  NOVEMBER: "11",
  DEC: "12",
  DECEMBER: "12",
};

function expandTwoDigitYear(y: string): string {
  if (y.length === 4) return y;
  const n = Number.parseInt(y, 10);
  return n >= 70 ? `19${y.padStart(2, "0")}` : `20${y.padStart(2, "0")}`;
}

/**
 * Validates that YYYY-MM-DD is a real calendar date (rejects e.g. 2026-02-31).
 */
export function isValidCalendarDate(iso: string): boolean {
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return false;
  const y = Number.parseInt(m[1], 10);
  const mo = Number.parseInt(m[2], 10);
  const d = Number.parseInt(m[3], 10);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === mo - 1 &&
    dt.getUTCDate() === d
  );
}

/**
 * True for a real, non-sentinel ISO date usable in proximity/cutoff calculations.
 */
export function isUsableDate(iso: string | null | undefined): boolean {
  if (!iso || iso === "1970-01-01") return false;
  return isValidCalendarDate(iso);
}

/**
 * Column-level DD/MM/YYYY vs MM/DD/YYYY inference across all numeric slash/dash dates in a file.
 */
export function inferDayFirstFromColumn(
  rawDates: string[],
  defaultDayFirst = false
): { dayFirst: boolean; inferred: boolean; warning?: string } {
  let dmyEvidence = 0;
  let mdyEvidence = 0;

  for (const raw of rawDates) {
    const s = (raw || "").trim().replace(/T.*$/, "").trim();
    const numSlash = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/);
    if (!numSlash) continue;
    const a = Number.parseInt(numSlash[1], 10);
    const b = Number.parseInt(numSlash[2], 10);
    if (a > 12 && b >= 1 && b <= 12) dmyEvidence++;
    else if (b > 12 && a >= 1 && a <= 12) mdyEvidence++;
  }

  if (dmyEvidence > 0 && mdyEvidence === 0) {
    return { dayFirst: true, inferred: true };
  }
  if (mdyEvidence > 0 && dmyEvidence === 0) {
    return { dayFirst: false, inferred: true };
  }
  if (dmyEvidence > 0 && mdyEvidence > 0) {
    return {
      dayFirst: dmyEvidence >= mdyEvidence ? true : false,
      inferred: false,
      warning: `Mixed DD/MM and MM/DD dates detected (${dmyEvidence} DMY vs ${mdyEvidence} MDY); verify date order before sign-off.`,
    };
  }
  return { dayFirst: defaultDayFirst, inferred: false };
}

/**
 * Normalizes messy accounting date formats into canonical ISO YYYY-MM-DD with strict calendar validation.
 * Invalid calendar dates (such as 31/02/2026) return "1970-01-01" instead of impossible ISO strings.
 */
export function normalizeDate(raw: string | null | undefined, preferDayFirst = false): string {
  if (!raw) return "1970-01-01";
  const s = raw.trim().replace(/T.*$/, "").trim();
  if (!s) return "1970-01-01";

  const validated = (yyyy: string, mm: string, dd: string): string => {
    const iso = `${yyyy}-${mm.padStart(2, "0")}-${dd.padStart(2, "0")}`;
    return isValidCalendarDate(iso) ? iso : "1970-01-01";
  };

  // 1. ISO YYYY-MM-DD or YYYY/MM/DD
  const isoMatch = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
  if (isoMatch) {
    return validated(isoMatch[1], isoMatch[2], isoMatch[3]);
  }

  // 2. DD-MMM-YYYY or DD MMM YY (Tally, Xero UK/AU, PDF statements)
  const dmyAlpha = s.match(/^(\d{1,2})[\s./,-]+([A-Za-z]{3,9})[\s./,-]+(\d{2,4})$/);
  if (dmyAlpha) {
    const mm = MONTH_MAP[dmyAlpha[2].toUpperCase()];
    const yyyy = expandTwoDigitYear(dmyAlpha[3]);
    if (mm) return validated(yyyy, mm, dmyAlpha[1]);
  }

  // 3. MMM DD, YYYY (QuickBooks US, e.g., "Nov 12, 2026")
  const mdyAlpha = s.match(/^([A-Za-z]{3,9})[\s./-]+(\d{1,2})(?:,)?[\s./-]+(\d{2,4})$/);
  if (mdyAlpha) {
    const mm = MONTH_MAP[mdyAlpha[1].toUpperCase()];
    const yyyy = expandTwoDigitYear(mdyAlpha[3]);
    if (mm) return validated(yyyy, mm, mdyAlpha[2]);
  }

  // 4. Numeric A/B/YYYY or A-B-YY
  const numSlash = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/);
  if (numSlash) {
    const a = Number.parseInt(numSlash[1], 10);
    const b = Number.parseInt(numSlash[2], 10);
    const yyyy = expandTwoDigitYear(numSlash[3]);
    let month: number;
    let day: number;
    if (a > 12 && b <= 12) {
      day = a;
      month = b;
    } else if (b > 12 && a <= 12) {
      month = a;
      day = b;
    } else if (preferDayFirst) {
      day = a;
      month = b;
    } else {
      month = a;
      day = b;
    }
    return validated(yyyy, String(month), String(day));
  }

  return "1970-01-01";
}

export function daysBetween(dateA: string, dateB: string): number {
  if (!isUsableDate(dateA) || !isUsableDate(dateB)) return 9999;
  const [yA, mA, dA] = dateA.split("-").map((n) => Number.parseInt(n, 10));
  const [yB, mB, dB] = dateB.split("-").map((n) => Number.parseInt(n, 10));
  const utcA = Date.UTC(yA, mA - 1, dA);
  const utcB = Date.UTC(yB, mB - 1, dB);
  return Math.round(Math.abs(utcA - utcB) / 86_400_000);
}

/**
 * Signed days: positive when dateA is AFTER dateB, negative when dateA is BEFORE dateB.
 */
export function signedDaysDiff(dateA: string, dateB: string): number | null {
  if (!isUsableDate(dateA) || !isUsableDate(dateB)) return null;
  const [yA, mA, dA] = dateA.split("-").map((n) => Number.parseInt(n, 10));
  const [yB, mB, dB] = dateB.split("-").map((n) => Number.parseInt(n, 10));
  return Math.round((Date.UTC(yA, mA - 1, dA) - Date.UTC(yB, mB - 1, dB)) / 86_400_000);
}

/**
 * Fast deterministic FNV-1a 64-bit hex hash for stable content-based line IDs.
 */
export function stableShortHash(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c + i;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return (h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(8, "0").slice(0, 4);
}

export function computeCanonicalMatchKey(statementLineIds: string[], ledgerLineIds: string[]): string {
  const s = [...statementLineIds].sort().join("+");
  const l = [...ledgerLineIds].sort().join("+");
  return `${s}::${l}`;
}

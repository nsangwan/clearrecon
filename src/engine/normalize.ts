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
  // Strip leading hash symbols or whitespace
  s = s.replace(/^[#\s]+/, "");

  // Iteratively strip common document-type prefixes ("INV-", "BILL #", "REF: INV-00842")
  let prev = "";
  while (s !== prev) {
    prev = s;
    s = s.replace(DOC_PREFIX_PATTERN, "").trim();
    s = s.replace(/^[#:/_-]+/, "").trim();
  }

  // Collapse alphanumeric tokens while removing leading zeros from each digit run
  // e.g., "00842" -> "842", "DHL-00842-B" -> "DHL842B", "000" -> "0"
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
 * Adjacent transpositions (e.g., "842" <-> "824", "1048" <-> "1084") count as 1 edit.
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
        dp[i - 1][j] + 1, // deletion
        dp[i][j - 1] + 1, // insertion
        dp[i - 1][j - 1] + cost // substitution
      );
      if (
        i > 1 &&
        j > 1 &&
        a[i - 1] === b[j - 2] &&
        a[i - 2] === b[j - 1]
      ) {
        best = Math.min(best, dp[i - 2][j - 2] + 1); // adjacent transposition
      }
      dp[i][j] = best;
    }
  }

  return dp[lenA][lenB];
}

/**
 * Determines whether two normalized references are a typo / transposition / vendor-prefix variant.
 * Used only in Pass 3 when exact integer-cent amount AND ±7 day window already match.
 */
export function isFuzzyRefMatch(normA: string, normB: string): boolean {
  if (!normA || !normB) return false;
  if (normA === normB) return true;

  // Trailing suffix/prefix containment when numeric core >= 3 chars matches (e.g., "DHL842" vs "842")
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
    // For 2-3 char refs (e.g. "842" vs "824" or "843"), require distance === 1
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
 * Normalizes messy accounting date formats into canonical ISO YYYY-MM-DD:
 * - "2026-11-05"
 * - "5-Nov-2026", "05 Nov 26", "Nov 5, 2026"
 * - "11/05/2026" or "25/11/2026" (smart day>12 detection, configurable dayFirst option)
 */
export function normalizeDate(raw: string | null | undefined, preferDayFirst = false): string {
  if (!raw) return "1970-01-01";
  const s = raw.trim().replace(/T.*$/, "").trim();
  if (!s) return "1970-01-01";

  // 1. ISO YYYY-MM-DD or YYYY/MM/DD
  const isoMatch = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
  if (isoMatch) {
    const yyyy = isoMatch[1];
    const mm = isoMatch[2].padStart(2, "0");
    const dd = isoMatch[3].padStart(2, "0");
    return `${yyyy}-${mm}-${dd}`;
  }

  // 2. DD-MMM-YYYY or DD MMM YY (Tally, Xero UK/AU, PDF statements)
  const dmyAlpha = s.match(/^(\d{1,2})[\s./,-]+([A-Za-z]{3,9})[\s./,-]+(\d{2,4})$/);
  if (dmyAlpha) {
    const dd = dmyAlpha[1].padStart(2, "0");
    const mm = MONTH_MAP[dmyAlpha[2].toUpperCase()];
    const yyyy = expandTwoDigitYear(dmyAlpha[3]);
    if (mm) return `${yyyy}-${mm}-${dd}`;
  }

  // 3. MMM DD, YYYY (QuickBooks US, e.g., "Nov 12, 2026")
  const mdyAlpha = s.match(/^([A-Za-z]{3,9})[\s./-]+(\d{1,2})(?:,)?[\s./-]+(\d{2,4})$/);
  if (mdyAlpha) {
    const mm = MONTH_MAP[mdyAlpha[1].toUpperCase()];
    const dd = mdyAlpha[2].padStart(2, "0");
    const yyyy = expandTwoDigitYear(mdyAlpha[3]);
    if (mm) return `${yyyy}-${mm}-${dd}`;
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
    return `${yyyy}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  }

  return "1970-01-01";
}

export function daysBetween(dateA: string, dateB: string): number {
  const [yA, mA, dA] = dateA.split("-").map((n) => Number.parseInt(n, 10));
  const [yB, mB, dB] = dateB.split("-").map((n) => Number.parseInt(n, 10));
  if (!yA || !mA || !dA || !yB || !mB || !dB) return 9999;
  const utcA = Date.UTC(yA, mA - 1, dA);
  const utcB = Date.UTC(yB, mB - 1, dB);
  return Math.round(Math.abs(utcA - utcB) / 86_400_000);
}

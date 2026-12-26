import { normalizeVendorKey } from "../ai/copilot";
import { formatCents, formatPlainDecimal } from "./money";
import {
  computeCanonicalMatchKey,
  damerauLevenshtein,
  daysBetween,
  isFuzzyRefMatch,
  isSyntheticRef,
  isUsableDate,
  normalizeInvoiceRef,
  signedDaysDiff,
  stableShortHash,
} from "./normalize";
import type {
  ApLedgerLine,
  BalanceProof,
  CsvExportMode,
  CsvExportTarget,
  CutoffProvenance,
  DiscrepancyKind,
  LedgerSourceFormat,
  MatchGroup,
  ReconciliationOverride,
  ReconciliationResult,
  SourceVerification,
  SupplierStatementLine,
  UnmatchedItem,
  VendorRule,
} from "./types";

export interface ReconcileInput {
  vendorName: string;
  currency?: string;
  statementCutoffDate?: string;
  cutoffProvenance?: CutoffProvenance;
  statementOpeningCents?: number;
  ledgerOpeningCents?: number;
  detectedLedgerFormat?: LedgerSourceFormat;
  sourceVerification?: SourceVerification;
  statementLines: SupplierStatementLine[];
  ledgerLines: ApLedgerLine[];
  vendorRule?: VendorRule;
  overrides?: ReconciliationOverride[];
  warnings?: string[];
}

export type SubsetResult<T> =
  | { status: "UNIQUE"; items: T[] }
  | { status: "AMBIGUOUS" }
  | { status: "INCOMPLETE" }
  | { status: "NONE" };

const MAX_SUBSET_OPS = 25_000;
const MAX_SUBSET_CANDIDATES = 22;

function assignUniqueStableIds<T extends { id?: string; date: string; reference: string; type: string; payableDeltaCents: number }>(
  prefix: "s" | "l",
  lines: T[]
): string[] {
  const seenExplicit = new Set<string>();
  const occMap = new Map<string, number>();
  return lines.map((line) => {
    const rawId = (line.id || "").trim();
    const isGenericPositional = !rawId || /^(?:stmt|led)-\d+$/i.test(rawId);
    if (!isGenericPositional && !seenExplicit.has(rawId)) {
      seenExplicit.add(rawId);
      return rawId;
    }
    const contentKey = `${line.date}|${normalizeInvoiceRef(line.reference)}|${line.type}|${line.payableDeltaCents}`;
    const occ = (occMap.get(contentKey) ?? 0) + 1;
    occMap.set(contentKey, occ);
    const id = `${prefix}_${stableShortHash(contentKey)}_${occ}`;
    seenExplicit.add(id);
    return id;
  });
}

function ensureNormalizedStmt(line: SupplierStatementLine, id: string): SupplierStatementLine {
  const amountCents = Math.abs(Math.trunc(line.amountCents));
  const payableDeltaCents =
    line.isReversal && line.type === "PAYMENT"
      ? amountCents
      : typeof line.payableDeltaCents === "number" && Number.isInteger(line.payableDeltaCents) && Math.abs(line.payableDeltaCents) === amountCents
        ? line.payableDeltaCents
        : line.type === "INVOICE"
          ? amountCents
          : -amountCents;
  return {
    ...line,
    id,
    amountCents,
    payableDeltaCents,
    normalizedRef: line.normalizedRef || normalizeInvoiceRef(line.reference),
    currency: (line.currency || "USD").toUpperCase(),
  };
}

function ensureNormalizedLedger(line: ApLedgerLine, id: string): ApLedgerLine {
  const amountCents = Math.abs(Math.trunc(line.amountCents));
  const payableDeltaCents =
    line.isReversal && line.type === "PAYMENT"
      ? amountCents
      : typeof line.payableDeltaCents === "number" && Number.isInteger(line.payableDeltaCents) && Math.abs(line.payableDeltaCents) === amountCents
        ? line.payableDeltaCents
        : line.type === "INVOICE"
          ? amountCents
          : -amountCents;
  return {
    ...line,
    id,
    amountCents,
    payableDeltaCents,
    normalizedRef: line.normalizedRef || normalizeInvoiceRef(line.reference),
    currency: (line.currency || "USD").toUpperCase(),
  };
}

export function canonicalizeStatementLines(lines: SupplierStatementLine[]): SupplierStatementLine[] {
  const ids = assignUniqueStableIds("s", lines);
  return lines.map((l, idx) => ensureNormalizedStmt(l, ids[idx]));
}

export function canonicalizeLedgerLines(lines: ApLedgerLine[]): ApLedgerLine[] {
  const ids = assignUniqueStableIds("l", lines);
  return lines.map((l, idx) => ensureNormalizedLedger(l, ids[idx]));
}

function vendorsCompatible(targetVendorName: string, lineVendorName?: string): boolean {
  if (!lineVendorName || !lineVendorName.trim()) return true;
  if (!targetVendorName || !targetVendorName.trim()) return false;
  const targetTrim = targetVendorName.trim().toLowerCase();
  if (targetTrim === "supplier") return true;
  const targetKey = normalizeVendorKey(targetVendorName);
  const lineKey = normalizeVendorKey(lineVendorName);
  if (targetKey === "default-vendor" || lineKey === "default-vendor") return false;
  // Strictly exact normalized vendor key equality (allowing parenthetical DBA/acronym tags like "Acme Corp (ACME)" == "Acme Corp") — NO substring matching (Alpha !== Alpha Logistics)!
  if (targetKey === lineKey) return true;
  const stripParens = (s: string) => s.replace(/\s*\([^)]*\)\s*/g, " ").trim();
  const tBase = normalizeVendorKey(stripParens(targetVendorName));
  const lBase = normalizeVendorKey(stripParens(lineVendorName));
  return tBase !== "default-vendor" && lBase !== "default-vendor" && tBase === lBase;
}

function classifyDiscrepancy(
  stmt: SupplierStatementLine,
  led: ApLedgerLine
): DiscrepancyKind {
  const diffAbs = Math.abs(stmt.amountCents - led.amountCents);
  if (diffAbs === 0) return "NONE";

  const maxAmt = Math.max(stmt.amountCents, led.amountCents);
  const combinedDesc = `${stmt.description ?? ""} ${led.description ?? ""}`.toLowerCase();

  if (
    stmt.currency !== led.currency ||
    Boolean(stmt.fxRate) ||
    /\b(?:fx|exchange\s*rate|conversion|revaluation|eur|gbp|cad|aud|inr)\b/i.test(combinedDesc)
  ) {
    return "FX_RATE_VARIANCE";
  }

  if (
    diffAbs <= 100 ||
    (/\b(?:tax|gst|vat|hst|igst|cgst|sgst|rounding)\b/i.test(combinedDesc) && diffAbs <= 500)
  ) {
    return "TAX_ROUNDING_DIFF";
  }

  if (
    (diffAbs >= 101 && diffAbs <= 5000 && diffAbs <= Math.round(maxAmt * 0.15)) ||
    /\b(?:wire|bank\s*fee|swift|intermediary|transfer\s*fee|remittance\s*fee|bank\s*charge)\b/i.test(
      combinedDesc
    )
  ) {
    return "SHORT_PAID_BANK_FEE";
  }

  return "PARTIAL_PAYMENT";
}

function describeDiscrepancy(
  kind: DiscrepancyKind,
  varianceCents: number,
  currency: string
): string {
  const formatted = formatCents(Math.abs(varianceCents), currency);
  switch (kind) {
    case "SHORT_PAID_BANK_FEE":
      return `Exact reference match with ${formatted} bank/wire fee deduction variance.`;
    case "FX_RATE_VARIANCE":
      return `Exact reference match with ${formatted} foreign-exchange conversion rate variance.`;
    case "TAX_ROUNDING_DIFF":
      return `Exact reference match with ${formatted} tax calculation rounding difference.`;
    case "PARTIAL_PAYMENT":
      return `Exact reference match with ${formatted} partial settlement balance remaining.`;
    default:
      return "Exact reference and penny amount match.";
  }
}

/**
 * Bounded exact subset-sum finder (k in [2..4]) that requires UNIQUENESS across the full eligible pool.
 * If the candidate pool is truncated or the global operation budget is hit, returns INCOMPLETE
 * instead of auto-matching an unproven subset.
 */
function findUniqueSignedSubset<T extends { id: string; payableDeltaCents: number; date: string }>(
  targetDeltaCents: number,
  targetDate: string,
  candidates: T[],
  opsCounter: { ops: number },
  options: { maxDateGapDays?: number; sameSignOnly?: boolean } = {}
): SubsetResult<T> {
  const maxDateGapDays = options.maxDateGapDays ?? 60;
  const sameSignOnly = options.sameSignOnly ?? true;
  const targetSign = Math.sign(targetDeltaCents);
  const targetAbs = Math.abs(targetDeltaCents);

  const filtered = candidates.filter((c) => {
    if (c.payableDeltaCents === 0) return false;
    if (sameSignOnly) {
      if (Math.sign(c.payableDeltaCents) !== targetSign) return false;
      if (Math.abs(c.payableDeltaCents) >= targetAbs) return false;
    }
    if (isUsableDate(targetDate) && isUsableDate(c.date)) {
      if (daysBetween(c.date, targetDate) > maxDateGapDays) return false;
    }
    return true;
  });

  if (filtered.length < 2) return { status: "NONE" };
  if (filtered.length > MAX_SUBSET_CANDIDATES) {
    return { status: "INCOMPLETE" };
  }

  const eligible = filtered.sort((a, b) => daysBetween(a.date, targetDate) - daysBetween(b.date, targetDate));
  const n = eligible.length;

  let found: T[] | null = null;

  const checkMatch = (items: T[]): "STOP_AMBIGUOUS" | "CONTINUE" => {
    if (found) return "STOP_AMBIGUOUS";
    found = items;
    return "CONTINUE";
  };

  // Search ALL k in [2..4] to prove uniqueness!
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      if (++opsCounter.ops > MAX_SUBSET_OPS) return { status: "INCOMPLETE" };
      const sum2 = eligible[i].payableDeltaCents + eligible[j].payableDeltaCents;
      if (sum2 === targetDeltaCents) {
        if (checkMatch([eligible[i], eligible[j]]) === "STOP_AMBIGUOUS") return { status: "AMBIGUOUS" };
      }
    }
  }

  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const sum2 = eligible[i].payableDeltaCents + eligible[j].payableDeltaCents;
      if (sameSignOnly && Math.abs(sum2) >= targetAbs) continue;
      for (let k = j + 1; k < n; k++) {
        if (++opsCounter.ops > MAX_SUBSET_OPS) return { status: "INCOMPLETE" };
        const sum3 = sum2 + eligible[k].payableDeltaCents;
        if (sum3 === targetDeltaCents) {
          if (checkMatch([eligible[i], eligible[j], eligible[k]]) === "STOP_AMBIGUOUS") return { status: "AMBIGUOUS" };
        }
      }
    }
  }

  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const sum2 = eligible[i].payableDeltaCents + eligible[j].payableDeltaCents;
      if (sameSignOnly && Math.abs(sum2) >= targetAbs) continue;
      for (let k = j + 1; k < n; k++) {
        const sum3 = sum2 + eligible[k].payableDeltaCents;
        if (sameSignOnly && Math.abs(sum3) >= targetAbs) continue;
        for (let m = k + 1; m < n; m++) {
          if (++opsCounter.ops > MAX_SUBSET_OPS) return { status: "INCOMPLETE" };
          if (sum3 + eligible[m].payableDeltaCents === targetDeltaCents) {
            if (checkMatch([eligible[i], eligible[j], eligible[k], eligible[m]]) === "STOP_AMBIGUOUS") {
              return { status: "AMBIGUOUS" };
            }
          }
        }
      }
    }
  }

  return found ? { status: "UNIQUE", items: found } : { status: "NONE" };
}

export function reconcileStatementVsLedger(input: ReconcileInput): ReconciliationResult {
  const currency = (
    input.currency ||
    input.statementLines[0]?.currency ||
    input.ledgerLines[0]?.currency ||
    "USD"
  ).toUpperCase();

  const warnings: string[] = [...(input.warnings ?? [])];

  const stmtIds = assignUniqueStableIds("s", input.statementLines);
  const ledIds = assignUniqueStableIds("l", input.ledgerLines);
  const stmtLines = input.statementLines.map((l, idx) => ensureNormalizedStmt(l, stmtIds[idx]));
  const allLedLines = input.ledgerLines.map((l, idx) => ensureNormalizedLedger(l, ledIds[idx]));

  // Single-vendor isolation: partition out any ledger lines explicitly belonging to another supplier.
  // Also prevent generic "Supplier" from silently combining multiple distinct identified vendors (B2)!
  const distinctLedVendors = new Map<string, string>();
  for (const led of allLedLines) {
    if (led.vendorName && led.vendorName.trim()) {
      const k = normalizeVendorKey(led.vendorName);
      if (k !== "default-vendor" && !distinctLedVendors.has(k)) {
        distinctLedVendors.set(k, led.vendorName.trim());
      }
    }
  }
  const isGenericVendor = !input.vendorName || !input.vendorName.trim() || input.vendorName.trim().toLowerCase() === "supplier";
  const hasMultiVendorAmbiguity = isGenericVendor && distinctLedVendors.size > 1;

  const excludedVendorLines: ApLedgerLine[] = [];
  const vendorEligibleLedLines: ApLedgerLine[] = [];
  for (const led of allLedLines) {
    if (hasMultiVendorAmbiguity || !vendorsCompatible(input.vendorName, led.vendorName)) {
      excludedVendorLines.push(led);
    } else {
      vendorEligibleLedLines.push(led);
    }
  }
  if (hasMultiVendorAmbiguity) {
    warnings.push(
      `Multiple distinct suppliers detected in ledger (${[...distinctLedVendors.values()].join(", ")}) with no target supplier selected. Specify vendorName to reconcile one supplier at a time.`
    );
  } else if (excludedVendorLines.length > 0) {
    const otherVendors = [...new Set(excludedVendorLines.map((l) => l.vendorName).filter(Boolean))];
    warnings.push(
      `Excluded ${excludedVendorLines.length} ledger line(s) belonging to different supplier(s) (${otherVendors.join(", ")}) from ${input.vendorName} reconciliation.`
    );
  }

  // Cutoff precedence: USER_CONFIRMED > EXTRACTED > PROVISIONAL
  const usableStmtDates = stmtLines.map((s) => s.date).filter(isUsableDate).sort();
  const usableAllDates = [
    ...usableStmtDates,
    ...vendorEligibleLedLines.map((l) => l.date).filter(isUsableDate),
  ].sort();

  let statementCutoffDate: string;
  let cutoffProvenance: CutoffProvenance;
  if (input.statementCutoffDate && isUsableDate(input.statementCutoffDate)) {
    statementCutoffDate = input.statementCutoffDate;
    cutoffProvenance = input.cutoffProvenance ?? "USER_CONFIRMED";
  } else if (usableStmtDates.length > 0) {
    statementCutoffDate = usableStmtDates[usableStmtDates.length - 1];
    cutoffProvenance = "PROVISIONAL";
  } else if (usableAllDates.length > 0) {
    statementCutoffDate = usableAllDates[usableAllDates.length - 1];
    cutoffProvenance = "PROVISIONAL";
  } else {
    statementCutoffDate = new Date().toISOString().slice(0, 10);
    cutoffProvenance = "PROVISIONAL";
  }

  // Only USER_CONFIRMED or EXTRACTED cutoffs partition post-cutoff ledger lines out of in-period closing & matching
  const postCutoffItems: ApLedgerLine[] = [];
  const ledLines: ApLedgerLine[] = [];
  for (const led of vendorEligibleLedLines) {
    if (
      cutoffProvenance !== "PROVISIONAL" &&
      isUsableDate(led.date) &&
      (signedDaysDiff(led.date, statementCutoffDate) ?? 0) > 0
    ) {
      postCutoffItems.push(led);
    } else {
      ledLines.push(led);
    }
  }
  if (postCutoffItems.length > 0) {
    warnings.push(
      `Separated ${postCutoffItems.length} post-cutoff ledger transaction(s) dated after ${statementCutoffDate} from in-period closing balance.`
    );
  }

  // Strict single-currency isolation (B3): ALL lines must match the single settlement currency!
  const allCurrencies = new Set([
    ...stmtLines.map((s) => s.currency),
    ...ledLines.map((l) => l.currency),
  ]);
  const hasCurrencyMismatch =
    allCurrencies.size > 1 || (allCurrencies.size === 1 && !allCurrencies.has(currency));

  const eligibleStmtLines = hasCurrencyMismatch
    ? stmtLines.filter((s) => s.currency === currency)
    : stmtLines;
  const eligibleLedLines = hasCurrencyMismatch
    ? ledLines.filter((l) => l.currency === currency)
    : ledLines;

  if (hasCurrencyMismatch) {
    warnings.push(
      `Currency mismatch detected (Settlement: ${currency}; Found: ${[...allCurrencies].join(", ")}). Non-${currency} lines are excluded from balance totals and matching.`
    );
  }

  const activeOverrides = (input.overrides ?? []).filter((o) => !o.reversedAt);
  const matchedStmtIds = new Set<string>();
  const matchedLedIds = new Set<string>();
  const matches: MatchGroup[] = [];
  let matchSeq = 1;

  const stmtById = new Map(eligibleStmtLines.map((s) => [s.id, s]));
  const ledById = new Map(eligibleLedLines.map((l) => [l.id, l]));

  const rule = input.vendorRule;

  // =========================================================================
  // PASS 0: User-Confirmed Manual Matches (strictly single-currency, no overlap)
  // =========================================================================
  for (const ov of activeOverrides) {
    if (ov.kind !== "MANUAL_MATCH") continue;
    const sIds = [...new Set(ov.statementLineIds ?? [])];
    const lIds = [...new Set(ov.ledgerLineIds ?? [])];
    if (sIds.length === 0 && lIds.length === 0) continue;

    const sItems = sIds.map((id) => stmtById.get(id)).filter((x): x is SupplierStatementLine => Boolean(x));
    const lItems = lIds.map((id) => ledById.get(id)).filter((x): x is ApLedgerLine => Boolean(x));
    if (sItems.length !== sIds.length || lItems.length !== lIds.length) {
      warnings.push(`Skipped manual match override ${ov.id}: one or more line IDs no longer exist.`);
      continue;
    }
    if (sItems.some((s) => matchedStmtIds.has(s.id)) || lItems.some((l) => matchedLedIds.has(l.id))) {
      warnings.push(`Skipped overlapping manual match override ${ov.id}.`);
      continue;
    }
    const currencies = new Set([...sItems.map((s) => s.currency), ...lItems.map((l) => l.currency)]);
    if (currencies.size > 1) {
      warnings.push(`Blocked cross-currency manual match override ${ov.id} (${[...currencies].join(" vs ")}).`);
      continue;
    }

    for (const s of sItems) matchedStmtIds.add(s.id);
    for (const l of lItems) matchedLedIds.add(l.id);

    const statementNetCents = sItems.reduce((acc, s) => acc + s.payableDeltaCents, 0);
    const ledgerNetCents = lItems.reduce((acc, l) => acc + l.payableDeltaCents, 0);
    const varianceCents = statementNetCents - ledgerNetCents;
    const matchKey = computeCanonicalMatchKey(sIds, lIds);

    matches.push({
      id: `match-${matchSeq++}`,
      matchKey,
      pass: "PASS_0_MANUAL",
      statementLineIds: sIds,
      ledgerLineIds: lIds,
      statementLines: sItems,
      ledgerLines: lItems,
      statementNetCents,
      ledgerNetCents,
      varianceCents,
      discrepancyKind: varianceCents === 0 ? "NONE" : "PARTIAL_PAYMENT",
      confidence: 1.0,
      explanation: `Manual match confirmed by operator: ${ov.note || "linked lines"} (variance ${formatCents(varianceCents, currency)}).`,
    });
  }

  // Pre-index ledger lines by normalizedRef for O(1) lookup in Passes 1 & 2
  const ledByNormRef = new Map<string, ApLedgerLine[]>();
  for (const led of eligibleLedLines) {
    if (!led.normalizedRef) continue;
    const arr = ledByNormRef.get(led.normalizedRef);
    if (arr) arr.push(led);
    else ledByNormRef.set(led.normalizedRef, [led]);
  }

  // =========================================================================
  // PASS 1: Exact normalized reference + exact penny amount + same polarity + same currency
  // =========================================================================
  for (const stmt of eligibleStmtLines) {
    if (matchedStmtIds.has(stmt.id) || !stmt.normalizedRef || stmt.invalidDate) continue;
    const bucket = ledByNormRef.get(stmt.normalizedRef);
    if (!bucket) continue;

    const candidates = bucket.filter(
      (led) =>
        !matchedLedIds.has(led.id) &&
        !led.invalidDate &&
        led.currency === stmt.currency &&
        led.amountCents === stmt.amountCents &&
        Math.sign(led.payableDeltaCents) === Math.sign(stmt.payableDeltaCents) &&
        Boolean(led.isReversal) === Boolean(stmt.isReversal)
    );
    if (candidates.length === 0) continue;

    candidates.sort((a, b) => daysBetween(stmt.date, a.date) - daysBetween(stmt.date, b.date));
    const chosen = candidates[0];
    matchedStmtIds.add(stmt.id);
    matchedLedIds.add(chosen.id);

    matches.push({
      id: `match-${matchSeq++}`,
      matchKey: computeCanonicalMatchKey([stmt.id], [chosen.id]),
      pass: "PASS_1_EXACT",
      statementLineIds: [stmt.id],
      ledgerLineIds: [chosen.id],
      statementLines: [stmt],
      ledgerLines: [chosen],
      statementNetCents: stmt.payableDeltaCents,
      ledgerNetCents: chosen.payableDeltaCents,
      varianceCents: 0,
      discrepancyKind: "NONE",
      confidence: 1.0,
      explanation: `Exact normalized reference (${stmt.normalizedRef}) and penny-exact amount (${formatCents(stmt.amountCents, currency)}).`,
    });
  }

  // =========================================================================
  // PASS 2: Exact normalized reference with amount discrepancy classification (same currency)
  // =========================================================================
  for (const stmt of eligibleStmtLines) {
    if (matchedStmtIds.has(stmt.id) || !stmt.normalizedRef || stmt.invalidDate) continue;
    const bucket = ledByNormRef.get(stmt.normalizedRef);
    if (!bucket) continue;

    const candidates = bucket.filter(
      (led) =>
        !matchedLedIds.has(led.id) &&
        !led.invalidDate &&
        led.currency === stmt.currency &&
        Math.sign(led.payableDeltaCents) === Math.sign(stmt.payableDeltaCents) &&
        Boolean(led.isReversal) === Boolean(stmt.isReversal)
    );
    if (candidates.length === 0) continue;

    candidates.sort(
      (a, b) =>
        Math.abs(stmt.amountCents - a.amountCents) - Math.abs(stmt.amountCents - b.amountCents)
    );
    const chosen = candidates[0];
    matchedStmtIds.add(stmt.id);
    matchedLedIds.add(chosen.id);

    const varianceCents = stmt.payableDeltaCents - chosen.payableDeltaCents;
    const diffAbs = Math.abs(varianceCents);
    const maxAmt = Math.max(stmt.amountCents, chosen.amountCents);
    const discrepancyKind = classifyDiscrepancy(stmt, chosen);

    let autoResolvedByRule: MatchGroup["autoResolvedByRule"];
    const hasReversal = Boolean(stmt.isReversal || chosen.isReversal);
    if (!hasReversal && rule && rule.maxWriteOffCents > 0 && diffAbs <= rule.maxWriteOffCents) {
      autoResolvedByRule = {
        ruleId: rule.id,
        action: "WRITE_OFF_VARIANCE",
        account: rule.writeOffAccount || "Bank Charges",
        amountCents: varianceCents,
      };
    } else if (
      !hasReversal &&
      rule &&
      rule.fxToleranceBps > 0 &&
      discrepancyKind === "FX_RATE_VARIANCE" &&
      diffAbs * 10_000 <= maxAmt * rule.fxToleranceBps
    ) {
      autoResolvedByRule = {
        ruleId: rule.id,
        action: "FX_TOLERANCE_ACCEPTED",
        account: rule.writeOffAccount || "FX Variance",
        amountCents: varianceCents,
      };
    }

    const baseExplanation = describeDiscrepancy(discrepancyKind, varianceCents, currency);
    const ruleNote = autoResolvedByRule
      ? ` Auto-assigned ${formatCents(Math.abs(varianceCents), currency)} to ${autoResolvedByRule.account} per learned ${rule?.vendorName ?? input.vendorName} rule.`
      : "";

    matches.push({
      id: `match-${matchSeq++}`,
      matchKey: computeCanonicalMatchKey([stmt.id], [chosen.id]),
      pass: "PASS_2_REF_DISCREPANCY",
      statementLineIds: [stmt.id],
      ledgerLineIds: [chosen.id],
      statementLines: [stmt],
      ledgerLines: [chosen],
      statementNetCents: stmt.payableDeltaCents,
      ledgerNetCents: chosen.payableDeltaCents,
      varianceCents,
      discrepancyKind,
      confidence: 0.94,
      explanation: `${baseExplanation}${ruleNote}`,
      autoResolvedByRule,
    });
  }

  // Pre-index remaining ledger lines by (currency|payableDeltaCents) for Pass 3
  const ledByAmtKey = new Map<string, ApLedgerLine[]>();
  for (const led of eligibleLedLines) {
    if (matchedLedIds.has(led.id) || led.invalidDate) continue;
    const key = `${led.currency}|${led.payableDeltaCents}`;
    const arr = ledByAmtKey.get(key);
    if (arr) arr.push(led);
    else ledByAmtKey.set(key, [led]);
  }

  // =========================================================================
  // PASS 3: Exact amount + close date window (±10 days, usable dates only) + fuzzy ref
  // =========================================================================
  for (const stmt of eligibleStmtLines) {
    if (matchedStmtIds.has(stmt.id) || stmt.invalidDate) continue;
    if (!isUsableDate(stmt.date) || isSyntheticRef(stmt.reference)) continue;

    const bucket = ledByAmtKey.get(`${stmt.currency}|${stmt.payableDeltaCents}`);
    if (!bucket) continue;

    const candidates = bucket.filter(
      (led) =>
        !matchedLedIds.has(led.id) &&
        isUsableDate(led.date) &&
        !isSyntheticRef(led.reference) &&
        Boolean(led.isReversal) === Boolean(stmt.isReversal) &&
        daysBetween(stmt.date, led.date) <= 10 &&
        isFuzzyRefMatch(stmt.normalizedRef, led.normalizedRef)
    );
    if (candidates.length === 0) continue;

    candidates.sort((a, b) => {
      const distDiff =
        damerauLevenshtein(stmt.normalizedRef, a.normalizedRef) -
        damerauLevenshtein(stmt.normalizedRef, b.normalizedRef);
      if (distDiff !== 0) return distDiff;
      return daysBetween(stmt.date, a.date) - daysBetween(stmt.date, b.date);
    });

    // Require unambiguous best candidate when multiple tie on both edit distance and date
    if (
      candidates.length >= 2 &&
      damerauLevenshtein(stmt.normalizedRef, candidates[0].normalizedRef) ===
        damerauLevenshtein(stmt.normalizedRef, candidates[1].normalizedRef) &&
      daysBetween(stmt.date, candidates[0].date) === daysBetween(stmt.date, candidates[1].date)
    ) {
      warnings.push(`Ambiguous fuzzy reference match for ${stmt.reference} (${formatCents(stmt.amountCents, currency)}); left for review.`);
      continue;
    }

    const chosen = candidates[0];
    matchedStmtIds.add(stmt.id);
    matchedLedIds.add(chosen.id);

    matches.push({
      id: `match-${matchSeq++}`,
      matchKey: computeCanonicalMatchKey([stmt.id], [chosen.id]),
      pass: "PASS_3_FUZZY_REF_DATE",
      statementLineIds: [stmt.id],
      ledgerLineIds: [chosen.id],
      statementLines: [stmt],
      ledgerLines: [chosen],
      statementNetCents: stmt.payableDeltaCents,
      ledgerNetCents: chosen.payableDeltaCents,
      varianceCents: 0,
      discrepancyKind: "NONE",
      confidence: 0.89,
      explanation: `FUZZY_REF_MATCH: Exact penny amount (${formatCents(stmt.amountCents, currency)}) within ${daysBetween(stmt.date, chosen.date)}d window; transposed/typo ref "${stmt.reference}" ↔ "${chosen.reference}".`,
    });
  }

  // =========================================================================
  // PASS 4: Bounded Unique Subset-Sum / Split-Payment & Net-of-Credit Allocation
  // =========================================================================
  const subsetOps = { ops: 0 };
  let subsetIncompleteWarned = false;

  // 4A: Cross-source 1 Statement item == 2..4 Ledger items (strictly same signed direction & currency)
  for (const stmt of eligibleStmtLines) {
    if (matchedStmtIds.has(stmt.id) || stmt.isReversal || stmt.invalidDate) continue;
    const pool = eligibleLedLines.filter(
      (led) =>
        !matchedLedIds.has(led.id) &&
        !led.isReversal &&
        !led.invalidDate &&
        led.currency === stmt.currency &&
        Math.sign(led.payableDeltaCents) === Math.sign(stmt.payableDeltaCents)
    );
    const res = findUniqueSignedSubset(stmt.payableDeltaCents, stmt.date, pool, subsetOps, { sameSignOnly: true });
    if (res.status === "UNIQUE") {
      matchedStmtIds.add(stmt.id);
      for (const item of res.items) matchedLedIds.add(item.id);
      const ledgerNetCents = res.items.reduce((acc, l) => acc + l.payableDeltaCents, 0);
      const refs = res.items.map((l) => l.reference).join(", ");
      matches.push({
        id: `match-${matchSeq++}`,
        matchKey: computeCanonicalMatchKey([stmt.id], res.items.map((l) => l.id)),
        pass: "PASS_4_SUBSET_SUM_SPLIT",
        statementLineIds: [stmt.id],
        ledgerLineIds: res.items.map((l) => l.id),
        statementLines: [stmt],
        ledgerLines: res.items,
        statementNetCents: stmt.payableDeltaCents,
        ledgerNetCents,
        varianceCents: stmt.payableDeltaCents - ledgerNetCents,
        discrepancyKind: "NONE",
        confidence: 0.92,
        explanation: `Bundled ${stmt.type.toLowerCase()} "${stmt.reference}" (${formatCents(stmt.amountCents, currency)}) uniquely covers ${res.items.length} ledger items (${refs}).`,
      });
    } else if (res.status === "AMBIGUOUS") {
      warnings.push(`Multiple exact ledger subsets sum to ${stmt.reference} (${formatCents(stmt.amountCents, currency)}); left for manual allocation.`);
    } else if (res.status === "INCOMPLETE" && !subsetIncompleteWarned) {
      subsetIncompleteWarned = true;
      warnings.push("Subset-sum search space exceeded deterministic uniqueness budget; remaining batch allocations left for manual review.");
    }
  }

  // 4B: Cross-source 1 Ledger item == 2..4 Statement items (strictly same signed direction & currency)
  for (const led of eligibleLedLines) {
    if (matchedLedIds.has(led.id) || led.isReversal || led.invalidDate) continue;
    const pool = eligibleStmtLines.filter(
      (stmt) =>
        !matchedStmtIds.has(stmt.id) &&
        !stmt.isReversal &&
        !stmt.invalidDate &&
        stmt.currency === led.currency &&
        Math.sign(stmt.payableDeltaCents) === Math.sign(led.payableDeltaCents)
    );
    const res = findUniqueSignedSubset(led.payableDeltaCents, led.date, pool, subsetOps, { sameSignOnly: true });
    if (res.status === "UNIQUE") {
      matchedLedIds.add(led.id);
      for (const item of res.items) matchedStmtIds.add(item.id);
      const statementNetCents = res.items.reduce((acc, s) => acc + s.payableDeltaCents, 0);
      const refs = res.items.map((s) => s.reference).join(", ");
      matches.push({
        id: `match-${matchSeq++}`,
        matchKey: computeCanonicalMatchKey(res.items.map((s) => s.id), [led.id]),
        pass: "PASS_4_SUBSET_SUM_SPLIT",
        statementLineIds: res.items.map((s) => s.id),
        ledgerLineIds: [led.id],
        statementLines: res.items,
        ledgerLines: [led],
        statementNetCents,
        ledgerNetCents: led.payableDeltaCents,
        varianceCents: statementNetCents - led.payableDeltaCents,
        discrepancyKind: "NONE",
        confidence: 0.92,
        explanation: `Ledger ${led.type.toLowerCase()} "${led.reference}" (${formatCents(led.amountCents, currency)}) uniquely settles ${res.items.length} statement items (${refs}).`,
      });
    } else if (res.status === "AMBIGUOUS") {
      warnings.push(`Multiple exact statement subsets sum to ${led.reference} (${formatCents(led.amountCents, currency)}); left for manual allocation.`);
    } else if (res.status === "INCOMPLETE" && !subsetIncompleteWarned) {
      subsetIncompleteWarned = true;
      warnings.push("Subset-sum search space exceeded deterministic uniqueness budget; remaining batch allocations left for manual review.");
    }
  }

  // 4C: Same-side self-settlement on Statement (1 PAYMENT settling 2..4 Invoices + Credit Memos where paymentDelta + docsNet === 0)
  for (const stmtPmt of eligibleStmtLines) {
    if (matchedStmtIds.has(stmtPmt.id) || stmtPmt.type !== "PAYMENT" || stmtPmt.isReversal || stmtPmt.invalidDate) continue;
    const openDocs = eligibleStmtLines.filter(
      (s) =>
        !matchedStmtIds.has(s.id) &&
        !s.invalidDate &&
        s.currency === stmtPmt.currency &&
        (s.type === "INVOICE" || s.type === "CREDIT_NOTE")
    );
    // Target docs sum must be exact opposite of payment delta: paymentDelta + docsNet === 0
    const targetDocsDelta = -stmtPmt.payableDeltaCents;
    const res = findUniqueSignedSubset(targetDocsDelta, stmtPmt.date, openDocs, subsetOps, { sameSignOnly: false });
    if (res.status === "UNIQUE" && res.items.some((d) => d.type === "INVOICE")) {
      matchedStmtIds.add(stmtPmt.id);
      for (const doc of res.items) matchedStmtIds.add(doc.id);
      const groupLines = [...res.items, stmtPmt];
      const statementNetCents = groupLines.reduce((acc, s) => acc + s.payableDeltaCents, 0); // guaranteed 0!
      const refs = res.items.map((s) => s.reference).join(", ");
      matches.push({
        id: `match-${matchSeq++}`,
        matchKey: computeCanonicalMatchKey(groupLines.map((s) => s.id), []),
        pass: "PASS_4_SUBSET_SUM_SPLIT",
        statementLineIds: groupLines.map((s) => s.id),
        ledgerLineIds: [],
        statementLines: groupLines,
        ledgerLines: [],
        statementNetCents,
        ledgerNetCents: 0,
        varianceCents: statementNetCents,
        discrepancyKind: "NONE",
        confidence: 0.9,
        explanation: `Statement payment "${stmtPmt.reference}" (${formatCents(stmtPmt.amountCents, currency)}) uniquely settles ${res.items.length} statement document(s) (${refs}), netting to ${formatCents(0, currency)}.`,
      });
    } else if (res.status === "AMBIGUOUS") {
      warnings.push(`Multiple exact invoice/credit combinations net to statement payment ${stmtPmt.reference} (${formatCents(stmtPmt.amountCents, currency)}); left for review.`);
    }
  }

  // Apply stable matchKey-bound APPROVE_VARIANCE overrides (never on payment reversals!)
  const approvalOverrides = activeOverrides.filter((o) => o.kind === "APPROVE_VARIANCE");
  for (const m of matches) {
    if (m.varianceCents === 0) continue;
    if (m.statementLines.some((s) => s.isReversal) || m.ledgerLines.some((l) => l.isReversal)) continue;
    const ov = approvalOverrides.find(
      (o) =>
        o.matchKey === m.matchKey &&
        (o.expectedVarianceCents === undefined || o.expectedVarianceCents === m.varianceCents) &&
        (!o.currency || o.currency.toUpperCase() === currency)
    );
    if (ov) {
      m.approvedByOverride = {
        overrideId: ov.id,
        account: ov.account || "Bank Charges",
        taxCode: ov.taxCode,
        note: ov.note,
        amountCents: m.varianceCents,
      };
      m.explanation += ` Approved under policy to ${m.approvedByOverride.account} (${ov.note || "confirmed"}).`;
    }
  }

  // =========================================================================
  // PASS 5: Unmatched Exception Classification, Reversals & Overrides
  // =========================================================================
  const unmatched: UnmatchedItem[] = [];
  let unmatchedSeq = 1;

  const excludeOverrides = new Map<string, ReconciliationOverride>();
  const postingApprovalOverrides = new Map<string, ReconciliationOverride>();
  for (const ov of activeOverrides) {
    if (ov.kind === "EXCLUDE_ITEM" && ov.lineId && ov.side) {
      excludeOverrides.set(`${ov.side}:${ov.lineId}`, ov);
    } else if ((ov.kind === "APPROVE_BILL" || ov.kind === "APPROVE_CREDIT") && ov.lineId) {
      postingApprovalOverrides.set(ov.lineId, ov);
    }
  }

  const seenStatementInvoices = new Map<string, SupplierStatementLine>();
  for (const stmt of eligibleStmtLines) {
    let priorDuplicate: SupplierStatementLine | undefined;
    if (stmt.type === "INVOICE") {
      const dupKey = stmt.normalizedRef
        ? `ref:${stmt.normalizedRef}:${stmt.amountCents}`
        : `date:${stmt.date}:${stmt.amountCents}:${(stmt.description ?? "").toLowerCase()}`;
      priorDuplicate = seenStatementInvoices.get(dupKey);
      if (!priorDuplicate) {
        seenStatementInvoices.set(dupKey, stmt);
      }
    }

    if (matchedStmtIds.has(stmt.id)) continue;

    const excl = excludeOverrides.get(`STATEMENT:${stmt.id}`);
    const postAppr = postingApprovalOverrides.get(stmt.id);
    const exclObj = excl
      ? { overrideId: excl.id, reason: excl.reason ?? "OTHER", note: excl.note }
      : undefined;
    const billApprObj =
      postAppr && postAppr.kind === "APPROVE_BILL"
        ? { overrideId: postAppr.id, account: postAppr.account || "Cost of Goods Sold", taxCode: postAppr.taxCode, note: postAppr.note }
        : undefined;
    const creditApprObj =
      postAppr && postAppr.kind === "APPROVE_CREDIT"
        ? { overrideId: postAppr.id, account: postAppr.account || "Cost of Goods Sold", taxCode: postAppr.taxCode, note: postAppr.note }
        : undefined;

    if (stmt.type === "INVOICE") {
      if (priorDuplicate) {
        unmatched.push({
          id: `unm-${unmatchedSeq++}`,
          side: "STATEMENT",
          kind: "DUPLICATE_SUPPLIER_CHARGE",
          line: stmt,
          gapContributionCents: stmt.payableDeltaCents,
          duplicateOfLineId: priorDuplicate.id,
          excludedByOverride: exclObj,
          recommendedAction: `Dispute duplicate charge: supplier billed ${stmt.reference} (${formatCents(stmt.amountCents, currency)}) twice on this statement. Request immediate credit/removal.`,
        });
      } else {
        unmatched.push({
          id: `unm-${unmatchedSeq++}`,
          side: "STATEMENT",
          kind: "MISSING_IN_LEDGER",
          line: stmt,
          gapContributionCents: stmt.payableDeltaCents,
          excludedByOverride: exclObj,
          approvedForPosting: billApprObj,
          recommendedAction: `Request PDF tax invoice copy for ${stmt.reference} (${formatCents(stmt.amountCents, currency)}) from supplier, verify PO/receipt, and post bill to AP ledger.`,
        });
      }
    } else if (stmt.type === "CREDIT_NOTE") {
      unmatched.push({
        id: `unm-${unmatchedSeq++}`,
        side: "STATEMENT",
        kind: "UNAPPLIED_CREDIT_NOTE",
        line: stmt,
        gapContributionCents: stmt.payableDeltaCents,
        excludedByOverride: exclObj,
        approvedForPosting: creditApprObj,
        recommendedAction: `Confirm supplier credit note ${stmt.reference} (${formatCents(stmt.amountCents, currency)}) and post in AP ledger to reduce next remittance.`,
      });
    } else if (stmt.isReversal) {
      unmatched.push({
        id: `unm-${unmatchedSeq++}`,
        side: "STATEMENT",
        kind: "PAYMENT_REVERSAL",
        line: stmt,
        gapContributionCents: stmt.payableDeltaCents,
        excludedByOverride: exclObj,
        recommendedAction: `Review payment reversal ${stmt.reference} (+${formatCents(stmt.amountCents, currency)}) on statement.`,
      });
    } else {
      unmatched.push({
        id: `unm-${unmatchedSeq++}`,
        side: "STATEMENT",
        kind: "UNRECORDED_STATEMENT_PAYMENT",
        line: stmt,
        gapContributionCents: stmt.payableDeltaCents,
        excludedByOverride: exclObj,
        recommendedAction: `Verify bank feed for payment ${stmt.reference} (${formatCents(stmt.amountCents, currency)}) credited by supplier but unallocated in AP ledger.`,
      });
    }
  }

  for (const led of eligibleLedLines) {
    if (matchedLedIds.has(led.id)) continue;

    const gapContributionCents = -led.payableDeltaCents;
    const excl = excludeOverrides.get(`LEDGER:${led.id}`);
    const exclObj = excl
      ? { overrideId: excl.id, reason: excl.reason ?? "OTHER", note: excl.note }
      : undefined;

    if (led.isReversal) {
      unmatched.push({
        id: `unm-${unmatchedSeq++}`,
        side: "LEDGER",
        kind: "PAYMENT_REVERSAL",
        line: led,
        gapContributionCents,
        excludedByOverride: exclObj,
        recommendedAction: `Payment reversal ${led.reference} (${formatCents(led.amountCents, currency)} on ${led.date}) increases AP ledger balance; confirm whether vendor reversed the original receipt.`,
      });
    } else if (led.type === "PAYMENT") {
      const signedDiff = signedDaysDiff(led.date, statementCutoffDate);
      const isPostCutoff = signedDiff !== null && signedDiff > 0;
      const daysFromCutoff = signedDiff !== null ? Math.abs(signedDiff) : 9999;
      const withinCutoff =
        !isPostCutoff &&
        rule &&
        rule.cutoffIgnoreDays > 0 &&
        daysFromCutoff <= rule.cutoffIgnoreDays
          ? {
              ruleId: rule.id,
              daysFromCutoff,
              cutoffDate: statementCutoffDate,
            }
          : undefined;

      unmatched.push({
        id: `unm-${unmatchedSeq++}`,
        side: "LEDGER",
        kind: isPostCutoff ? "POST_CUTOFF_PAYMENT" : "PAYMENT_IN_TRANSIT",
        line: led,
        gapContributionCents,
        withinCutoffRule: withinCutoff,
        excludedByOverride: exclObj,
        recommendedAction: isPostCutoff
          ? `Payment ${led.reference} (${formatCents(led.amountCents, currency)} on ${led.date}) is dated after ${statementCutoffDate} statement cutoff — expected timing difference.`
          : withinCutoff
            ? `Expected timing difference (${daysFromCutoff}d before ${statementCutoffDate} cutoff, within ${rule?.cutoffIgnoreDays}d vendor rule). No journal adjustment needed.`
            : `Payment ${led.reference} (${formatCents(led.amountCents, currency)} on ${led.date}) not yet reflected on supplier statement. Confirm remittance allocation with vendor AR.`,
      });
    } else if (led.type === "INVOICE") {
      unmatched.push({
        id: `unm-${unmatchedSeq++}`,
        side: "LEDGER",
        kind: "LEDGER_ONLY_INVOICE",
        line: led,
        gapContributionCents,
        excludedByOverride: exclObj,
        recommendedAction: `Bill ${led.reference} (${formatCents(led.amountCents, currency)}) is in AP ledger but absent from vendor statement. Check for wrong supplier contact or duplicate bill entry.`,
      });
    } else {
      unmatched.push({
        id: `unm-${unmatchedSeq++}`,
        side: "LEDGER",
        kind: "LEDGER_ONLY_CREDIT",
        line: led,
        gapContributionCents,
        excludedByOverride: exclObj,
        recommendedAction: `Vendor credit ${led.reference} (${formatCents(led.amountCents, currency)}) recorded in AP ledger is missing from supplier statement. Confirm vendor issued formal credit memo.`,
      });
    }
  }

  // =========================================================================
  // INDEPENDENTLY VALIDATED PENNY-EXACT BALANCE PROOF (Single-Counted Exclusions)
  // =========================================================================
  const statementOpeningCents = Math.trunc(input.statementOpeningCents ?? 0);
  const ledgerOpeningCents = Math.trunc(input.ledgerOpeningCents ?? 0);

  const statementMovementCents = eligibleStmtLines.reduce((acc, s) => acc + s.payableDeltaCents, 0);
  const ledgerMovementCents = eligibleLedLines.reduce((acc, l) => acc + l.payableDeltaCents, 0);

  const statementClosingCents = statementOpeningCents + statementMovementCents;
  const ledgerClosingCents = ledgerOpeningCents + ledgerMovementCents;
  const targetGapCents = statementClosingCents - ledgerClosingCents;

  const matchedTotalCents = matches.reduce((acc, m) => acc + m.ledgerNetCents, 0);
  const amountVariancesCents = matches.reduce((acc, m) => acc + m.varianceCents, 0);

  // Partition unmatched into active vs excluded so every item is counted EXACTLY ONCE
  const activeUnmatched = unmatched.filter((u) => !u.excludedByOverride);
  const excludedUnmatched = unmatched.filter((u) => Boolean(u.excludedByOverride));

  const missingInvoicesCents = activeUnmatched
    .filter((u) => u.kind === "MISSING_IN_LEDGER")
    .reduce((acc, u) => acc + u.gapContributionCents, 0);

  const duplicateChargesCents = activeUnmatched
    .filter((u) => u.kind === "DUPLICATE_SUPPLIER_CHARGE")
    .reduce((acc, u) => acc + u.gapContributionCents, 0);

  const unappliedCreditsCents = activeUnmatched
    .filter((u) => u.kind === "UNAPPLIED_CREDIT_NOTE")
    .reduce((acc, u) => acc + Math.abs(u.gapContributionCents), 0);

  const paymentsInTransitCents = activeUnmatched
    .filter((u) => u.kind === "PAYMENT_IN_TRANSIT" || u.kind === "POST_CUTOFF_PAYMENT")
    .reduce((acc, u) => acc + u.gapContributionCents, 0);

  const excludedItemsCents = excludedUnmatched.reduce((acc, u) => acc + u.gapContributionCents, 0);

  const openingGapCents = statementOpeningCents - ledgerOpeningCents;
  const ledgerOnlyInvoices = activeUnmatched.filter(u => u.kind === "LEDGER_ONLY_INVOICE");
  const ledgerOnlyCredits = activeUnmatched.filter(u => u.kind === "LEDGER_ONLY_CREDIT");
  const ledgerOnlyInvoicesCents = ledgerOnlyInvoices.reduce((sum, u) => sum + u.gapContributionCents, 0);
  const ledgerOnlyCreditsCents = ledgerOnlyCredits.reduce((sum, u) => sum + u.gapContributionCents, 0);
  const paymentAdjustmentsCents = activeUnmatched
    .filter(u => u.kind === "PAYMENT_REVERSAL" || u.kind === "UNRECORDED_STATEMENT_PAYMENT")
    .reduce((sum, u) => sum + u.gapContributionCents, 0);
  // Preserve the aggregate for existing clients, but show its components separately.
  const otherAdjustmentsCents = openingGapCents + ledgerOnlyInvoicesCents + ledgerOnlyCreditsCents + paymentAdjustmentsCents;

  // Reconstructed Statement Closing Balance:
  // Statement Opening + sum(matched statement nets) + sum(unmatched statement deltas)
  const unmatchedStmtDeltaCents = unmatched
    .filter((u) => u.side === "STATEMENT")
    .reduce((acc, u) => acc + u.line.payableDeltaCents, 0);
  const reconstructedStatementClosingCents =
    statementOpeningCents + matchedTotalCents + amountVariancesCents + unmatchedStmtDeltaCents;

  // Explained Gap (Statement Closing - Ledger Closing):
  // Matched principal cancels between sides. Only its variance changes the gap.
  const terms: [string, number][] = [
    ["Opening Gap", openingGapCents],
    ["Missing Invoices", missingInvoicesCents],
    ["Duplicate Charges", duplicateChargesCents],
    ["Unapplied Credits", -unappliedCreditsCents],
    ["Payments in Transit", paymentsInTransitCents],
    ["Ledger-only Invoices", ledgerOnlyInvoicesCents],
    ["Ledger-only Credits", ledgerOnlyCreditsCents],
    ["Other Payment Adjustments", paymentAdjustmentsCents],
    ["Variances", amountVariancesCents],
    ["Excluded", excludedItemsCents],
  ];
  const explainedGapCents = terms.reduce((sum, [, cents]) => sum + cents, 0);
  const unexplainedDiffCents = targetGapCents - explainedGapCents;
  const isPennyExact =
    unexplainedDiffCents === 0 &&
    reconstructedStatementClosingCents === statementClosingCents;

  const lhs = terms.filter(([, cents]) => cents !== 0).map(([label, cents], index) => {
    const sign = cents < 0 ? "- " : index ? "+ " : "";
    return `${sign}${label} (${formatCents(Math.abs(cents), currency)})`;
  }).join(" ") || formatCents(0, currency);
  const equationText =
    `${lhs} → Explained Gap ${formatCents(explainedGapCents, currency)} ${unexplainedDiffCents === 0 ? "==" : "≠"} ` +
    `Statement (${formatCents(statementClosingCents, currency)}) - Ledger (${formatCents(ledgerClosingCents, currency)})`;

  const largerBalance = Math.max(Math.abs(statementClosingCents), Math.abs(ledgerClosingCents));
  if (!matches.length && eligibleStmtLines.length && eligibleLedLines.length &&
      statementClosingCents * ledgerClosingCents < 0 &&
      Math.abs(statementClosingCents + ledgerClosingCents) <= largerBalance * 0.1) {
    warnings.push("No rows matched. The closing balances are similar but have opposite signs. Check whether one export reverses debit and credit signs before acting on the gap.");
  }

  const balanceProof: BalanceProof = {
    currency,
    statementOpeningCents,
    statementClosingCents,
    ledgerOpeningCents,
    ledgerClosingCents,
    targetGapCents,
    matchedTotalCents,
    missingInvoicesCents,
    duplicateChargesCents,
    unappliedCreditsCents,
    paymentsInTransitCents,
    amountVariancesCents,
    excludedItemsCents,
    otherAdjustmentsCents,
    reconstructedStatementClosingCents,
    explainedGapCents,
    unexplainedDiffCents,
    isPennyExact,
    equationText,
  };

  const autoWrittenOffGroups = matches.filter((m) => m.autoResolvedByRule?.action === "WRITE_OFF_VARIANCE");
  const approvedVarianceGroups = matches.filter((m) => Boolean(m.approvedByOverride));
  const unresolvedExceptionsCount = activeUnmatched.filter((u) => !u.withinCutoffRule && u.kind !== "POST_CUTOFF_PAYMENT").length;
  const unresolvedVariancesCount = matches.filter(
    (m) => m.varianceCents !== 0 && !m.approvedByOverride && m.autoResolvedByRule?.action !== "WRITE_OFF_VARIANCE"
  ).length;
  const sourceVerifiedOk = Boolean(
    input.sourceVerification &&
      input.sourceVerification.status === "VERIFIED" &&
      input.sourceVerification.sourceClosingVerified === true
  );
  if (openingGapCents !== 0) {
    warnings.push(
      `Opening balance difference of ${formatCents(openingGapCents, currency)} between supplier statement (${formatCents(statementOpeningCents, currency)}) and AP ledger (${formatCents(ledgerOpeningCents, currency)}) requires prior-period review before sign-off.`
    );
  }

  const readyForSignOff =
    isPennyExact &&
    sourceVerifiedOk &&
    !hasCurrencyMismatch &&
    openingGapCents === 0 &&
    unresolvedExceptionsCount === 0 &&
    unresolvedVariancesCount === 0;

  return {
    vendorName: input.vendorName || "Supplier",
    currency,
    statementCutoffDate,
    cutoffProvenance,
    detectedLedgerFormat: input.detectedLedgerFormat ?? "GENERIC_CSV",
    sourceVerification: input.sourceVerification,
    appliedRule: rule,
    overrides: input.overrides ?? [],
    matches,
    unmatched,
    postCutoffItems,
    excludedVendorLines,
    balanceProof,
    summary: {
      totalStatementLines: eligibleStmtLines.length,
      totalLedgerLines: eligibleLedLines.length,
      matchedGroupsCount: matches.length,
      manualMatchesCount: matches.filter((m) => m.pass === "PASS_0_MANUAL").length,
      exactMatchesCount: matches.filter((m) => m.pass === "PASS_1_EXACT").length,
      discrepancyMatchesCount: matches.filter((m) => m.pass === "PASS_2_REF_DISCREPANCY").length,
      fuzzyMatchesCount: matches.filter((m) => m.pass === "PASS_3_FUZZY_REF_DATE").length,
      splitPaymentMatchesCount: matches.filter((m) => m.pass === "PASS_4_SUBSET_SUM_SPLIT").length,
      autoWrittenOffCount: autoWrittenOffGroups.length,
      autoWrittenOffCents: autoWrittenOffGroups.reduce((acc, g) => acc + Math.abs(g.varianceCents), 0),
      approvedVariancesCount: approvedVarianceGroups.length,
      excludedItemsCount: excludedUnmatched.length,
      postCutoffItemsCount: postCutoffItems.length,
      excludedVendorLinesCount: excludedVendorLines.length,
      missingInLedgerCount: activeUnmatched.filter((u) => u.kind === "MISSING_IN_LEDGER").length,
      unappliedCreditsCount: activeUnmatched.filter((u) => u.kind === "UNAPPLIED_CREDIT_NOTE").length,
      paymentsInTransitCount: activeUnmatched.filter((u) => u.kind === "PAYMENT_IN_TRANSIT").length,
      ledgerOnlyInvoicesCount: ledgerOnlyInvoices.length,
      ledgerOnlyCreditsCount: ledgerOnlyCredits.length,
      duplicateChargesCount: activeUnmatched.filter((u) => u.kind === "DUPLICATE_SUPPLIER_CHARGE").length,
      cutoffExplainedPaymentsCount: activeUnmatched.filter((u) => Boolean(u.withinCutoffRule)).length,
      unresolvedExceptionsCount,
      readyForSignOff,
    },
    warnings,
  };
}

function neutralizeCsvText(val: string): string {
  const s = String(val ?? "");
  if (/^[=+\-@\t\r]/.test(s)) {
    return `'${s}`;
  }
  return s;
}

function escapeCsvCell(val: string, isNumeric = false): string {
  const safe = isNumeric ? val : neutralizeCsvText(val);
  if (/[",\n\r]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

function isPostingAuthorizedVariance(m: MatchGroup): boolean {
  if (m.varianceCents === 0) return false;
  // Never emit posting-ready variance adjustments for payment reversals (B3)
  if (m.statementLines.some((s) => s.isReversal) || m.ledgerLines.some((l) => l.isReversal)) {
    return false;
  }
  if (m.approvedByOverride) return true;
  if (m.autoResolvedByRule?.action === "WRITE_OFF_VARIANCE") return true;
  return false;
}

export interface ExportCsvOptions {
  mode?: CsvExportMode;
  /** Legacy compatibility flag for internal unit tests expecting draft bills/credits in POSTING output */
  includeUnapprovedDrafts?: boolean;
}

export interface ExportCsvResult {
  csv: string;
  mode: CsvExportMode;
  rowCount: number;
  excludedCreditsCount: number;
  excludedUnapprovedCount: number;
}

/**
 * Exports reconciliation adjustments with strict separation between Posting-Ready ERP CSVs
 * and Review Schedules.
 */
export function exportAccountingCsvDetailed(
  result: ReconciliationResult,
  target: CsvExportTarget,
  options: ExportCsvOptions = {}
): ExportCsvResult {
  const mode: CsvExportMode = options.mode ?? "POSTING";
  const includeUnapprovedDrafts = options.includeUnapprovedDrafts ?? false;
  const vendor = result.vendorName;
  const currency = result.currency;

  const activeUnmatched = result.unmatched.filter((u) => !u.excludedByOverride);
  const allMissingBills = activeUnmatched.filter((u) => u.kind === "MISSING_IN_LEDGER");
  const allUnappliedCredits = activeUnmatched.filter((u) => u.kind === "UNAPPLIED_CREDIT_NOTE");

  if (mode === "REVIEW") {
    const rows: Array<Array<{ v: string; num?: boolean }>> = [
      [
        { v: "Status" },
        { v: "Category" },
        { v: "Vendor" },
        { v: "Reference" },
        { v: "Date" },
        { v: "Amount" },
        { v: "Currency" },
        { v: "Recommended Action" },
      ],
    ];
    for (const item of result.unmatched) {
      rows.push([
        { v: item.excludedByOverride ? `EXCLUDED (${item.excludedByOverride.reason})` : item.approvedForPosting ? "APPROVED_FOR_POSTING" : "REVIEW_REQUIRED" },
        { v: item.kind },
        { v: vendor },
        { v: item.line.reference },
        { v: item.line.date },
        { v: formatPlainDecimal(item.gapContributionCents), num: true },
        { v: currency },
        { v: item.recommendedAction },
      ]);
    }
    for (const m of result.matches.filter((g) => g.varianceCents !== 0 && !isPostingAuthorizedVariance(g))) {
      rows.push([
        { v: "UNAPPROVED_VARIANCE" },
        { v: m.discrepancyKind },
        { v: vendor },
        { v: m.statementLines[0]?.reference || m.id },
        { v: m.statementLines[0]?.date || result.statementCutoffDate },
        { v: formatPlainDecimal(m.varianceCents), num: true },
        { v: currency },
        { v: m.explanation },
      ]);
    }
    return {
      csv: rows.map((r) => r.map((c) => escapeCsvCell(c.v, c.num)).join(",")).join("\n"),
      mode,
      rowCount: rows.length - 1,
      excludedCreditsCount: 0,
      excludedUnapprovedCount: 0,
    };
  }

  // POSTING mode: strictly posting-authorized items (unless legacy includeUnapprovedDrafts is explicitly set)
  const missingBills = includeUnapprovedDrafts
    ? allMissingBills
    : allMissingBills.filter((u) => Boolean(u.approvedForPosting));
  const unappliedCredits = includeUnapprovedDrafts
    ? allUnappliedCredits
    : allUnappliedCredits.filter((u) => Boolean(u.approvedForPosting));
  const varianceMatches = includeUnapprovedDrafts
    ? result.matches.filter(
        (m) =>
          m.varianceCents !== 0 &&
          !m.statementLines.some((s) => s.isReversal) &&
          !m.ledgerLines.some((l) => l.isReversal)
      )
    : result.matches.filter(isPostingAuthorizedVariance);

  let excludedUnapprovedCount =
    (allMissingBills.length - missingBills.length) +
    (allUnappliedCredits.length - unappliedCredits.length) +
    result.matches.filter((m) => m.varianceCents !== 0 && !isPostingAuthorizedVariance(m)).length;
  let excludedCreditsCount = 0;

  const formatRows = (rows: Array<Array<{ v: string; num?: boolean }>>) =>
    rows.map((r) => r.map((c) => escapeCsvCell(c.v, c.num)).join(",")).join("\n");

  if (target === "XERO") {
    const rows: Array<Array<{ v: string; num?: boolean }>> = [
      [
        "*ContactName",
        "*InvoiceNumber",
        "*InvoiceDate",
        "*DueDate",
        "Description",
        "*Quantity",
        "*UnitAmount",
        "*AccountCode",
        "*TaxType",
        "Currency",
      ].map((v) => ({ v })),
    ];

    for (const item of missingBills) {
      rows.push([
        { v: vendor },
        { v: item.line.reference },
        { v: item.line.date },
        { v: item.line.date },
        { v: item.line.description || "Missing supplier invoice captured via ClearRecon" },
        { v: "1", num: true },
        { v: formatPlainDecimal(item.line.amountCents), num: true },
        { v: item.approvedForPosting?.account || "310" },
        { v: item.approvedForPosting?.taxCode || "Tax Exempt (0%)" },
        { v: currency },
      ]);
    }

    for (const item of unappliedCredits) {
      rows.push([
        { v: vendor },
        { v: item.line.reference },
        { v: item.line.date },
        { v: item.line.date },
        { v: item.line.description || "Unapplied supplier credit note captured via ClearRecon" },
        { v: "1", num: true },
        { v: formatPlainDecimal(-item.line.amountCents), num: true },
        { v: item.approvedForPosting?.account || "310" },
        { v: item.approvedForPosting?.taxCode || "Tax Exempt (0%)" },
        { v: currency },
      ]);
    }

    for (const m of varianceMatches) {
      const ref = m.statementLines[0]?.reference || "ADJ";
      const dt = m.statementLines[0]?.date || result.statementCutoffDate;
      const acct = m.approvedByOverride?.account || m.autoResolvedByRule?.account || "Bank Charges";
      const taxCode = m.approvedByOverride?.taxCode || "Tax Exempt (0%)";
      rows.push([
        { v: vendor },
        { v: `${ref}-ADJ` },
        { v: dt },
        { v: dt },
        { v: `${m.discrepancyKind}: ${acct} adjustment (${m.explanation})` },
        { v: "1", num: true },
        { v: formatPlainDecimal(m.varianceCents), num: true },
        { v: acct },
        { v: taxCode },
        { v: currency },
      ]);
    }

    return {
      csv: formatRows(rows),
      mode,
      rowCount: rows.length - 1,
      excludedCreditsCount,
      excludedUnapprovedCount,
    };
  }

  if (target === "QUICKBOOKS_ONLINE") {
    // Intuit QBO Bill CSV import excludes vendor credits & negative amounts
    excludedCreditsCount += unappliedCredits.length;
    const rows: Array<Array<{ v: string; num?: boolean }>> = [
      ["BillNo", "Vendor", "BillDate", "DueDate", "Account", "Memo", "Amount", "Currency"].map((v) => ({ v })),
    ];

    for (const item of missingBills) {
      rows.push([
        { v: item.line.reference },
        { v: vendor },
        { v: item.line.date },
        { v: item.line.date },
        { v: item.approvedForPosting?.account || "Cost of Goods Sold" },
        { v: item.line.description || "Missing vendor bill from ClearRecon statement audit" },
        { v: formatPlainDecimal(item.line.amountCents), num: true },
        { v: currency },
      ]);
    }

    for (const m of varianceMatches) {
      if (m.varianceCents < 0) {
        excludedCreditsCount++;
        continue;
      }
      const ref = m.statementLines[0]?.reference || "ADJ";
      const dt = m.statementLines[0]?.date || result.statementCutoffDate;
      const acct = m.approvedByOverride?.account || m.autoResolvedByRule?.account || "Bank Charges";
      rows.push([
        { v: `${ref}-ADJ` },
        { v: vendor },
        { v: dt },
        { v: dt },
        { v: acct },
        { v: `${m.discrepancyKind}: ${m.explanation}` },
        { v: formatPlainDecimal(m.varianceCents), num: true },
        { v: currency },
      ]);
    }

    return {
      csv: formatRows(rows),
      mode,
      rowCount: rows.length - 1,
      excludedCreditsCount,
      excludedUnapprovedCount,
    };
  }

  if (target === "NETSUITE") {
    // NetSuite Vendor Bill Import CSV (positive bills & approved positive variances only; vendor credits require separate record type)
    excludedCreditsCount += unappliedCredits.length;
    const rows: Array<Array<{ v: string; num?: boolean }>> = [
      ["External ID", "Vendor", "TranId", "TranDate", "DueDate", "Account", "Memo", "Amount", "Currency"].map((v) => ({ v })),
    ];

    for (const item of missingBills) {
      rows.push([
        { v: `CR-${stableShortHash(`${vendor}|${item.line.reference}|${item.line.date}|${item.line.amountCents}`)}` },
        { v: vendor },
        { v: item.line.reference },
        { v: item.line.date },
        { v: item.line.date },
        { v: item.approvedForPosting?.account || "Cost of Goods Sold" },
        { v: item.line.description || "Vendor bill captured via ClearRecon" },
        { v: formatPlainDecimal(item.line.amountCents), num: true },
        { v: currency },
      ]);
    }

    for (const m of varianceMatches) {
      if (m.varianceCents < 0) {
        excludedCreditsCount++;
        continue;
      }
      const ref = m.statementLines[0]?.reference || "ADJ";
      const dt = m.statementLines[0]?.date || result.statementCutoffDate;
      const acct = m.approvedByOverride?.account || m.autoResolvedByRule?.account || "Bank Charges";
      rows.push([
        { v: `CR-ADJ-${stableShortHash(`${vendor}|${ref}|${dt}|${m.varianceCents}`)}` },
        { v: vendor },
        { v: `${ref}-ADJ` },
        { v: dt },
        { v: dt },
        { v: acct },
        { v: `${m.discrepancyKind}: ${m.explanation}` },
        { v: formatPlainDecimal(m.varianceCents), num: true },
        { v: currency },
      ]);
    }

    return {
      csv: formatRows(rows),
      mode,
      rowCount: rows.length - 1,
      excludedCreditsCount,
      excludedUnapprovedCount,
    };
  }

  // TALLY (Review & Voucher Mapping Template)
  const rows: Array<Array<{ v: string; num?: boolean }>> = [
    ["Voucher Date", "Voucher Type", "Voucher No.", "Party Ledger", "Counter Ledger", "Debit", "Credit", "Narration", "Template Status"].map((v) => ({ v })),
  ];

  for (const item of missingBills) {
    rows.push([
      { v: item.line.date },
      { v: "Purchase" },
      { v: item.line.reference },
      { v: vendor },
      { v: item.approvedForPosting?.account || "Purchase Account" },
      { v: "" },
      { v: formatPlainDecimal(item.line.amountCents), num: true },
      { v: item.line.description || "Missing supplier purchase voucher from ClearRecon audit" },
      { v: "TALLY_REVIEW_MAPPING_TEMPLATE" },
    ]);
  }

  for (const item of unappliedCredits) {
    rows.push([
      { v: item.line.date },
      { v: "Debit Note" },
      { v: item.line.reference },
      { v: vendor },
      { v: item.approvedForPosting?.account || "Purchase Returns" },
      { v: formatPlainDecimal(item.line.amountCents), num: true },
      { v: "" },
      { v: item.line.description || "Unapplied supplier credit note from ClearRecon audit" },
      { v: "TALLY_REVIEW_MAPPING_TEMPLATE" },
    ]);
  }

  for (const m of varianceMatches) {
    const ref = m.statementLines[0]?.reference || "ADJ";
    const dt = m.statementLines[0]?.date || result.statementCutoffDate;
    const acct = m.approvedByOverride?.account || m.autoResolvedByRule?.account || "Bank Charges";
    const isCreditToVendor = m.varianceCents > 0;
    rows.push([
      { v: dt },
      { v: "Journal" },
      { v: `${ref}-ADJ` },
      { v: vendor },
      { v: acct },
      { v: isCreditToVendor ? "" : formatPlainDecimal(Math.abs(m.varianceCents)), num: !isCreditToVendor },
      { v: isCreditToVendor ? formatPlainDecimal(Math.abs(m.varianceCents)) : "", num: isCreditToVendor },
      { v: `${acct} adjustment (${m.discrepancyKind}) — ${m.explanation}` },
      { v: "TALLY_REVIEW_MAPPING_TEMPLATE" },
    ]);
  }

  return {
    csv: formatRows(rows),
    mode,
    rowCount: rows.length - 1,
    excludedCreditsCount,
    excludedUnapprovedCount,
  };
}

/**
 * Backward-compatible helper used by tests & MCP.
 */
export function exportAccountingCsv(
  result: ReconciliationResult,
  target: CsvExportTarget,
  options: ExportCsvOptions = { mode: "POSTING", includeUnapprovedDrafts: true }
): string {
  return exportAccountingCsvDetailed(result, target, options).csv;
}

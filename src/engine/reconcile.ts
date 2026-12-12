import { formatCents, formatPlainDecimal } from "./money";
import { damerauLevenshtein, daysBetween, isFuzzyRefMatch, normalizeInvoiceRef } from "./normalize";
import type {
  ApLedgerLine,
  BalanceProof,
  CsvExportTarget,
  DiscrepancyKind,
  LedgerSourceFormat,
  MatchGroup,
  ReconciliationResult,
  SupplierStatementLine,
  UnmatchedItem,
  VendorRule,
} from "./types";

export interface ReconcileInput {
  vendorName: string;
  currency?: string;
  statementCutoffDate?: string;
  statementOpeningCents?: number;
  ledgerOpeningCents?: number;
  detectedLedgerFormat?: LedgerSourceFormat;
  statementLines: SupplierStatementLine[];
  ledgerLines: ApLedgerLine[];
  vendorRule?: VendorRule;
  warnings?: string[];
}

function ensureNormalizedStmt(line: SupplierStatementLine, idx: number): SupplierStatementLine {
  const amountCents = Math.abs(Math.trunc(line.amountCents));
  const payableDeltaCents = line.type === "INVOICE" ? amountCents : -amountCents;
  return {
    ...line,
    id: line.id || `stmt-${idx + 1}`,
    amountCents,
    payableDeltaCents,
    normalizedRef: line.normalizedRef || normalizeInvoiceRef(line.reference),
    currency: (line.currency || "USD").toUpperCase(),
  };
}

function ensureNormalizedLedger(line: ApLedgerLine, idx: number): ApLedgerLine {
  const amountCents = Math.abs(Math.trunc(line.amountCents));
  const payableDeltaCents = line.type === "INVOICE" ? amountCents : -amountCents;
  return {
    ...line,
    id: line.id || `led-${idx + 1}`,
    amountCents,
    payableDeltaCents,
    normalizedRef: line.normalizedRef || normalizeInvoiceRef(line.reference),
    currency: (line.currency || "USD").toUpperCase(),
  };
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
 * Deterministic bounded subset-sum finder for k in [2..4] items summing to targetCents.
 * Operates strictly on integer cents. Limits candidate pool to 22 items to guarantee sub-millisecond CPU time.
 */
function findExactSubsetSum<T extends { id: string; amountCents: number; date: string }>(
  targetCents: number,
  targetDate: string,
  candidates: T[],
  maxDateGapDays = 60
): T[] | null {
  const eligible = candidates
    .filter(
      (c) =>
        c.amountCents > 0 &&
        c.amountCents < targetCents &&
        daysBetween(c.date, targetDate) <= maxDateGapDays
    )
    .sort((a, b) => daysBetween(a.date, targetDate) - daysBetween(b.date, targetDate))
    .slice(0, 22);

  const n = eligible.length;
  if (n < 2) return null;

  // Prefer 2-item combinations first, then 3-item, then 4-item
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      if (eligible[i].amountCents + eligible[j].amountCents === targetCents) {
        return [eligible[i], eligible[j]];
      }
    }
  }

  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const sum2 = eligible[i].amountCents + eligible[j].amountCents;
      if (sum2 >= targetCents) continue;
      for (let k = j + 1; k < n; k++) {
        if (sum2 + eligible[k].amountCents === targetCents) {
          return [eligible[i], eligible[j], eligible[k]];
        }
      }
    }
  }

  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const sum2 = eligible[i].amountCents + eligible[j].amountCents;
      if (sum2 >= targetCents) continue;
      for (let k = j + 1; k < n; k++) {
        const sum3 = sum2 + eligible[k].amountCents;
        if (sum3 >= targetCents) continue;
        for (let m = k + 1; m < n; m++) {
          if (sum3 + eligible[m].amountCents === targetCents) {
            return [eligible[i], eligible[j], eligible[k], eligible[m]];
          }
        }
      }
    }
  }

  return null;
}

export function reconcileStatementVsLedger(input: ReconcileInput): ReconciliationResult {
  const currency = (
    input.currency ||
    input.statementLines[0]?.currency ||
    input.ledgerLines[0]?.currency ||
    "USD"
  ).toUpperCase();

  const stmtLines = input.statementLines.map(ensureNormalizedStmt);
  const ledLines = input.ledgerLines.map(ensureNormalizedLedger);

  const allDates = [
    ...stmtLines.map((s) => s.date),
    ...ledLines.map((l) => l.date),
  ].filter((d) => d !== "1970-01-01");
  allDates.sort();
  const statementCutoffDate =
    input.statementCutoffDate || allDates[allDates.length - 1] || new Date().toISOString().slice(0, 10);

  const matchedStmtIds = new Set<string>();
  const matchedLedIds = new Set<string>();
  const matches: MatchGroup[] = [];
  let matchSeq = 1;

  const rule = input.vendorRule;

  // =========================================================================
  // PASS 1: Exact normalized reference + exact penny amount + same polarity
  // =========================================================================
  for (const stmt of stmtLines) {
    if (!stmt.normalizedRef) continue;
    const candidates = ledLines.filter(
      (led) =>
        !matchedLedIds.has(led.id) &&
        led.normalizedRef === stmt.normalizedRef &&
        led.amountCents === stmt.amountCents &&
        Math.sign(led.payableDeltaCents) === Math.sign(stmt.payableDeltaCents)
    );
    if (candidates.length === 0) continue;

    candidates.sort((a, b) => daysBetween(stmt.date, a.date) - daysBetween(stmt.date, b.date));
    const chosen = candidates[0];
    matchedStmtIds.add(stmt.id);
    matchedLedIds.add(chosen.id);

    matches.push({
      id: `match-${matchSeq++}`,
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
  // PASS 2: Exact normalized reference with amount discrepancy classification
  // =========================================================================
  for (const stmt of stmtLines) {
    if (matchedStmtIds.has(stmt.id) || !stmt.normalizedRef) continue;
    const candidates = ledLines.filter(
      (led) =>
        !matchedLedIds.has(led.id) &&
        led.normalizedRef === stmt.normalizedRef &&
        Math.sign(led.payableDeltaCents) === Math.sign(stmt.payableDeltaCents)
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
    if (rule && rule.maxWriteOffCents > 0 && diffAbs <= rule.maxWriteOffCents) {
      autoResolvedByRule = {
        ruleId: rule.id,
        action: "WRITE_OFF_VARIANCE",
        account: rule.writeOffAccount || "Bank Charges",
        amountCents: varianceCents,
      };
    } else if (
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

  // =========================================================================
  // PASS 3: Exact amount + close date window (±7 days) + fuzzy/transposed ref
  // =========================================================================
  for (const stmt of stmtLines) {
    if (matchedStmtIds.has(stmt.id)) continue;
    const candidates = ledLines.filter(
      (led) =>
        !matchedLedIds.has(led.id) &&
        led.amountCents === stmt.amountCents &&
        Math.sign(led.payableDeltaCents) === Math.sign(stmt.payableDeltaCents) &&
        daysBetween(stmt.date, led.date) <= 7 &&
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

    const chosen = candidates[0];
    matchedStmtIds.add(stmt.id);
    matchedLedIds.add(chosen.id);

    matches.push({
      id: `match-${matchSeq++}`,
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
  // PASS 4: Subset-sum / split-payment match (1 item covering 2–4 items)
  // =========================================================================
  // 4A: 1 bundled Statement payment/invoice == 2..4 split Ledger payments/invoices
  for (const stmt of stmtLines) {
    if (matchedStmtIds.has(stmt.id)) continue;
    const pool = ledLines.filter(
      (led) =>
        !matchedLedIds.has(led.id) &&
        Math.sign(led.payableDeltaCents) === Math.sign(stmt.payableDeltaCents)
    );
    const subset = findExactSubsetSum(stmt.amountCents, stmt.date, pool);
    if (subset) {
      matchedStmtIds.add(stmt.id);
      for (const item of subset) matchedLedIds.add(item.id);
      const ledgerNetCents = subset.reduce((acc, l) => acc + l.payableDeltaCents, 0);
      const refs = subset.map((l) => l.reference).join(", ");
      matches.push({
        id: `match-${matchSeq++}`,
        pass: "PASS_4_SUBSET_SUM_SPLIT",
        statementLineIds: [stmt.id],
        ledgerLineIds: subset.map((l) => l.id),
        statementLines: [stmt],
        ledgerLines: subset,
        statementNetCents: stmt.payableDeltaCents,
        ledgerNetCents,
        varianceCents: stmt.payableDeltaCents - ledgerNetCents,
        discrepancyKind: "NONE",
        confidence: 0.92,
        explanation: `Bundled ${stmt.type.toLowerCase()} "${stmt.reference}" (${formatCents(stmt.amountCents, currency)}) exactly covers ${subset.length} ledger items (${refs}).`,
      });
    }
  }

  // 4B: 1 bundled Ledger payment/invoice == 2..4 split Statement payments/invoices
  for (const led of ledLines) {
    if (matchedLedIds.has(led.id)) continue;
    const pool = stmtLines.filter(
      (stmt) =>
        !matchedStmtIds.has(stmt.id) &&
        Math.sign(stmt.payableDeltaCents) === Math.sign(led.payableDeltaCents)
    );
    const subset = findExactSubsetSum(led.amountCents, led.date, pool);
    if (subset) {
      matchedLedIds.add(led.id);
      for (const item of subset) matchedStmtIds.add(item.id);
      const statementNetCents = subset.reduce((acc, s) => acc + s.payableDeltaCents, 0);
      const refs = subset.map((s) => s.reference).join(", ");
      matches.push({
        id: `match-${matchSeq++}`,
        pass: "PASS_4_SUBSET_SUM_SPLIT",
        statementLineIds: subset.map((s) => s.id),
        ledgerLineIds: [led.id],
        statementLines: subset,
        ledgerLines: [led],
        statementNetCents,
        ledgerNetCents: led.payableDeltaCents,
        varianceCents: statementNetCents - led.payableDeltaCents,
        discrepancyKind: "NONE",
        confidence: 0.92,
        explanation: `Ledger ${led.type.toLowerCase()} "${led.reference}" (${formatCents(led.amountCents, currency)}) exactly settles ${subset.length} statement items (${refs}).`,
      });
    }
  }

  // 4C: Self-settled 1 payment covering 2..4 invoices on Activity Statement vs Open-Bills Ledger
  for (const stmtPmt of stmtLines) {
    if (matchedStmtIds.has(stmtPmt.id) || stmtPmt.type !== "PAYMENT") continue;
    const openStmtInvoices = stmtLines.filter(
      (s) => !matchedStmtIds.has(s.id) && s.type === "INVOICE"
    );
    const subset = findExactSubsetSum(stmtPmt.amountCents, stmtPmt.date, openStmtInvoices);
    if (subset) {
      matchedStmtIds.add(stmtPmt.id);
      for (const inv of subset) matchedStmtIds.add(inv.id);
      const groupLines = [...subset, stmtPmt];
      const statementNetCents = groupLines.reduce((acc, s) => acc + s.payableDeltaCents, 0);
      const refs = subset.map((s) => s.reference).join(", ");
      matches.push({
        id: `match-${matchSeq++}`,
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
        explanation: `Statement payment "${stmtPmt.reference}" (${formatCents(stmtPmt.amountCents, currency)}) covers ${subset.length} invoices (${refs}), netting to $0.00 against open ledger.`,
      });
    }
  }

  // =========================================================================
  // PASS 5: Unmatched Exception Classification & Duplicate Detection
  // =========================================================================
  const unmatched: UnmatchedItem[] = [];
  let unmatchedSeq = 1;

  // Build seen invoice keys on the statement to catch DUPLICATE_SUPPLIER_CHARGE
  const seenStatementInvoices = new Map<string, SupplierStatementLine>();
  for (const stmt of stmtLines) {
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

    if (stmt.type === "INVOICE") {
      if (priorDuplicate) {
        unmatched.push({
          id: `unm-${unmatchedSeq++}`,
          side: "STATEMENT",
          kind: "DUPLICATE_SUPPLIER_CHARGE",
          line: stmt,
          gapContributionCents: stmt.payableDeltaCents, // +amountCents
          duplicateOfLineId: priorDuplicate.id,
          recommendedAction: `Dispute duplicate charge: supplier billed ${stmt.reference} (${formatCents(stmt.amountCents, currency)}) twice on this statement. Request immediate credit/removal.`,
        });
      } else {
        unmatched.push({
          id: `unm-${unmatchedSeq++}`,
          side: "STATEMENT",
          kind: "MISSING_IN_LEDGER",
          line: stmt,
          gapContributionCents: stmt.payableDeltaCents, // +amountCents
          recommendedAction: `Request PDF tax invoice copy for ${stmt.reference} (${formatCents(stmt.amountCents, currency)}) from supplier, verify PO/receipt, and post bill to AP ledger.`,
        });
      }
    } else if (stmt.type === "CREDIT_NOTE") {
      unmatched.push({
        id: `unm-${unmatchedSeq++}`,
        side: "STATEMENT",
        kind: "UNAPPLIED_CREDIT_NOTE",
        line: stmt,
        gapContributionCents: stmt.payableDeltaCents, // -amountCents
        recommendedAction: `Post supplier credit note ${stmt.reference} (${formatCents(stmt.amountCents, currency)}) in AP ledger to reduce next remittance.`,
      });
    } else {
      unmatched.push({
        id: `unm-${unmatchedSeq++}`,
        side: "STATEMENT",
        kind: "UNRECORDED_STATEMENT_PAYMENT",
        line: stmt,
        gapContributionCents: stmt.payableDeltaCents, // -amountCents
        recommendedAction: `Verify bank feed for payment ${stmt.reference} (${formatCents(stmt.amountCents, currency)}) credited by supplier but unallocated in AP ledger.`,
      });
    }
  }

  for (const led of ledLines) {
    if (matchedLedIds.has(led.id)) continue;

    // Note: Subtracting ledger line from Statement Closing - Ledger Closing gives -led.payableDeltaCents
    const gapContributionCents = -led.payableDeltaCents;

    if (led.type === "PAYMENT") {
      const daysFromCutoff = daysBetween(led.date, statementCutoffDate);
      const withinCutoff =
        rule && rule.cutoffIgnoreDays > 0 && daysFromCutoff <= rule.cutoffIgnoreDays
          ? {
              ruleId: rule.id,
              daysFromCutoff,
              cutoffDate: statementCutoffDate,
            }
          : undefined;

      unmatched.push({
        id: `unm-${unmatchedSeq++}`,
        side: "LEDGER",
        kind: "PAYMENT_IN_TRANSIT",
        line: led,
        gapContributionCents, // +amountCents (reduces ledger balance before supplier statement reflects it)
        withinCutoffRule: withinCutoff,
        recommendedAction: withinCutoff
          ? `Expected timing difference (${daysFromCutoff}d from ${statementCutoffDate} cutoff, within ${rule?.cutoffIgnoreDays}d vendor rule). No journal adjustment needed.`
          : `Payment ${led.reference} (${formatCents(led.amountCents, currency)} on ${led.date}) not yet reflected on supplier statement. Send remittance advice if >5 business days old.`,
      });
    } else if (led.type === "INVOICE") {
      unmatched.push({
        id: `unm-${unmatchedSeq++}`,
        side: "LEDGER",
        kind: "LEDGER_ONLY_INVOICE",
        line: led,
        gapContributionCents, // -amountCents
        recommendedAction: `Bill ${led.reference} (${formatCents(led.amountCents, currency)}) is in AP ledger but absent from vendor statement. Check for wrong supplier contact or duplicate bill entry.`,
      });
    } else {
      unmatched.push({
        id: `unm-${unmatchedSeq++}`,
        side: "LEDGER",
        kind: "LEDGER_ONLY_CREDIT",
        line: led,
        gapContributionCents, // +amountCents
        recommendedAction: `Vendor credit ${led.reference} (${formatCents(led.amountCents, currency)}) recorded in AP ledger is missing from supplier statement. Confirm vendor issued formal credit memo.`,
      });
    }
  }

  // =========================================================================
  // DETERMINISTIC PENNY-EXACT BALANCE PROOF
  // =========================================================================
  const statementOpeningCents = Math.trunc(input.statementOpeningCents ?? 0);
  const ledgerOpeningCents = Math.trunc(input.ledgerOpeningCents ?? 0);

  const statementMovementCents = stmtLines.reduce((acc, s) => acc + s.payableDeltaCents, 0);
  const ledgerMovementCents = ledLines.reduce((acc, l) => acc + l.payableDeltaCents, 0);

  const statementClosingCents = statementOpeningCents + statementMovementCents;
  const ledgerClosingCents = ledgerOpeningCents + ledgerMovementCents;
  const targetGapCents = statementClosingCents - ledgerClosingCents;

  const matchedTotalCents = matches.reduce((acc, m) => acc + m.ledgerNetCents, 0);
  const amountVariancesCents = matches.reduce((acc, m) => acc + m.varianceCents, 0);

  const missingInvoicesCents = unmatched
    .filter((u) => u.kind === "MISSING_IN_LEDGER")
    .reduce((acc, u) => acc + u.line.amountCents, 0);

  const duplicateChargesCents = unmatched
    .filter((u) => u.kind === "DUPLICATE_SUPPLIER_CHARGE")
    .reduce((acc, u) => acc + u.line.amountCents, 0);

  const unappliedCreditsCents = unmatched
    .filter((u) => u.kind === "UNAPPLIED_CREDIT_NOTE")
    .reduce((acc, u) => acc + u.line.amountCents, 0);

  const paymentsInTransitCents = unmatched
    .filter((u) => u.kind === "PAYMENT_IN_TRANSIT")
    .reduce((acc, u) => acc + u.line.amountCents, 0);

  const unrecordedStmtPaymentsCents = unmatched
    .filter((u) => u.kind === "UNRECORDED_STATEMENT_PAYMENT")
    .reduce((acc, u) => acc + u.line.amountCents, 0);

  const ledgerOnlyInvoicesCents = unmatched
    .filter((u) => u.kind === "LEDGER_ONLY_INVOICE")
    .reduce((acc, u) => acc + u.line.amountCents, 0);

  const ledgerOnlyCreditsCents = unmatched
    .filter((u) => u.kind === "LEDGER_ONLY_CREDIT")
    .reduce((acc, u) => acc + u.line.amountCents, 0);

  const openingGapCents = statementOpeningCents - ledgerOpeningCents;
  const otherAdjustmentsCents =
    openingGapCents -
    unrecordedStmtPaymentsCents -
    ledgerOnlyInvoicesCents +
    ledgerOnlyCreditsCents;

  // Statement Closing reconstruction:
  // Statement Opening + Matched Ledger Total + Amount Variances + Missing Invoices + Duplicate Charges - Unapplied Credits - Unrecorded Stmt Payments
  const reconstructedStatementClosingCents =
    statementOpeningCents +
    matchedTotalCents +
    amountVariancesCents +
    missingInvoicesCents +
    duplicateChargesCents -
    unappliedCreditsCents -
    unrecordedStmtPaymentsCents;

  // Gap reconstruction (Statement Closing - Ledger Closing):
  // Note: Ledger Closing == Ledger Opening + Matched Ledger Total - Payments In Transit + Ledger Only Invoices - Ledger Only Credits
  const explainedGapCents =
    missingInvoicesCents +
    duplicateChargesCents -
    unappliedCreditsCents +
    paymentsInTransitCents +
    amountVariancesCents +
    otherAdjustmentsCents;

  const unexplainedDiffCents = targetGapCents - explainedGapCents;
  const isPennyExact =
    unexplainedDiffCents === 0 &&
    reconstructedStatementClosingCents === statementClosingCents;

  const totalMissingAndDup = missingInvoicesCents + duplicateChargesCents;
  const equationText =
    `Matched (${formatCents(matchedTotalCents, currency)}) + Missing & Dup (${formatCents(totalMissingAndDup, currency)}) ` +
    `- Unapplied Credits (${formatCents(unappliedCreditsCents, currency)}) - Ledger Balance (${formatCents(ledgerClosingCents, currency)}) ` +
    `- Payments in Transit Offset + Variances (${formatCents(amountVariancesCents, currency)}) → ` +
    `Explained Gap ${formatCents(explainedGapCents, currency)} == Statement (${formatCents(statementClosingCents, currency)}) - Ledger (${formatCents(ledgerClosingCents, currency)})`;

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
    otherAdjustmentsCents,
    reconstructedStatementClosingCents,
    explainedGapCents,
    unexplainedDiffCents,
    isPennyExact,
    equationText,
  };

  const autoWrittenOffGroups = matches.filter((m) => Boolean(m.autoResolvedByRule));

  return {
    vendorName: input.vendorName || "Supplier",
    currency,
    statementCutoffDate,
    detectedLedgerFormat: input.detectedLedgerFormat ?? "GENERIC_CSV",
    appliedRule: rule,
    matches,
    unmatched,
    balanceProof,
    summary: {
      totalStatementLines: stmtLines.length,
      totalLedgerLines: ledLines.length,
      matchedGroupsCount: matches.length,
      exactMatchesCount: matches.filter((m) => m.pass === "PASS_1_EXACT").length,
      discrepancyMatchesCount: matches.filter((m) => m.pass === "PASS_2_REF_DISCREPANCY").length,
      fuzzyMatchesCount: matches.filter((m) => m.pass === "PASS_3_FUZZY_REF_DATE").length,
      splitPaymentMatchesCount: matches.filter((m) => m.pass === "PASS_4_SUBSET_SUM_SPLIT").length,
      autoWrittenOffCount: autoWrittenOffGroups.length,
      autoWrittenOffCents: autoWrittenOffGroups.reduce(
        (acc, g) => acc + Math.abs(g.varianceCents),
        0
      ),
      missingInLedgerCount: unmatched.filter((u) => u.kind === "MISSING_IN_LEDGER").length,
      unappliedCreditsCount: unmatched.filter((u) => u.kind === "UNAPPLIED_CREDIT_NOTE").length,
      paymentsInTransitCount: unmatched.filter((u) => u.kind === "PAYMENT_IN_TRANSIT").length,
      duplicateChargesCount: unmatched.filter((u) => u.kind === "DUPLICATE_SUPPLIER_CHARGE").length,
      cutoffExplainedPaymentsCount: unmatched.filter((u) => Boolean(u.withinCutoffRule)).length,
    },
    warnings: input.warnings ?? [],
  };
}

function escapeCsvCell(val: string): string {
  if (/[",\n\r]/.test(val)) {
    return `"${val.replace(/"/g, '""')}"`;
  }
  return val;
}

/**
 * Exports missing supplier bills, unapplied supplier credit notes, and auto-write-off fee variances
 * into ready-to-import Xero, QuickBooks Online, or Tally CSV formats.
 */
export function exportAccountingCsv(
  result: ReconciliationResult,
  target: CsvExportTarget
): string {
  const vendor = result.vendorName;
  const currency = result.currency;

  const missingBills = result.unmatched.filter((u) => u.kind === "MISSING_IN_LEDGER");
  const unappliedCredits = result.unmatched.filter((u) => u.kind === "UNAPPLIED_CREDIT_NOTE");
  const varianceMatches = result.matches.filter((m) => m.varianceCents !== 0);

  if (target === "XERO") {
    const rows: string[][] = [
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
      ],
    ];

    for (const item of missingBills) {
      rows.push([
        vendor,
        item.line.reference,
        item.line.date,
        item.line.date,
        item.line.description || `Missing supplier invoice captured via ClearRecon`,
        "1",
        formatPlainDecimal(item.line.amountCents),
        "310",
        " Tax Exempt (0%)",
        currency,
      ]);
    }

    for (const item of unappliedCredits) {
      rows.push([
        vendor,
        item.line.reference,
        item.line.date,
        item.line.date,
        item.line.description || `Unapplied supplier credit note captured via ClearRecon`,
        "1",
        formatPlainDecimal(-item.line.amountCents),
        "310",
        "Tax Exempt (0%)",
        currency,
      ]);
    }

    for (const m of varianceMatches) {
      const ref = m.statementLines[0]?.reference || "ADJ";
      const dt = m.statementLines[0]?.date || result.statementCutoffDate;
      const acct = m.autoResolvedByRule?.account || "Bank Charges";
      rows.push([
        vendor,
        `${ref}-ADJ`,
        dt,
        dt,
        `${m.discrepancyKind}: ${acct} adjustment (${m.explanation})`,
        "1",
        formatPlainDecimal(m.varianceCents),
        "404",
        "Tax Exempt (0%)",
        currency,
      ]);
    }

    return rows.map((r) => r.map(escapeCsvCell).join(",")).join("\n");
  }

  if (target === "QUICKBOOKS_ONLINE") {
    const rows: string[][] = [
      ["BillNo", "Vendor", "BillDate", "DueDate", "Account", "Memo", "Amount", "Currency"],
    ];

    for (const item of missingBills) {
      rows.push([
        item.line.reference,
        vendor,
        item.line.date,
        item.line.date,
        "Cost of Goods Sold",
        item.line.description || "Missing vendor bill from ClearRecon statement audit",
        formatPlainDecimal(item.line.amountCents),
        currency,
      ]);
    }

    for (const item of unappliedCredits) {
      rows.push([
        item.line.reference,
        vendor,
        item.line.date,
        item.line.date,
        "Cost of Goods Sold",
        item.line.description || "Unapplied vendor credit from ClearRecon statement audit",
        formatPlainDecimal(-item.line.amountCents),
        currency,
      ]);
    }

    for (const m of varianceMatches) {
      const ref = m.statementLines[0]?.reference || "ADJ";
      const dt = m.statementLines[0]?.date || result.statementCutoffDate;
      const acct = m.autoResolvedByRule?.account || "Bank Charges & Fees";
      rows.push([
        `${ref}-ADJ`,
        vendor,
        dt,
        dt,
        acct,
        m.explanation,
        formatPlainDecimal(m.varianceCents),
        currency,
      ]);
    }

    return rows.map((r) => r.map(escapeCsvCell).join(",")).join("\n");
  }

  // TALLY
  const rows: string[][] = [
    [
      "Voucher Date",
      "Voucher Type",
      "Voucher No",
      "Party Ledger",
      "Adjustment Ledger",
      "Debit",
      "Credit",
      "Narration",
    ],
  ];

  for (const item of missingBills) {
    rows.push([
      item.line.date,
      "Purchase",
      item.line.reference,
      vendor,
      "Purchase Account",
      "",
      formatPlainDecimal(item.line.amountCents),
      item.line.description || "Missing supplier invoice identified by ClearRecon",
    ]);
  }

  for (const item of unappliedCredits) {
    rows.push([
      item.line.date,
      "Debit Note",
      item.line.reference,
      vendor,
      "Purchase Return / Credit Account",
      formatPlainDecimal(item.line.amountCents),
      "",
      item.line.description || "Unapplied supplier credit note identified by ClearRecon",
    ]);
  }

  for (const m of varianceMatches) {
    const ref = m.statementLines[0]?.reference || "ADJ";
    const dt = m.statementLines[0]?.date || result.statementCutoffDate;
    const acct = m.autoResolvedByRule?.account || "Bank Charges";
    const isDebitToParty = m.varianceCents < 0;
    rows.push([
      dt,
      "Journal",
      `${ref}-ADJ`,
      vendor,
      acct,
      isDebitToParty ? formatPlainDecimal(Math.abs(m.varianceCents)) : "",
      !isDebitToParty ? formatPlainDecimal(Math.abs(m.varianceCents)) : "",
      m.explanation,
    ]);
  }

  return rows.map((r) => r.map(escapeCsvCell).join(",")).join("\n");
}

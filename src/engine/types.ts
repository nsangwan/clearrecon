export type StatementLineType = "INVOICE" | "CREDIT_NOTE" | "PAYMENT";

export type LedgerSourceFormat =
  | "XERO"
  | "QUICKBOOKS_ONLINE"
  | "TALLY"
  | "ZOHO_BOOKS"
  | "GENERIC_CSV";

export type MatchPass =
  | "PASS_1_EXACT"
  | "PASS_2_REF_DISCREPANCY"
  | "PASS_3_FUZZY_REF_DATE"
  | "PASS_4_SUBSET_SUM_SPLIT";

export type DiscrepancyKind =
  | "NONE"
  | "SHORT_PAID_BANK_FEE"
  | "FX_RATE_VARIANCE"
  | "TAX_ROUNDING_DIFF"
  | "PARTIAL_PAYMENT";

export type UnmatchedKind =
  | "MISSING_IN_LEDGER"
  | "UNAPPLIED_CREDIT_NOTE"
  | "PAYMENT_IN_TRANSIT"
  | "DUPLICATE_SUPPLIER_CHARGE"
  | "UNRECORDED_STATEMENT_PAYMENT"
  | "LEDGER_ONLY_INVOICE"
  | "LEDGER_ONLY_CREDIT";

export interface SupplierStatementLine {
  id: string;
  date: string; // YYYY-MM-DD
  reference: string;
  normalizedRef: string;
  type: StatementLineType;
  /** Always non-negative integer cents magnitude */
  amountCents: number;
  /**
   * Signed effect on AP balance owed to supplier:
   * +amountCents for INVOICE, -amountCents for CREDIT_NOTE or PAYMENT
   */
  payableDeltaCents: number;
  debitCents?: number;
  creditCents?: number;
  currency: string;
  description?: string;
  fxRate?: string;
}

export interface ApLedgerLine {
  id: string;
  date: string; // YYYY-MM-DD
  reference: string;
  normalizedRef: string;
  type: StatementLineType;
  /** Always non-negative integer cents magnitude */
  amountCents: number;
  /**
   * Signed effect on AP balance owed to supplier:
   * +amountCents for INVOICE (Bill), -amountCents for CREDIT_NOTE or PAYMENT
   */
  payableDeltaCents: number;
  currency: string;
  description?: string;
  vendorName?: string;
  sourceFormat?: LedgerSourceFormat;
}

export interface VendorRule {
  id: string;
  vendorKey: string;
  vendorName: string;
  /** Auto-write-off variance threshold in integer cents (e.g. 1500 = $15.00) */
  maxWriteOffCents: number;
  /** Expense account name for small bank/wire fee write-offs (e.g. "Bank Charges") */
  writeOffAccount: string;
  /** Ignore / explain payments in transit dated within N days of statement cutoff */
  cutoffIgnoreDays: number;
  /** Optional FX tolerance in basis points (e.g. 150 = 1.50%) */
  fxToleranceBps: number;
  notes: string;
  createdAt: string;
  updatedAt: string;
}

export interface MatchGroup {
  id: string;
  pass: MatchPass;
  statementLineIds: string[];
  ledgerLineIds: string[];
  statementLines: SupplierStatementLine[];
  ledgerLines: ApLedgerLine[];
  /** Sum of payableDeltaCents on statement side */
  statementNetCents: number;
  /** Sum of payableDeltaCents on ledger side */
  ledgerNetCents: number;
  /** Exact cent variance: statementNetCents - ledgerNetCents */
  varianceCents: number;
  discrepancyKind: DiscrepancyKind;
  confidence: number;
  explanation: string;
  autoResolvedByRule?: {
    ruleId: string;
    action: "WRITE_OFF_VARIANCE" | "FX_TOLERANCE_ACCEPTED";
    account: string;
    amountCents: number;
  };
}

export interface UnmatchedItem {
  id: string;
  side: "STATEMENT" | "LEDGER";
  kind: UnmatchedKind;
  line: SupplierStatementLine | ApLedgerLine;
  /** Signed impact on (Statement Closing Balance - Ledger Closing Balance) */
  gapContributionCents: number;
  recommendedAction: string;
  duplicateOfLineId?: string;
  withinCutoffRule?: {
    ruleId: string;
    daysFromCutoff: number;
    cutoffDate: string;
  };
}

export interface BalanceProof {
  currency: string;
  statementOpeningCents: number;
  statementClosingCents: number;
  ledgerOpeningCents: number;
  ledgerClosingCents: number;
  /** Statement Closing Balance - Ledger Closing Balance */
  targetGapCents: number;
  /** Net matched ledger items payable total */
  matchedTotalCents: number;
  /** Unmatched MISSING_IN_LEDGER invoices (+cents) */
  missingInvoicesCents: number;
  /** Unmatched DUPLICATE_SUPPLIER_CHARGE (+cents) */
  duplicateChargesCents: number;
  /** Unmatched UNAPPLIED_CREDIT_NOTE (+cents magnitude; subtracted in equation) */
  unappliedCreditsCents: number;
  /** Unmatched PAYMENT_IN_TRANSIT (+cents magnitude; added to ledger-to-statement bridge) */
  paymentsInTransitCents: number;
  /** Sum of (statementNetCents - ledgerNetCents) across all matched groups */
  amountVariancesCents: number;
  /** Any remaining edge unmatched items + opening balance delta so equation holds universally */
  otherAdjustmentsCents: number;
  /**
   * Reconstructed Statement Closing Balance:
   * matchedTotalCents + missingInvoicesCents + duplicateChargesCents - unappliedCreditsCents + amountVariancesCents + statementOpeningAndOtherCents
   */
  reconstructedStatementClosingCents: number;
  /**
   * Reconstructed Gap (Statement Closing - Ledger Closing):
   * missingInvoicesCents + duplicateChargesCents - unappliedCreditsCents + paymentsInTransitCents + amountVariancesCents + otherAdjustmentsCents
   */
  explainedGapCents: number;
  /** Must equal 0 for penny-exact proof */
  unexplainedDiffCents: number;
  isPennyExact: boolean;
  equationText: string;
}

export interface ReconciliationSummary {
  totalStatementLines: number;
  totalLedgerLines: number;
  matchedGroupsCount: number;
  exactMatchesCount: number;
  discrepancyMatchesCount: number;
  fuzzyMatchesCount: number;
  splitPaymentMatchesCount: number;
  autoWrittenOffCount: number;
  autoWrittenOffCents: number;
  missingInLedgerCount: number;
  unappliedCreditsCount: number;
  paymentsInTransitCount: number;
  duplicateChargesCount: number;
  cutoffExplainedPaymentsCount: number;
}

export interface ReconciliationResult {
  vendorName: string;
  currency: string;
  statementCutoffDate: string;
  detectedLedgerFormat: LedgerSourceFormat;
  appliedRule?: VendorRule;
  matches: MatchGroup[];
  unmatched: UnmatchedItem[];
  balanceProof: BalanceProof;
  summary: ReconciliationSummary;
  warnings: string[];
}

export type CsvExportTarget = "XERO" | "QUICKBOOKS_ONLINE" | "TALLY";

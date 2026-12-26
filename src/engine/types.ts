export type StatementLineType = "INVOICE" | "CREDIT_NOTE" | "PAYMENT";

export type LedgerSourceFormat =
  | "XERO"
  | "QUICKBOOKS_ONLINE"
  | "TALLY"
  | "ZOHO_BOOKS"
  | "NETSUITE"
  | "GENERIC_CSV";

export type MatchPass =
  | "PASS_0_MANUAL"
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
  | "POST_CUTOFF_PAYMENT"
  | "PAYMENT_REVERSAL"
  | "DUPLICATE_SUPPLIER_CHARGE"
  | "UNRECORDED_STATEMENT_PAYMENT"
  | "LEDGER_ONLY_INVOICE"
  | "LEDGER_ONLY_CREDIT";

export type SourceVerificationStatus =
  | "VERIFIED"
  | "MISMATCH"
  | "NO_SOURCE_CLOSING"
  | "INCOMPLETE"
  | "EDITED_AFTER_EXTRACTION"
  | "USER_ASSERTED";

export type CutoffProvenance = "USER_CONFIRMED" | "EXTRACTED" | "PROVISIONAL";

export interface SourceVerification {
  status: SourceVerificationStatus;
  sourceClosingVerified: boolean;
  importId?: string;
  openingBalanceCents: number;
  extractedClosingBalanceCents?: number;
  computedClosingBalanceCents: number;
  discrepancyCents: number;
  notes?: string;
}

export interface SupplierStatementLine {
  id: string;
  date: string; // YYYY-MM-DD
  invalidDate?: boolean;
  reference: string;
  normalizedRef: string;
  type: StatementLineType;
  /** Always non-negative integer cents magnitude */
  amountCents: number;
  /**
   * Signed effect on AP balance owed to supplier:
   * +amountCents for INVOICE (or payment reversal), -amountCents for CREDIT_NOTE or PAYMENT
   */
  payableDeltaCents: number;
  isReversal?: boolean;
  debitCents?: number;
  creditCents?: number;
  currency: string;
  description?: string;
  fxRate?: string;
}

export interface ApLedgerLine {
  id: string;
  date: string; // YYYY-MM-DD
  invalidDate?: boolean;
  reference: string;
  normalizedRef: string;
  type: StatementLineType;
  /** Always non-negative integer cents magnitude */
  amountCents: number;
  /**
   * Signed effect on AP balance owed to supplier:
   * +amountCents for INVOICE (Bill) or payment reversal, -amountCents for CREDIT_NOTE or PAYMENT
   */
  payableDeltaCents: number;
  isReversal?: boolean;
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

export type ReconciliationOverrideKind =
  | "MANUAL_MATCH"
  | "APPROVE_VARIANCE"
  | "EXCLUDE_ITEM"
  | "APPROVE_BILL"
  | "APPROVE_CREDIT";

export interface ReconciliationOverride {
  id: string;
  kind: ReconciliationOverrideKind;
  /** For MANUAL_MATCH / APPROVE_VARIANCE */
  statementLineIds?: string[];
  ledgerLineIds?: string[];
  /** Stable match fingerprint for APPROVE_VARIANCE */
  matchKey?: string;
  expectedVarianceCents?: number;
  currency?: string;
  /** For EXCLUDE_ITEM / APPROVE_BILL / APPROVE_CREDIT */
  side?: "STATEMENT" | "LEDGER";
  lineId?: string;
  reason?: "PRIOR_PERIOD_BF" | "DISPUTED_DUPLICATE" | "OTHER";
  /** GL account & tax code for posting-authorized items */
  account?: string;
  taxCode?: string;
  note: string;
  createdAt: string;
  /** Soft-reversal linkage (append-only audit invariant) */
  reversedAt?: string;
  reversedByEventId?: string;
}

export interface AuditEvent {
  id: string;
  sessionId: string;
  revision: number;
  actor: string;
  channel: "AGENT_CONFIRMED" | "REST_API" | "LEGACY_CHAT" | "SYSTEM";
  action: string;
  affectedLineIds: string[];
  beforeCents?: number;
  afterCents?: number;
  account?: string;
  policyId?: string;
  note: string;
  reversedEventId?: string;
  createdAt: string;
}

export type PendingActionPayloadValue = string | number | boolean | string[] | null | undefined;

export interface PendingAction {
  actionId: string;
  workspaceId: string;
  sessionId: string;
  expectedRevision: number;
  actionType:
    | "MANUAL_MATCH"
    | "APPROVE_VARIANCE"
    | "EXCLUDE_ITEM"
    | "APPROVE_BILL"
    | "APPROVE_CREDIT"
    | "SAVE_VENDOR_RULE"
    | "UNDO_OVERRIDE"
    | "CREATE_DISPUTE_PACKET";
  payload: Record<string, PendingActionPayloadValue>;
  payloadHash: string;
  previewSummary: string;
  proposedBy: "AGENT" | "USER";
  expiresAt: number;
  status: "PENDING" | "CONFIRMED" | "CANCELLED";
  createdAt: string;
}

export interface MatchGroup {
  id: string;
  matchKey: string;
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
  approvedByOverride?: {
    overrideId: string;
    account: string;
    taxCode?: string;
    note: string;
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
  excludedByOverride?: {
    overrideId: string;
    reason: "PRIOR_PERIOD_BF" | "DISPUTED_DUPLICATE" | "OTHER";
    note: string;
  };
  approvedForPosting?: {
    overrideId: string;
    account: string;
    taxCode?: string;
    note: string;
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
  /** Active unmatched MISSING_IN_LEDGER invoices (+cents) */
  missingInvoicesCents: number;
  /** Active unmatched DUPLICATE_SUPPLIER_CHARGE (+cents) */
  duplicateChargesCents: number;
  /** Active unmatched UNAPPLIED_CREDIT_NOTE (+cents magnitude; subtracted in equation) */
  unappliedCreditsCents: number;
  /** Active unmatched PAYMENT_IN_TRANSIT (+cents magnitude; added to ledger-to-statement bridge) */
  paymentsInTransitCents: number;
  /** Sum of (statementNetCents - ledgerNetCents) across all matched groups */
  amountVariancesCents: number;
  /** Signed sum of gapContributionCents for EXCLUDE_ITEM overrides (counted once!) */
  excludedItemsCents: number;
  /** Any remaining active unmatched items + opening balance delta so equation holds universally */
  otherAdjustmentsCents: number;
  /** Reconstructed Statement Closing Balance */
  reconstructedStatementClosingCents: number;
  /** Reconstructed Gap (Statement Closing - Ledger Closing) */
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
  manualMatchesCount: number;
  exactMatchesCount: number;
  discrepancyMatchesCount: number;
  fuzzyMatchesCount: number;
  splitPaymentMatchesCount: number;
  autoWrittenOffCount: number;
  autoWrittenOffCents: number;
  approvedVariancesCount: number;
  excludedItemsCount: number;
  postCutoffItemsCount: number;
  excludedVendorLinesCount: number;
  missingInLedgerCount: number;
  unappliedCreditsCount: number;
  paymentsInTransitCount: number;
  ledgerOnlyInvoicesCount: number;
  ledgerOnlyCreditsCount: number;
  duplicateChargesCount: number;
  cutoffExplainedPaymentsCount: number;
  unresolvedExceptionsCount: number;
  readyForSignOff: boolean;
}

export interface ReconciliationResult {
  vendorName: string;
  currency: string;
  statementCutoffDate: string;
  cutoffProvenance: CutoffProvenance;
  detectedLedgerFormat: LedgerSourceFormat;
  sourceVerification?: SourceVerification;
  appliedRule?: VendorRule;
  overrides: ReconciliationOverride[];
  matches: MatchGroup[];
  unmatched: UnmatchedItem[];
  postCutoffItems: ApLedgerLine[];
  excludedVendorLines: ApLedgerLine[];
  balanceProof: BalanceProof;
  summary: ReconciliationSummary;
  warnings: string[];
}

export type CsvExportTarget = "XERO" | "QUICKBOOKS_ONLINE" | "TALLY" | "NETSUITE";
export type CsvExportMode = "POSTING" | "REVIEW";

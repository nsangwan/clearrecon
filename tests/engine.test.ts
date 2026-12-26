import { describe, expect, it } from "vitest";
import {
  DEMO_CURRENCY,
  DEMO_CUTOFF_DATE,
  DEMO_STATEMENT_CSV,
  DEMO_VENDOR_NAME,
  DEMO_XERO_LEDGER_CSV,
} from "../src/engine/demo";
import { formatCents, formatPlainDecimal, parseMoneyToCents, parseMoneyWithDrCr } from "../src/engine/money";
import {
  damerauLevenshtein,
  daysBetween,
  isFuzzyRefMatch,
  normalizeDate,
  normalizeInvoiceRef,
} from "../src/engine/normalize";
import { detectLedgerFormat, parseLedgerCsv, parseStatementCsv } from "../src/engine/parsers";
import { exportAccountingCsv, reconcileStatementVsLedger } from "../src/engine/reconcile";

describe("Integer-Cent Money Arithmetic (Zero IEEE-754 Drift)", () => {
  it("parses classic IEEE-754 float trap decimals (19.99, 18.99, 412.50) into exact integer cents", () => {
    expect(parseMoneyToCents("19.99")).toBe(1999);
    expect(parseMoneyToCents(19.99)).toBe(1999);
    expect(parseMoneyToCents("18.99")).toBe(1899);
    expect(parseMoneyToCents("$1,487.50")).toBe(148750);
    expect(parseMoneyToCents("0.01")).toBe(1);
  });

  it("handles accounting parentheses, negative signs, European commas, and Indian lakh separators", () => {
    expect(parseMoneyToCents("($195.00)")).toBe(-19500);
    expect(parseMoneyToCents("(1,250.75)")).toBe(-125075);
    expect(parseMoneyToCents("-£130.00")).toBe(-13000);
    expect(parseMoneyToCents("1.234,56")).toBe(123456);
    expect(parseMoneyToCents("12,50")).toBe(1250);
    expect(parseMoneyToCents("₹1,23,456.78")).toBe(12345678);
  });

  it("parses Tally Dr/Cr suffixes and sub-cent 3rd-decimal rounding deterministically", () => {
    expect(parseMoneyWithDrCr("1,250.00 Cr")).toEqual({ cents: 125000, drCr: "CR" });
    expect(parseMoneyWithDrCr("720.00 Dr.")).toEqual({ cents: 72000, drCr: "DR" });
    expect(parseMoneyToCents("10.005")).toBe(1001);
    expect(parseMoneyToCents("10.004")).toBe(1000);
  });

  it("formats integer cents cleanly with currency symbols and plain CSV decimals", () => {
    expect(formatCents(258250, "USD")).toBe("$2,582.50");
    expect(formatCents(-19500, "GBP")).toBe("-£195.00");
    expect(formatPlainDecimal(-1250)).toBe("-12.50");
  });
});

describe("Invoice Reference & Date Normalization", () => {
  it("normalizes INV-00842, Bill #00842, and 842 to identical canonical key 842", () => {
    expect(normalizeInvoiceRef("INV-00842")).toBe("842");
    expect(normalizeInvoiceRef("842")).toBe("842");
    expect(normalizeInvoiceRef("Bill # 00842")).toBe("842");
    expect(normalizeInvoiceRef("DHL-00912-A")).toBe("DHL912A");
  });

  it("computes Damerau-Levenshtein distance 1 for adjacent digit transpositions (891 <-> 819)", () => {
    expect(damerauLevenshtein("891", "819")).toBe(1);
    expect(isFuzzyRefMatch("891", "819")).toBe(true);
    expect(isFuzzyRefMatch("1048", "1084")).toBe(true);
    expect(isFuzzyRefMatch("842", "999")).toBe(false);
  });

  it("normalizes ISO, Tally DD-MMM-YYYY, and US MMM DD, YYYY dates and computes exact day deltas", () => {
    expect(normalizeDate("03 Nov 2026")).toBe("2026-11-03");
    expect(normalizeDate("5-Nov-2026", true)).toBe("2026-11-05");
    expect(normalizeDate("Nov 24, 2026")).toBe("2026-11-24");
    expect(daysBetween("2026-11-21", "2026-11-23")).toBe(2);
  });
});

describe("Deterministic Auto-Detect Parsers for All 5 ERP CSV Formats", () => {
  it("auto-detects and parses Xero Payable CSV (*ContactName, *InvoiceNumber, ACCPAY/ACCPAYPAYMENT)", () => {
    const parsed = parseLedgerCsv(DEMO_XERO_LEDGER_CSV);
    expect(parsed.format).toBe("XERO");
    expect(parsed.lines.length).toBe(9);
    expect(parsed.lines[0].normalizedRef).toBe("842");
    expect(parsed.lines[0].payableDeltaCents).toBe(125000);
    expect(parsed.lines[3].type).toBe("PAYMENT");
    expect(parsed.lines[3].payableDeltaCents).toBe(-68000);
  });

  it("auto-detects and parses QuickBooks Online Vendor Transaction CSV", () => {
    const qboCsv = `Date,Transaction Type,Num,Vendor,Memo/Description,Amount,Open Balance
11/03/2026,Bill,INV-00842,DHL Express,Air freight,1250.00,1250.00
11/10/2026,Vendor Credit,CN-0044,DHL Express,Damaged box,-195.00,-195.00
11/15/2026,Bill Payment (Check),CHK-401,DHL Express,November check run,-1055.00,0.00`;

    const parsed = parseLedgerCsv(qboCsv);
    expect(parsed.format).toBe("QUICKBOOKS_ONLINE");
    expect(parsed.lines).toHaveLength(3);
    expect(parsed.lines[0].type).toBe("INVOICE");
    expect(parsed.lines[1].type).toBe("CREDIT_NOTE");
    expect(parsed.lines[1].payableDeltaCents).toBe(-19500);
    expect(parsed.lines[2].type).toBe("PAYMENT");
    expect(parsed.lines[2].payableDeltaCents).toBe(-105500);
  });

  it("auto-detects and parses TallyPrime Sundry Creditor CSV (Purchase Cr = +Invoice, Payment/Debit Note Dr = -Payable)", () => {
    const tallyCsv = `Date,Particulars,Vch Type,Vch No.,Debit,Credit
3-Nov-2026,Purchase Account,Purchase,INV-00842,,1250.00
12-Nov-2026,Purchase Return,Debit Note,DN-0044,195.00,
18-Nov-2026,HDFC Bank,Payment,PMT-901,1055.00,`;

    const parsed = parseLedgerCsv(tallyCsv, undefined, "INR");
    expect(parsed.format).toBe("TALLY");
    expect(parsed.lines).toHaveLength(3);
    expect(parsed.lines[0].type).toBe("INVOICE");
    expect(parsed.lines[0].payableDeltaCents).toBe(125000);
    expect(parsed.lines[1].type).toBe("CREDIT_NOTE");
    expect(parsed.lines[1].payableDeltaCents).toBe(-19500);
    expect(parsed.lines[2].type).toBe("PAYMENT");
    expect(parsed.lines[2].payableDeltaCents).toBe(-105500);
  });

  it("auto-detects and parses Zoho Books Vendor Bills & Credits CSV", () => {
    const zohoCsv = `Bill Date,Bill Number,Vendor Name,Entity Type,Bill Status,Currency Code,Total,BCY Total
2026-11-04,INV-7710,Zoho Logistics,Bill,Open,USD,890.00,890.00
2026-11-09,CN-7712,Zoho Logistics,Vendor Credit,Open,USD,90.00,90.00`;

    const parsed = parseLedgerCsv(zohoCsv);
    expect(parsed.format).toBe("ZOHO_BOOKS");
    expect(parsed.lines).toHaveLength(2);
    expect(parsed.lines[0].payableDeltaCents).toBe(89000);
    expect(parsed.lines[1].type).toBe("CREDIT_NOTE");
    expect(parsed.lines[1].payableDeltaCents).toBe(-9000);
  });

  it("auto-detects and parses Generic TSV pasted directly from Google Sheets while skipping Total rows", () => {
    const sheetsTsv = [
      "Date\tReference\tType\tAmount\tDescription",
      "2026-11-01\tOpening Balance\t\t0.00\tBrought forward",
      "2026-11-05\tINV-501\tINVOICE\t320.00\tMonthly SaaS seats",
      "2026-11-20\tPMT-501\tPAYMENT\t-320.00\tACH payment",
      "Total\t\t\t0.00\t",
    ].join("\n");

    const parsed = parseLedgerCsv(sheetsTsv);
    expect(parsed.format).toBe("GENERIC_CSV");
    expect(parsed.lines).toHaveLength(2);
    expect(detectLedgerFormat(["Date", "Reference", "Amount"], [])).toBe("GENERIC_CSV");
  });
});

describe("5-Pass Deterministic Matcher & Penny-Exact Balance Proof", () => {
  it("executes all 5 passes on the realistic DHL vs Xero demo and proves the $2,582.50 gap to 0 unexplained cents", () => {
    const stmt = parseStatementCsv(DEMO_STATEMENT_CSV, DEMO_CURRENCY);
    const led = parseLedgerCsv(DEMO_XERO_LEDGER_CSV, undefined, DEMO_CURRENCY);

    const res = reconcileStatementVsLedger({
      vendorName: DEMO_VENDOR_NAME,
      currency: DEMO_CURRENCY,
      statementCutoffDate: DEMO_CUTOFF_DATE,
      detectedLedgerFormat: led.format,
      statementLines: stmt.lines,
      ledgerLines: led.lines,
    });

    expect(res.summary.exactMatchesCount).toBe(4); // 842, 851, 854, 870
    expect(res.summary.discrepancyMatchesCount).toBe(1); // PMT-9904 ($12.50 wire fee)
    expect(res.summary.fuzzyMatchesCount).toBe(1); // INV-00891 <-> INV-00819 ($640.00)
    expect(res.summary.splitPaymentMatchesCount).toBe(1); // WIRE-8820 (-$1,130) <-> PAY-851 (-$680) + PAY-854 (-$450)
    expect(res.summary.missingInLedgerCount).toBe(2); // INV-00914 + INV-00918
    expect(res.summary.duplicateChargesCount).toBe(1); // 2nd INV-00842 ($1,250.00)
    expect(res.summary.unappliedCreditsCount).toBe(1); // CN-0044 (-$195.00)
    expect(res.summary.paymentsInTransitCount).toBe(1); // ACH-1130 (-$720.00)

    expect(res.balanceProof.statementClosingCents).toBe(375250);
    expect(res.balanceProof.ledgerClosingCents).toBe(117000);
    expect(res.balanceProof.targetGapCents).toBe(258250);
    expect(res.balanceProof.explainedGapCents).toBe(258250);
    expect(res.balanceProof.unexplainedDiffCents).toBe(0);
    expect(res.balanceProof.isPennyExact).toBe(true);
  });

  it("classifies Pass 2 discrepancies: SHORT_PAID_BANK_FEE, FX_RATE_VARIANCE, TAX_ROUNDING_DIFF, PARTIAL_PAYMENT", () => {
    const stmtCsv = `Date,Ref,Type,Debit,Credit,Currency,Description
2026-11-05,INV-10,INVOICE,1000.00,,USD,Standard service
2026-11-06,INV-20,INVOICE,500.42,,USD,GST rounding item
2026-11-07,INV-30,INVOICE,920.00,,USD,EUR conversion invoice (FX rate 1.08)
2026-11-08,PMT-40,PAYMENT,,600.00,USD,50% installment received`;

    const ledCsv = `Date,Ref,Type,Amount,Currency,Description
2026-11-05,INV-10,INVOICE,985.00,USD,Short paid $15 wire fee
2026-11-06,INV-20,INVOICE,500.00,USD,Base invoice
2026-11-07,INV-30,INVOICE,995.00,USD,USD booked amount
2026-11-08,PMT-40,PAYMENT,-1200.00,USD,Full scheduled payment`;

    const s = parseStatementCsv(stmtCsv);
    const l = parseLedgerCsv(ledCsv);
    const res = reconcileStatementVsLedger({
      vendorName: "MultiVariance Vendor",
      statementLines: s.lines,
      ledgerLines: l.lines,
    });

    const kinds = new Map(
      res.matches.map((m) => [m.statementLines[0].reference, m.discrepancyKind])
    );
    expect(kinds.get("INV-10")).toBe("SHORT_PAID_BANK_FEE");
    expect(kinds.get("INV-20")).toBe("TAX_ROUNDING_DIFF");
    expect(kinds.get("INV-30")).toBe("FX_RATE_VARIANCE");
    expect(kinds.get("PMT-40")).toBe("PARTIAL_PAYMENT");
    expect(res.balanceProof.isPennyExact).toBe(true);
  });

  it("Rejects Pass 3 fuzzy reference match when dates are > 7 days apart", () => {
    const s = parseStatementCsv(
      `Date,Ref,Type,Amount\n2026-11-01,INV-891,INVOICE,640.00`
    );
    const l = parseLedgerCsv(
      `Date,Ref,Type,Amount\n2026-11-18,INV-819,INVOICE,640.00`
    );
    const res = reconcileStatementVsLedger({
      vendorName: "DateWindow Test",
      statementLines: s.lines,
      ledgerLines: l.lines,
    });

    expect(res.summary.fuzzyMatchesCount).toBe(0);
    expect(res.summary.missingInLedgerCount).toBe(1);
    expect(res.balanceProof.isPennyExact).toBe(true);
  });

  it("Matches Pass 4 subset-sum when 1 Ledger batch wire covers 3 or 4 separate Supplier Statement payments", () => {
    const s = parseStatementCsv(`Date,Ref,Type,Credit
2026-11-10,REC-1,PAYMENT,110.25
2026-11-10,REC-2,PAYMENT,220.50
2026-11-11,REC-3,PAYMENT,330.75
2026-11-11,REC-4,PAYMENT,440.00`);
    const l = parseLedgerCsv(`Date,Ref,Type,Amount
2026-11-10,BATCH-WIRE-4,PAYMENT,-1101.50`);

    const res = reconcileStatementVsLedger({
      vendorName: "4-Way Split Vendor",
      statementLines: s.lines,
      ledgerLines: l.lines,
    });

    expect(res.summary.splitPaymentMatchesCount).toBe(1);
    expect(res.matches[0].statementLines).toHaveLength(4);
    expect(res.unmatched).toHaveLength(0);
    expect(res.balanceProof.isPennyExact).toBe(true);
  });

  it("Matches Pass 4C self-settled split payment covering 2 invoices on an Activity Statement vs Open-Bills Ledger", () => {
    const s = parseStatementCsv(`Date,Ref,Type,Debit,Credit
2026-11-02,INV-101,INVOICE,400.00,
2026-11-04,INV-102,INVOICE,600.00,
2026-11-15,PMT-101-102,PAYMENT,,1000.00
2026-11-25,INV-103,INVOICE,550.00,`);
    // Open-Bills Ledger only shows unpaid INV-103
    const l = parseLedgerCsv(`Date,Ref,Type,Amount
2026-11-25,INV-103,INVOICE,550.00`);

    const res = reconcileStatementVsLedger({
      vendorName: "Open Bills Compare",
      statementLines: s.lines,
      ledgerLines: l.lines,
    });

    expect(res.summary.exactMatchesCount).toBe(1);
    expect(res.summary.splitPaymentMatchesCount).toBe(1);
    expect(res.unmatched).toHaveLength(0);
    expect(res.balanceProof.targetGapCents).toBe(0);
    expect(res.balanceProof.isPennyExact).toBe(true);
  });

  it("Maintains penny-exact Balance Proof even when Statement and Ledger have different Opening Balances", () => {
    const s = parseStatementCsv(`Date,Ref,Type,Debit\n2026-11-10,INV-9,INVOICE,300.00`);
    const l = parseLedgerCsv(`Date,Ref,Type,Amount\n2026-11-10,INV-9,INVOICE,300.00`);

    const res = reconcileStatementVsLedger({
      vendorName: "Opening Diff Supplier",
      statementOpeningCents: 50000,
      ledgerOpeningCents: 35000,
      statementLines: s.lines,
      ledgerLines: l.lines,
    });

    expect(res.balanceProof.targetGapCents).toBe(15000);
    expect(res.balanceProof.explainedGapCents).toBe(15000);
    expect(res.balanceProof.isPennyExact).toBe(true);
  });

  it("Exports ready-to-import Missing Bills & Variance CSVs for Xero, QuickBooks Online, and Tally", () => {
    const stmt = parseStatementCsv(DEMO_STATEMENT_CSV, DEMO_CURRENCY);
    const led = parseLedgerCsv(DEMO_XERO_LEDGER_CSV, undefined, DEMO_CURRENCY);
    const res = reconcileStatementVsLedger({
      vendorName: DEMO_VENDOR_NAME,
      currency: DEMO_CURRENCY,
      statementCutoffDate: DEMO_CUTOFF_DATE,
      statementLines: stmt.lines,
      ledgerLines: led.lines,
    });

    const xeroCsv = exportAccountingCsv(res, "XERO");
    expect(xeroCsv).toContain("*ContactName,*InvoiceNumber");
    expect(xeroCsv).toContain("INV-00914");
    expect(xeroCsv).toContain("-195.00");

    const qboCsv = exportAccountingCsv(res, "QUICKBOOKS_ONLINE");
    expect(qboCsv).toContain("BillNo,Vendor,BillDate");
    expect(qboCsv).toContain("PMT-9904-ADJ");

    const tallyCsv = exportAccountingCsv(res, "TALLY");
    expect(tallyCsv).toContain("Voucher Date,Voucher Type");
    expect(tallyCsv).toContain("Debit Note,CN-0044");
  });

  it("classifies 1st unrecorded invoice as MISSING_IN_LEDGER and 2nd identical statement line as DUPLICATE_SUPPLIER_CHARGE", () => {
    const s = parseStatementCsv(`Date,Ref,Type,Debit
2026-11-10,INV-555,INVOICE,750.00
2026-11-12,INV-00555,INVOICE,750.00`);
    const l = parseLedgerCsv(`Date,Ref,Type,Amount\n2026-11-01,INV-100,INVOICE,100.00`);
    const res = reconcileStatementVsLedger({
      vendorName: "Dup Unrecorded Vendor",
      statementLines: s.lines,
      ledgerLines: l.lines,
    });

    expect(res.summary.missingInLedgerCount).toBe(1);
    expect(res.summary.duplicateChargesCount).toBe(1);
    expect(res.balanceProof.isPennyExact).toBe(true);
  });

  it("does NOT flag DUPLICATE_SUPPLIER_CHARGE when AP ledger legitimately contains two matching bills", () => {
    const s = parseStatementCsv(`Date,Ref,Type,Debit
2026-11-10,INV-555,INVOICE,750.00
2026-11-12,INV-555,INVOICE,750.00`);
    const l = parseLedgerCsv(`Date,Ref,Type,Amount
2026-11-10,INV-555,INVOICE,750.00
2026-11-12,INV-555,INVOICE,750.00`);
    const res = reconcileStatementVsLedger({
      vendorName: "Legit Repeat Vendor",
      statementLines: s.lines,
      ledgerLines: l.lines,
    });

    expect(res.summary.exactMatchesCount).toBe(2);
    expect(res.summary.duplicateChargesCount).toBe(0);
    expect(res.balanceProof.isPennyExact).toBe(true);
  });

  it("parses RFC-4180 quoted CSV fields with embedded commas and multi-line report title banners", () => {
    const messyQboExport = `Acme Corp Incorporated
Vendor Balance Detail
As of November 30, 2026

Date,Transaction Type,Num,Vendor,Memo/Description,Amount
11/04/2026,Bill,INV-901,"DHL, Global Express","Freight, ""Fragile"" crate, Zone 4","1,425.50"`;

    const parsed = parseLedgerCsv(messyQboExport);
    expect(parsed.format).toBe("QUICKBOOKS_ONLINE");
    expect(parsed.lines).toHaveLength(1);
    expect(parsed.lines[0].amountCents).toBe(142550);
    expect(parsed.lines[0].description).toContain('Freight, "Fragile" crate');
  });

  it("handles ledger-only invoices and ledger-only credits while preserving 0-cent Balance Proof", () => {
    const s = parseStatementCsv(`Date,Ref,Type,Debit\n2026-11-05,INV-1,INVOICE,200.00`);
    const l = parseLedgerCsv(`Date,Ref,Type,Amount
2026-11-05,INV-1,INVOICE,200.00
2026-11-09,ACC-99,INVOICE,350.00
2026-11-11,CN-LOCAL,CREDIT_NOTE,-50.00`);

    const res = reconcileStatementVsLedger({
      vendorName: "Ledger Extras",
      statementLines: s.lines,
      ledgerLines: l.lines,
    });

    expect(res.unmatched.map((u) => u.kind)).toEqual([
      "LEDGER_ONLY_INVOICE",
      "LEDGER_ONLY_CREDIT",
    ]);
    expect(res.balanceProof.isPennyExact).toBe(true);
  });
});

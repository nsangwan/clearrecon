/**
 * Realistic 1-Click Messy Vendor Statement vs Xero AP Ledger Demo Dataset.
 * Showcases all 5 deterministic passes in 5 seconds:
 * - Pass 1: Exact normalized ref match ("INV-00842" == "842")
 * - Pass 2: $12.50 bank wire fee deduction ("PMT-9904" $1,487.50 on statement vs $1,500.00 in Xero)
 * - Pass 3: Transposed typo ref within ±7 days ("INV-00891" on statement vs "INV-00819" in Xero, $640.00)
 * - Pass 4: 1 bundled remittance ("WIRE-8820" $1,130.00) covering 2 Xero bill payments ($680.00 + $450.00)
 * - Pass 5:
 *    * MISSING_IN_LEDGER ("INV-00914" $485.00 + "INV-00918" $310.00)
 *    * DUPLICATE_SUPPLIER_CHARGE ("INV-00842" $1,250.00 billed a second time on Nov 19!)
 *    * UNAPPLIED_CREDIT_NOTE ("CN-0044" -$195.00 damaged parcel claim credit not entered in Xero)
 *    * PAYMENT_IN_TRANSIT ("ACH-1130" -$720.00 sent Nov 29 in Xero, not yet on DHL Nov 30 statement)
 */

export const DEMO_VENDOR_NAME = "DHL Express Global";
export const DEMO_CURRENCY = "USD";
export const DEMO_CUTOFF_DATE = "2026-11-30";

export const DEMO_STATEMENT_CSV = `Date,Document Ref,Type,Debit,Credit,Currency,Description
2026-11-03,INV-00842,INVOICE,1250.00,,USD,Air FreightImport Batch #42
2026-11-06,INV-00851,INVOICE,680.00,,USD,Customs Brokerage & Duty Advance
2026-11-08,INV-00854,INVOICE,450.00,,USD,Priority Cold-Chain Courier
2026-11-12,WIRE-8820,PAYMENT,,1130.00,USD,Bundled Remittance Received (851 + 854)
2026-11-14,INV-00870,INVOICE,1500.00,,USD,EU-US Pallet Express Shipment
2026-11-18,PMT-9904,PAYMENT,,1487.50,USD,Incoming Wire (Less $12.50 Intermediary Bank Fee)
2026-11-19,INV-00842,INVOICE,1250.00,,USD,Air FreightImport Batch #42 (Re-billed)
2026-11-21,INV-00891,INVOICE,640.00,,USD,Regional Hub Express Surcharge
2026-11-24,CN-0044,CREDIT_NOTE,,195.00,USD,Credit Memo — Damaged Carton Claim #DC-19
2026-11-26,INV-00914,INVOICE,485.00,,USD,Fuel & Peak Season Surcharge Nov Wk4
2026-11-28,INV-00918,INVOICE,310.00,,USD,Saturday Bonded Warehouse Handling`;

export const DEMO_XERO_LEDGER_CSV = `*ContactName,*InvoiceNumber,*InvoiceDate,*DueDate,Type,Total,Currency,Description
DHL Express Global,842,2026-11-03,2026-12-03,ACCPAY,1250.00,USD,Air freight batch 42
DHL Express Global,INV-00851,2026-11-06,2026-12-06,ACCPAY,680.00,USD,Customs brokerage
DHL Express Global,854,2026-11-08,2026-12-08,ACCPAY,450.00,USD,Cold-chain courier
DHL Express Global,PAY-851,2026-11-11,2026-11-11,ACCPAYPAYMENT,-680.00,USD,Batch payment alloc INV-00851
DHL Express Global,PAY-854,2026-11-11,2026-11-11,ACCPAYPAYMENT,-450.00,USD,Batch payment alloc INV-00854
DHL Express Global,INV-00870,2026-11-14,2026-12-14,ACCPAY,1500.00,USD,EU-US pallet express
DHL Express Global,PMT-9904,2026-11-17,2026-11-17,ACCPAYPAYMENT,-1500.00,USD,Full wire sent for INV-00870
DHL Express Global,INV-00819,2026-11-23,2026-12-23,ACCPAY,640.00,USD,Keyed from paper invoice (transposed 891->819)
DHL Express Global,ACH-1130,2026-11-29,2026-11-29,ACCPAYPAYMENT,-720.00,USD,Month-end ACH payment run`;

export const DEMO_TALLY_LEDGER_CSV = `Date,Particulars,Vch Type,Vch No.,Debit,Credit
3-Nov-2026,Purchase Import Freight,Purchase,842,,1250.00
6-Nov-2026,Customs Duty & Brokerage,Purchase,INV-00851,,680.00
8-Nov-2026,Cold-Chain Courier Account,Purchase,854,,450.00
11-Nov-2026,HDFC Bank NEFT Split 1,Payment,PAY-851,680.00,
11-Nov-2026,HDFC Bank NEFT Split 2,Payment,PAY-854,450.00,
14-Nov-2026,EU-US Pallet Freight,Purchase,INV-00870,,1500.00
17-Nov-2026,SWIFT Outward Remittance,Payment,PMT-9904,1500.00,
23-Nov-2026,Regional Hub Freight (Typo 891->819),Purchase,INV-00819,,640.00
29-Nov-2026,Month-End RTGS Run,Payment,ACH-1130,720.00,`;

export const DEMO_QBO_LEDGER_CSV = `Date,Transaction Type,Num,Vendor,Memo/Description,Amount,Open Balance
11/03/2026,Bill,842,DHL Express Global,Air freight batch 42,1250.00,1250.00
11/06/2026,Bill,INV-00851,DHL Express Global,Customs brokerage,680.00,0.00
11/08/2026,Bill,854,DHL Express Global,Cold-chain courier,450.00,0.00
11/11/2026,Bill Payment (Check),PAY-851,DHL Express Global,Batch payment alloc INV-00851,-680.00,0.00
11/11/2026,Bill Payment (Check),PAY-854,DHL Express Global,Batch payment alloc INV-00854,-450.00,0.00
11/14/2026,Bill,INV-00870,DHL Express Global,EU-US pallet express,1500.00,0.00
11/17/2026,Bill Payment (Check),PMT-9904,DHL Express Global,Full wire sent for INV-00870,-1500.00,0.00
11/23/2026,Bill,INV-00819,DHL Express Global,Keyed from paper invoice (transposed 891->819),640.00,640.00
11/29/2026,Bill Payment (Check),ACH-1130,DHL Express Global,Month-end ACH payment run,-720.00,0.00`;

export const DEMO_RAW_UNSTRUCTURED_STATEMENT_TEXT = `STATEMENT OF ACCOUNT — DHL EXPRESS GLOBAL
Account: ACME-IMPORTS-4491 | Currency: USD | Statement Cutoff: 30 Nov 2026
Opening Balance: $0.00

03 Nov 2026   INV-00842   Invoice        Air FreightImport Batch #42                 $1,250.00 DR
06 Nov 2026   INV-00851   Invoice        Customs Brokerage & Duty Advance              $680.00 DR
08 Nov 2026   INV-00854   Invoice        Priority Cold-Chain Courier                   $450.00 DR
12 Nov 2026   WIRE-8820   Payment        Bundled Remittance Received (851 + 854)    -$1,130.00 CR
14 Nov 2026   INV-00870   Invoice        EU-US Pallet Express Shipment               $1,500.00 DR
18 Nov 2026   PMT-9904    Payment        Incoming Wire (Less $12.50 Bank Fee)       -$1,487.50 CR
19 Nov 2026   INV-00842   Invoice        Air FreightImport Batch #42 (Re-billed)     $1,250.00 DR
21 Nov 2026   INV-00891   Invoice        Regional Hub Express Surcharge                $640.00 DR
24 Nov 2026   CN-0044     Credit Note    Damaged Carton Claim #DC-19                  -$195.00 CR
26 Nov 2026   INV-00914   Invoice        Fuel & Peak Season Surcharge Nov Wk4          $485.00 DR
28 Nov 2026   INV-00918   Invoice        Saturday Bonded Warehouse Handling            $310.00 DR

Closing Balance Due: $3,752.50`;

export const DEMO_ZOHO_LEDGER_CSV = `Bill Date,Bill Number,Entity Type,Vendor Name,BCY Total,Currency
2026-11-03,842,Bill,DHL Express Global,1250.00,USD
2026-11-06,INV-00851,Bill,DHL Express Global,680.00,USD
2026-11-08,INV-00854,Bill,DHL Express Global,450.00,USD
2026-11-11,WIRE-8820,Payment,DHL Express Global,-1130.00,USD
2026-11-14,INV-00870,Bill,DHL Express Global,1500.00,USD
2026-11-17,PMT-9904,Payment,DHL Express Global,-1500.00,USD
2026-11-23,INV-00819,Bill,DHL Express Global,640.00,USD
2026-11-29,ACH-1130,Payment,DHL Express Global,-720.00,USD`;

export const DEMO_INR_STATEMENT_CSV = DEMO_STATEMENT_CSV.replaceAll(",USD,", ",INR,")
  .replace("$12.50", "₹12.50");

export const DEMO_LEDGERS = {
  tally: { format: "TALLY", csv: DEMO_TALLY_LEDGER_CSV, label: "TallyPrime Dr/Cr" },
  xero: { format: "XERO", csv: DEMO_XERO_LEDGER_CSV, label: "Xero ACCPAY" },
  qbo: { format: "QUICKBOOKS_ONLINE", csv: DEMO_QBO_LEDGER_CSV, label: "QuickBooks AP" },
  zoho: { format: "ZOHO_BOOKS", csv: DEMO_ZOHO_LEDGER_CSV, label: "Zoho Books" },
};

export function sampleFlag(value: unknown): boolean {
  return value === true || value === 1 || value === "true" || value === "1" || value === "yes";
}

// A one-sided reconciliation can also consist entirely of sample data.
export function isSampleInput(input: {
  isSample?: unknown;
  is_sample?: unknown;
  statementLines?: unknown;
  ledgerLines?: unknown;
  statementCsv?: unknown;
  statementRawText?: unknown;
  ledgerCsv?: unknown;
}): boolean {
  if (sampleFlag(input.isSample ?? input.is_sample)) return true;
  if (Array.isArray(input.statementLines) && input.statementLines.length) return false;
  if (Array.isArray(input.ledgerLines) && input.ledgerLines.length) return false;
  const normalize = (value: unknown) =>
    typeof value === "string" ? value.trim().replaceAll("\r\n", "\n") : "";
  const statement = normalize(input.statementCsv) || normalize(input.statementRawText);
  const ledger = normalize(input.ledgerCsv);
  if (!statement && !ledger) return false;
  return (
    (!statement || [DEMO_STATEMENT_CSV, DEMO_INR_STATEMENT_CSV, DEMO_RAW_UNSTRUCTURED_STATEMENT_TEXT].includes(statement)) &&
    (!ledger || Object.values(DEMO_LEDGERS).some(({ csv }) => csv === ledger))
  );
}

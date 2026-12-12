# ClearRecon

**Deterministic Penny-Exact Supplier Statement & Accounts Payable Reconciliation Workbench + Companion Google Sheets Add-on**

Live Production App: **https://clearrecon.nitin-sngwn.workers.dev**

ClearRecon helps SMB bookkeepers, CA/accounting practices, and AP teams reconcile messy vendor PDF, OCR, email, and CSV statements against **Xero**, **QuickBooks Online**, **TallyPrime**, **Zoho Books**, and **Google Sheets** ledgers in seconds—with 100% integer-cent arithmetic and zero floating-point drift.

---

## Core Capabilities

### 1. 100% Deterministic 5-Pass Penny-Exact Engine (`src/engine/`)
- **Zero IEEE-754 Drift:** Every amount is parsed via string-integer splitting into exact integer cents (`parseMoneyToCents`), handling `$`, `£`, `€`, `₹`, accounting parentheses `($195.00)`, European decimal commas, and Tally `Cr`/`Dr` polarity.
- **Auto-Detect ERP CSV/TSV Parsers:** Automatically detects and normalizes **Xero**, **QuickBooks Online**, **Tally**, **Zoho Books**, and **Generic CSV / Google Sheets** exports.
- **5-Pass Matcher:**
  1. **Pass 1 (`PASS_1_EXACT`):** Canonical normalized document reference (`INV-00842` == `842`) + exact integer-cent amount.
  2. **Pass 2 (`PASS_2_REF_DISCREPANCY`):** Normalized reference match with variance classification (`SHORT_PAID_BANK_FEE`, `FX_RATE_VARIANCE`, `TAX_ROUNDING_DIFF`, `PARTIAL_PAYMENT`).
  3. **Pass 3 (`PASS_3_FUZZY_REF_DATE`):** Exact penny amount within `±7 days` + Damerau-Levenshtein transposition/typo reference match (`INV-00891` ↔ `INV-00819`).
  4. **Pass 4 (`PASS_4_SUBSET_SUM_SPLIT`):** Bounded exact integer subset-sum matching 1 bundled remittance/bill against 2–4 split ledger or statement items.
  5. **Pass 5 (Unmatched Exceptions):** Deterministically classifies `MISSING_IN_LEDGER`, `DUPLICATE_SUPPLIER_CHARGE`, `UNAPPLIED_CREDIT_NOTE`, and `PAYMENT_IN_TRANSIT`.
- **Penny-Exact Balance Proof:** Verifies to `0` unexplained cents on every run:
  ```text
  Missing Invoices + Duplicate Charges - Unapplied Credits + Payments in Transit + Amount Variances
    == Statement Closing Balance - Ledger Closing Balance
  ```

### 2. AI Statement Extractor + SQLite Durable Object Memory (`src/ai/`, `src/do/`)
- **Unstructured Statement Extractor (`POST /api/v1/extract-statement`):** Extracts typed lines from raw PDF text, OCR dumps, or vendor emails via Cloudflare Workers AI (`@cf/meta/llama-3.3-70b-instruct-fp8-fast`) with deterministic regex/tabular fallback and balance-equation verification (`Opening + Net Lines == Closing`).
- **Exception Co-Pilot & Learned Vendor Rules (`POST /api/v1/chat`):** Per-workspace `ReconWorkspaceDO` (SQLite Durable Object) persists natural-language vendor tolerance rules (e.g. *"For vendor DHL, auto-write-off wire fee variances under $15 to Bank Charges and ignore payments dated within 3 days of statement cutoff"*), enforces hard monthly AI token caps, and immediately re-runs deterministic reconciliation.
- **Viral Shareable Supplier Dispute & Copy-Request Packets (`POST /api/v1/disputes` → `GET /dispute/:shareToken`):** Generates a read-only branded packet asking the vendor's AR desk for missing invoice PDFs and flagging duplicate charges, complete with 1-click supplier response logging and ERP adjustment CSV exports (`XERO`, `QUICKBOOKS_ONLINE`, `TALLY`).
- **Zero-Friction Free 1st Statement + Billing Webhooks:** Instant demo + 1st custom vendor statement free; Polar.sh (`/api/webhooks/polar`) and Dodo Payments (`/api/webhooks/dodo`) Web Crypto HMAC-SHA256 webhook handlers unlock Pro ($49/mo).

### 3. Companion Google Sheets Add-on (`google-sheets-addon/`)
- Full Google Apps Script V8 bundle (`appsscript.json`, `Code.gs`, `Sidebar.html`) using least-privilege `spreadsheets.currentonly` scope to reconcile highlighted Sheets tabs, write color-coded match statuses back to rows, and build a `ClearRecon — Missing & Disputed` audit sheet.

---

## Development, Testing & Deployment

```bash
npm install
npx wrangler types
npm test
npm run build
npx wrangler deploy
```

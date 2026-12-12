# ClearRecon — Google Sheets Add-on (`google-sheets-addon/`)

Production-ready Google Workspace Marketplace / Google Apps Script companion package connecting Google Sheets AP Ledger workbooks directly to `https://clearrecon.nitin-sngwn.workers.dev`.

## Files Included

- `appsscript.json` — Least-privilege Apps Script V8 manifest (`spreadsheets.currentonly`, `script.container.ui`, `script.external_request`, strict `urlFetchWhitelist`).
- `Code.gs` — Reads highlighted cells or active AP Ledger sheets, posts to `/api/v1/reconcile`, writes color-coded match/variance columns back onto the Ledger tab, generates a dedicated `ClearRecon — Missing & Disputed` worksheet tab with the penny-exact Balance Proof, creates shareable `/dispute/:shareToken` supplier links, and steers learned vendor rules via `/api/v1/chat`.
- `Sidebar.html` — Bookkeeper sidebar with local `.csv`/`.txt` statement upload, raw PDF/email extraction toggle, 1-click DHL vs Xero Sheet demo generator, and vendor rule co-pilot.

## Deployment via `clasp` or Apps Script Editor

1. Install `@google/clasp` or open any Google Sheet and click **Extensions → Apps Script**.
2. Enable **Show "appsscript.json" manifest file in editor** under Project Settings.
3. Paste `appsscript.json`, `Code.gs`, and `Sidebar.html` into the project and save.
4. Reload the Google Sheet and open **Extensions → ClearRecon — AP & Supplier Statement Reconciliation → Open AP Statement Reconciliation Sidebar**.

## Google Workspace Marketplace Listing URLs

- **Application Homepage:** `https://clearrecon.nitin-sngwn.workers.dev/sheets-addon`
- **Privacy Policy:** `https://clearrecon.nitin-sngwn.workers.dev/privacy`
- **Terms of Service:** `https://clearrecon.nitin-sngwn.workers.dev/terms`
- **Support Page:** `https://clearrecon.nitin-sngwn.workers.dev/support`

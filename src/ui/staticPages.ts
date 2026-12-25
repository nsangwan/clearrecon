import { retentionNotice } from "./retention";
import { CLEARRECON_CANONICAL_ORIGIN } from "../distribution";

function escapeAttr(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function layoutShell(title: string, subtitle: string, bodyHtml: string, path = "/"): string {
  const canonicalUrl = `${CLEARRECON_CANONICAL_ORIGIN}${path}`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title} | ClearRecon</title>
  <meta name="description" content="${escapeAttr(subtitle)}">
  <link rel="canonical" href="${escapeAttr(canonicalUrl)}">
  <meta property="og:type" content="website">
  <meta property="og:site_name" content="ClearRecon">
  <meta property="og:title" content="${escapeAttr(title)} | ClearRecon">
  <meta property="og:description" content="${escapeAttr(subtitle)}">
  <meta property="og:url" content="${escapeAttr(canonicalUrl)}">
  <style>
    :root {
      --bg: #f8fafc;
      --surface: #ffffff;
      --border: #cbd5e1;
      --ink: #0f172a;
      --muted: #475569;
      --accent: #1d4ed8;
      --mono: ui-monospace, "SFMono-Regular", Menlo, Consolas, monospace;
      --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, sans-serif;
    }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: var(--sans); background: var(--bg); color: var(--ink); line-height: 1.6; }
    header { background: #0f172a; color: #f8fafc; padding: 0.95rem 1.25rem; }
    .nav-wrap { max-inline-size: 960px; margin-inline: auto; display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 1rem; }
    header a { color: #e2e8f0; text-decoration: none; font-size: 0.88rem; }
    header a:hover { color: #ffffff; }
    main { max-inline-size: 960px; margin-inline: auto; padding: 2rem 1.25rem 3rem; }
    .doc-card { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 1.75rem; }
    h1 { margin: 0 0 0.35rem; font-size: 1.55rem; }
    .lead { margin: 0 0 1.5rem; color: var(--muted); font-size: 0.96rem; }
    h2 { font-size: 1.12rem; margin: 1.5rem 0 0.5rem; }
    pre { background: #0f172a; color: #e2e8f0; padding: 0.95rem 1.1rem; border-radius: 8px; overflow-x: auto; font-family: var(--mono); font-size: 0.82rem; }
    code { font-family: var(--mono); font-size: 0.85em; background: #f1f5f9; padding: 0.12rem 0.35rem; border-radius: 4px; }
    pre code { background: transparent; padding: 0; }
    .cta-btn { display: inline-block; background: var(--accent); color: #ffffff; text-decoration: none; font-weight: 600; padding: 0.65rem 1.05rem; border-radius: 8px; font-size: 0.9rem; }
    footer { max-inline-size: 960px; margin-inline: auto; padding: 1.25rem; color: var(--muted); font-size: 0.82rem; border-block-start: 1px solid var(--border); display: flex; justify-content: space-between; flex-wrap: wrap; gap: 0.75rem; }
  </style>
</head>
<body>
  <header>
    <div class="nav-wrap">
      <a href="/" style="font-weight:700; font-size:1.05rem; color:#ffffff;">ClearRecon Reconciliation Tool</a>
      <nav style="display:flex; gap:1rem; flex-wrap:wrap;" aria-label="Secondary page navigation">
        <a href="/">5-Pass Reconciliation Tool</a>
        <a href="/tally-vendor-reconciliation">TallyPrime</a>
        <a href="/xero-supplier-statement-reconciliation">Xero</a>
        <a href="/quickbooks-ap-reconciliation">QuickBooks</a>
        <a href="/google-sheets-addon">Google Sheets</a>
        <a href="/pricing">Pricing ($19 pack / $49/mo Pro)</a>
      </nav>
    </div>
  </header>
  <main>
    <article class="doc-card">
      <h1>${title}</h1>
      <p class="lead">${subtitle}</p>
      ${bodyHtml}
    </article>
  </main>
  <footer>
    <span>ClearRecon by <a href="https://pistacks.com">PiStack</a> — Penny-Exact Supplier Statement Reconciliation</span>
    <span><a href="/pricing">Pricing</a> • <a href="/llms.txt">llms.txt</a> • <a href="/privacy">Privacy</a> • <a href="/terms">Terms</a> • <a href="/support">Support</a></span>
    <p>${retentionNotice}</p>
  </footer>
  <script defer src="https://ops.pistacks.com/beacon.js" data-app="clearrecon"></script>
</body>
</html>`;
}

export function renderSheetsAddonPage(publicBaseUrl: string): string {
  return layoutShell(
    "ClearRecon Companion Google Sheets Add-on",
    "Reconcile highlighted AP Ledger tabs directly inside Google Sheets, write color-coded match statuses back to rows, and generate supplier dispute packets in one click.",
    `
    <p><a class="cta-btn" href="/">Launch Web Reconciliation Tool Demo First — Test 5-Pass Penny Verification in Browser</a></p>

    <h2>How the Google Sheets Add-on Works for Bookkeepers</h2>
    <ul>
      <li><strong>Least-Privilege Workspace Security:</strong> Uses <code>spreadsheets.currentonly</code> so ClearRecon only accesses the active AP workbook you open it in — never your broader Google Drive.</li>
      <li><strong>Highlight &amp; Paste Sidebar:</strong> Select your Xero, QuickBooks, Tally, Zoho Books, or custom AP Ledger tab in Google Sheets, paste raw vendor PDF/email text or CSV statement lines into the ClearRecon sidebar, and click reconcile.</li>
      <li><strong>Color-Coded Writeback &amp; Audit Tab:</strong> Writes exact match statuses (<code>PASS_1_EXACT</code>, <code>SHORT_PAID_BANK_FEE</code>, <code>PAYMENT_IN_TRANSIT</code>) onto your ledger sheet and generates a dedicated <code>ClearRecon — Missing &amp; Disputed</code> worksheet tab with the penny-verified Balance Proof equation.</li>
      <li><strong>1-Click Supplier Dispute Link:</strong> Generates a read-only <code>${publicBaseUrl}/dispute/:shareToken</code> packet right inside the sidebar so you can email the vendor for missing invoice PDFs immediately.</li>
    </ul>

    <h2>Install From Our Packaged Google Apps Script Bundle (<code>google-sheets-addon/</code>)</h2>
    <ol>
      <li>Open your AP Reconciliation Google Sheet and choose <strong>Extensions → Apps Script</strong>.</li>
      <li>Copy <code>google-sheets-addon/appsscript.json</code>, <code>google-sheets-addon/Code.gs</code>, and <code>google-sheets-addon/Sidebar.html</code> from the ClearRecon repository (<a href="https://github.com/nsangwan/clearrecon">github.com/nsangwan/clearrecon</a>).</li>
      <li>Reload your Google Sheet and choose <strong>Extensions → ClearRecon AP Reconciliation → Open Reconciliation Sidebar</strong>.</li>
    </ol>

    <h2>Live Cloud Endpoint Connected to the Add-on</h2>
    <pre><code>POST ${publicBaseUrl}/api/v1/reconcile
POST ${publicBaseUrl}/api/v1/extract-statement
POST ${publicBaseUrl}/api/v1/disputes</code></pre>
    `,
    "/sheets-addon"
  );
}

export function renderPrivacyPage(): string {
  return layoutShell(
    "Privacy Policy",
    "Effective Date: December 12, 2026 — Built for accounting firms, CA practices, and SMB AP teams requiring strict financial data isolation.",
    `
    <h2>1. Data We Process &amp; Tenant Isolation</h2>
    <p>ClearRecon processes supplier statement lines, AP ledger rows (Xero, QuickBooks Online, Tally, Zoho Books, and Google Sheets), and learned vendor tolerance rules to perform statement reconciliation and generate vendor dispute packets you explicitly request. Each workspace is isolated inside its own dedicated Cloudflare SQLite Durable Object instance.</p>
    <p>${retentionNotice}</p>

    <h2>2. Google Workspace &amp; Google Sheets Add-on Data Policy</h2>
    <p>The ClearRecon Google Sheets Add-on requests only narrow, document-scoped permissions (<code>https://www.googleapis.com/auth/spreadsheets.currentonly</code>, <code>script.container.ui</code>, and <code>script.external_request</code> to our Worker API). We never read files across your Google Drive, never sell financial or supplier data, and never use customer accounting data to train foundation AI models.</p>

    <h2>3. AI Statement Extraction &amp; Rule-Based Fallback</h2>
    <p>When you submit unstructured PDF or email statement text to <code>/api/v1/extract-statement</code> or ask questions in <code>/api/v1/chat</code>, text is processed ephemerally via Cloudflare Workers AI under a strict per-workspace token budget and verified in integer cents.</p>

    <h2>4. Shareable Dispute Packets &amp; Deletion</h2>
    <p>Shareable vendor dispute links (<code>/dispute/:shareToken</code>) are created only when you click to generate a supplier packet and are protected by 128-bit cryptographically random tokens. Contact <a href="/support">ClearRecon Support</a> at any time to purge a workspace or revoke a dispute packet.</p>
    `,
    "/privacy"
  );
}

export function renderTermsPage(): string {
  return layoutShell(
    "Terms of Service",
    "Effective Date: December 12, 2026 — Clear, predictable SaaS terms for bookkeepers and finance teams.",
    `
    <h2>1. Service Scope &amp; Accounting Responsibility</h2>
    <p>ClearRecon provides integer-cent supplier statement matching, ERP CSV adjustment exports, and shareable vendor copy-request packets. While our Balance Proof verifies mathematical consistency to the cent, your accounting firm or AP controller remains responsible for reviewing tax codes, purchase orders, and final ERP postings before releasing supplier payments.</p>

    <h2>2. Free tier, $19 one-time pack and Pro billing</h2>
    <p>Every workspace includes instant access to the interactive demo plus 1 complete custom supplier statement reconciliation free of charge with zero signup required. The $19 Single-Period Pack includes one reconciliation and ERP CSV export without renewal. Continued monthly reconciliations across unlimited suppliers, persistent learned vendor rules, and high-volume AI PDF extraction require an active ClearRecon Pro subscription ($49/month), billed via Polar.sh or Dodo Payments. Subscriptions may be canceled prior to any monthly renewal cycle.</p>

    <h2>3. Acceptable Use &amp; Rate Limits</h2>
    <p>Each workspace is subject to fair-use monthly AI token caps enforced directly in the workspace Durable Object to ensure predictable performance across all customers. Automated abuse, scraping, or forging fraudulent supplier statements is strictly prohibited.</p>
    `,
    "/terms"
  );
}

export function renderSupportPage(publicBaseUrl: string): string {
  return layoutShell(
    "Bookkeeper & Accounting Firm Support",
    "Direct technical assistance for ERP CSV formats, custom vendor rules, Google Sheets Add-on deployment, and billing.",
    `
    <h2>Fast Troubleshooting for Common Month-End Scenarios</h2>
    <ul>
      <li><strong>TallyPrime Dr/Cr Polarity:</strong> Export your Sundry Creditor Ledger Vouchers CSV with <code>Date</code>, <code>Particulars</code>, <code>Vch Type</code>, <code>Vch No.</code>, <code>Debit</code>, and <code>Credit</code>. ClearRecon automatically treats <code>Purchase (Cr)</code> as payable invoices and <code>Payment / Debit Note (Dr)</code> as payable reductions.</li>
      <li><strong>Xero &amp; QuickBooks Batch Payments:</strong> Pass 4 automatically matches 1 bundled supplier payment receipt against 2–4 split ERP bill payment lines (or vice versa) to the exact penny.</li>
      <li><strong>Auto-Writing Off Intermediary Wire Fees:</strong> Open the <em>AI Exception Assistant</em> tab and type: <code>For vendor [Name], auto-write-off wire fee variances under $15 to Bank Charges and ignore payments dated within 3 days of statement cutoff</code>.</li>
    </ul>

    <h2>API Health &amp; Status Verification</h2>
    <p>Check live edge service health anytime at <a href="${publicBaseUrl}/api/health"><code>${publicBaseUrl}/api/health</code></a>.</p>

    <h2>Contact Engineering &amp; Billing Support</h2>
    <p>Email <a href="mailto:hello@pistacks.com">hello@pistacks.com</a> for support.</p>
    <p>Open an issue or feature request on GitHub at <a href="https://github.com/nsangwan/clearrecon/issues">github.com/nsangwan/clearrecon/issues</a> for priority response within 1 business day.</p>
    `,
    "/support"
  );
}

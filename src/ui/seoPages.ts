import { retentionNotice } from "./retention";
import { renderResultUpgrade, resultUpgradeScript } from "./resultUpgrade";
import { CLEARRECON_CANONICAL_ORIGIN, CHECKOUT_URL, PACK19_CHECKOUT_URL } from "../distribution";
import {
  DEMO_QBO_LEDGER_CSV,
  DEMO_STATEMENT_CSV,
  DEMO_TALLY_LEDGER_CSV,
  DEMO_XERO_LEDGER_CSV,
} from "../engine/demo";

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function safeJsonScript(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}

export interface ReconFaqEntry {
  question: string;
  answer: string;
}

export interface ReconSeoPageOptions {
  path: string;
  title: string;
  description: string;
  softwareName: string;
  featureList: string[];
  faqs: ReconFaqEntry[];
  polarCheckoutUrl: string;
  bodyHtml: string;
  inlineScript?: string;
}

export function renderReconSeoShell(opts: ReconSeoPageOptions): string {
  const canonicalUrl = `${CLEARRECON_CANONICAL_ORIGIN}${opts.path}`;

  const jsonLd = {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "SoftwareApplication",
        name: opts.softwareName,
        applicationCategory: "BusinessApplication",
        applicationSubCategory: "Accounts Payable & Supplier Statement Reconciliation",
        operatingSystem: "Web, Google Sheets, Cloudflare Workers REST API, Streamable HTTP MCP",
        url: canonicalUrl,
        description: opts.description,
        featureList: opts.featureList,
        publisher: {
          "@type": "Organization",
          name: "PiStack",
          url: "https://pistacks.com",
          email: "hello@pistacks.com",
        },
        offers: [
          {
            "@type": "Offer",
            name: "Free Workspace Tier (Unlimited ERP Demos + 1 Custom Statement)",
            price: "0",
            priceCurrency: "USD",
            availability: "https://schema.org/InStock",
            url: `${CLEARRECON_CANONICAL_ORIGIN}/`,
          },
          {
            "@type": "Offer",
            name: "ClearRecon Single-Period Pack (1 Non-Expiring Reconciliation & Export Credit, Zero Auto-Renewal)",
            price: "19.00",
            priceCurrency: "USD",
            availability: "https://schema.org/InStock",
            url: PACK19_CHECKOUT_URL,
          },
          {
            "@type": "Offer",
            name: "ClearRecon Pro (Unlimited Supplier Reconciliations & Learned Rules)",
            price: "49.00",
            priceCurrency: "USD",
            availability: "https://schema.org/InStock",
            url: opts.polarCheckoutUrl,
          },
        ],
      },
      {
        "@type": "FAQPage",
        mainEntity: opts.faqs.map((f) => ({
          "@type": "Question",
          name: f.question,
          acceptedAnswer: {
            "@type": "Answer",
            text: f.answer,
          },
        })),
      },
    ],
  };

  const navItems = [
    { href: "/", label: "Open 5-Pass Workbench" },
    { href: "/tally-vendor-reconciliation", label: "TallyPrime (Dr/Cr)" },
    { href: "/xero-supplier-statement-reconciliation", label: "Xero AP" },
    { href: "/quickbooks-ap-reconciliation", label: "QuickBooks Online" },
    { href: "/google-sheets-addon", label: "Google Sheets Add-on" },
    { href: "/pricing", label: "Pricing ($49/mo Pro)" },
  ];

  const faqHtml =
    opts.faqs.length > 0
      ? `<section class="doc-card faq-section" aria-labelledby="faq-heading">
      <h2 id="faq-heading">Frequently Asked Questions — Penny-Exact AP Reconciliation</h2>
      ${opts.faqs
        .map(
          (faq, idx) => `<details${idx === 0 ? " open" : ""}>
        <summary>${escapeHtml(faq.question)}</summary>
        <div class="faq-answer"><p>${escapeHtml(faq.answer)}</p></div>
      </details>`
        )
        .join("\n      ")}
    </section>`
      : "";

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(opts.title)}</title>
  <meta name="description" content="${escapeHtml(opts.description)}">
  <link rel="canonical" href="${escapeHtml(canonicalUrl)}">
  <meta property="og:type" content="website">
  <meta property="og:site_name" content="ClearRecon">
  <meta property="og:title" content="${escapeHtml(opts.title)}">
  <meta property="og:description" content="${escapeHtml(opts.description)}">
  <meta property="og:url" content="${escapeHtml(canonicalUrl)}">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="${escapeHtml(opts.title)}">
  <meta name="twitter:description" content="${escapeHtml(opts.description)}">
  <script type="application/ld+json">${safeJsonScript(jsonLd)}</script>
  <style>
    :root {
      --bg: #f6f8fb;
      --surface: #ffffff;
      --surface-alt: #f8fafc;
      --border: #cbd5e1;
      --ink: #0f172a;
      --ink-secondary: #334155;
      --muted: #475569;
      --accent: #1d4ed8;
      --accent-hover: #1e40af;
      --accent-soft: #eff6ff;
      --emerald: #047857;
      --emerald-bg: #ecfdf5;
      --emerald-border: #6ee7b7;
      --mono: ui-monospace, "SFMono-Regular", Menlo, Consolas, monospace;
      --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, sans-serif;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: var(--sans);
      background: var(--bg);
      color: var(--ink);
      line-height: 1.6;
      -webkit-font-smoothing: antialiased;
    }
    .closing-strip {
      background: #0b1324;
      color: #e2e8f0;
      font-size: 0.82rem;
      padding: 0.55rem 1.25rem;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 0.65rem;
      border-block-end: 1px solid #1e293b;
    }
    .closing-strip strong { color: #6ee7b7; }
    .closing-strip a { color: #93c5fd; font-weight: 700; text-decoration: underline; }
    header {
      background: #0f172a;
      color: #f8fafc;
      padding: 0.9rem 1.25rem;
    }
    .nav-wrap {
      max-inline-size: 68rem;
      margin-inline: auto;
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: center;
      gap: 1rem;
    }
    .brand {
      display: inline-flex;
      align-items: center;
      gap: 0.65rem;
      color: #ffffff;
      text-decoration: none;
      font-weight: 700;
      font-size: 1.05rem;
    }
    .brand-mark {
      inline-size: 2rem;
      block-size: 2rem;
      border-radius: 7px;
      background: linear-gradient(135deg, #3b82f6, #10b981);
      color: #0f172a;
      font-family: var(--mono);
      font-weight: 800;
      font-size: 0.9rem;
      display: inline-grid;
      place-items: center;
    }
    nav[aria-label="Primary site navigation"] {
      display: flex;
      flex-wrap: wrap;
      gap: 0.45rem;
    }
    .nav-link {
      color: #cbd5e1;
      text-decoration: none;
      font-size: 0.84rem;
      font-weight: 600;
      padding: 0.4rem 0.7rem;
      border-radius: 6px;
    }
    .nav-link:hover { color: #ffffff; background: #1e293b; }
    .nav-link[aria-current="page"] { color: #ffffff; background: #1e3a8a; }
    .nav-link:focus-visible, .cta-btn:focus-visible, summary:focus-visible, pre:focus-visible {
      outline: 3px solid #60a5fa;
      outline-offset: 2px;
    }
    main {
      max-inline-size: 68rem;
      margin-inline: auto;
      padding: 1.75rem 1.25rem 3rem;
    }
    .doc-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 1.85rem;
      margin-block-end: 1.4rem;
      box-shadow: 0 1px 3px rgb(15 23 42 / 0.04);
    }
    .pill {
      display: inline-block;
      background: var(--emerald-bg);
      color: var(--emerald);
      border: 1px solid var(--emerald-border);
      border-radius: 999px;
      padding: 0.2rem 0.68rem;
      font-size: 0.78rem;
      font-weight: 700;
      margin-block-end: 0.75rem;
    }
    h1 { margin: 0 0 0.65rem; font-size: 1.85rem; line-height: 1.22; letter-spacing: -0.015em; }
    h2 { font-size: 1.25rem; margin: 1.65rem 0 0.6rem; border-block-end: 1px solid var(--border); padding-block-end: 0.35rem; }
    h3 { font-size: 1.04rem; margin: 1.1rem 0 0.35rem; }
    .lead { margin: 0 0 1.25rem; color: var(--ink-secondary); font-size: 1.02rem; }
    .cta-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(17rem, 1fr));
      gap: 0.85rem;
      margin-block: 1.25rem;
    }
    .cta-btn {
      appearance: none;
      text-decoration: none;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--ink);
      border-radius: 9px;
      padding: 0.85rem 1.05rem;
      font: inherit;
      cursor: pointer;
      text-align: start;
      display: flex;
      flex-direction: column;
      gap: 0.2rem;
      min-block-size: 56px;
      transition: background 0.14s, border-color 0.14s;
    }
    .cta-btn:hover { border-color: var(--accent); background: var(--accent-soft); }
    .cta-primary { background: var(--accent); border-color: var(--accent); color: #ffffff; }
    .cta-primary:hover { background: var(--accent-hover); border-color: var(--accent-hover); color: #ffffff; }
    .cta-dark { background: #0f172a; border-color: #0f172a; color: #ffffff; }
    .cta-dark:hover { background: #1e293b; border-color: #1e293b; color: #ffffff; }
    .cta-title { font-weight: 700; font-size: 0.92rem; line-height: 1.25; }
    .cta-desc { font-size: 0.78rem; opacity: 0.9; line-height: 1.35; }
    .grid-3 {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(16rem, 1fr));
      gap: 1rem;
      margin-block: 1rem;
    }
    .feature-box {
      background: var(--surface-alt);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 1.1rem;
    }
    .price-feedback { margin-top: 12px; font-size: .9rem; }
    .price-feedback summary { color: var(--accent); cursor: pointer; padding: 8px 0; text-underline-offset: 3px; }
    .price-feedback summary:hover { text-decoration: underline; }
    .price-feedback form:not([hidden]) { display: grid; gap: 14px; margin-top: 8px; }
    .price-feedback label { display: grid; gap: 5px; font-weight: 600; }
    .price-feedback input, .price-feedback textarea {
      width: 100%; min-width: 0; padding: 10px; font: 1rem var(--sans); color: var(--ink);
      border: 1px solid #8997aa; border-radius: 7px; resize: vertical;
    }
    .price-feedback button {
      justify-self: start; padding: 10px 16px; border: 1px solid var(--accent); border-radius: 7px;
      background: var(--accent-soft); color: var(--accent-hover); font: inherit; font-weight: 600; cursor: pointer;
    }
    .price-feedback button:hover { background: #dbeafe; }
    .price-feedback button:disabled { cursor: wait; opacity: .65; }
    .price-feedback :focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
    .price-feedback [role=status]:not(:empty) { margin-top: 12px; }
    .feature-box h3 { margin-block-start: 0; }
    pre {
      background: #0f172a;
      color: #e2e8f0;
      padding: 1rem 1.15rem;
      border-radius: 8px;
      overflow-x: auto;
      font-family: var(--mono);
      font-size: 0.82rem;
      line-height: 1.5;
    }
    code {
      font-family: var(--mono);
      font-size: 0.86em;
      background: #f1f5f9;
      padding: 0.12rem 0.35rem;
      border-radius: 4px;
    }
    pre code { background: transparent; padding: 0; color: inherit; }
    .live-recon-box {
      margin-block-start: 1rem;
      padding: 1.05rem 1.2rem;
      border-radius: 9px;
      border: 1px solid var(--emerald-border);
      background: var(--emerald-bg);
    }
    .live-recon-box[data-error="true"] {
      border-color: #fca5a5;
      background: #fef2f2;
    }
    .pro-banner {
      background: linear-gradient(135deg, #0f172a 0%, #1e3a8a 100%);
      color: #ffffff;
      border-radius: 12px;
      padding: 1.75rem;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 1.25rem;
      margin-block-end: 1.4rem;
    }
    .pro-banner h2 { color: #ffffff; border: none; margin: 0 0 0.35rem; padding: 0; }
    .pro-banner p { color: #dbeafe; margin: 0; max-inline-size: 42rem; font-size: 0.92rem; }
    .faq-section details {
      border-block-end: 1px solid var(--border);
      padding-block: 0.85rem;
    }
    .faq-section details:last-of-type { border-block-end: none; }
    .faq-section summary { font-weight: 700; cursor: pointer; font-size: 0.98rem; }
    .faq-answer p { margin: 0.55rem 0 0; color: var(--ink-secondary); }
    footer {
      max-inline-size: 68rem;
      margin-inline: auto;
      padding: 1.5rem 1.25rem 2.5rem;
      color: var(--muted);
      font-size: 0.84rem;
      border-block-start: 1px solid var(--border);
      text-align: center;
    }
    footer nav {
      display: flex;
      flex-wrap: wrap;
      justify-content: center;
      gap: 0.85rem;
      margin-block-start: 0.55rem;
    }
  </style>
</head>
<body>
  <div class="closing-strip" role="region" aria-label="Year-End AP Closing & MCP Availability">
    <span><strong>Year-End AP Closing Engine:</strong> 5-pass integer-cent matching ($0.00 floating-point drift) across TallyPrime, Xero, QuickBooks, Google Sheets &amp; Claude/Cursor MCP (<code>/mcp</code>).</span>
    <a href="${escapeHtml(opts.polarCheckoutUrl)}" data-upgrade-cta="seo-top-strip" data-upgrade-tier="pro">Upgrade to ClearRecon Pro ($49/mo) →</a>
  </div>
  <header>
    <div class="nav-wrap">
      <a class="brand" href="/">
        <span class="brand-mark" aria-hidden="true">¢=</span>
        <span>ClearRecon</span>
      </a>
      <nav aria-label="Primary site navigation">
        ${navItems
          .map(
            (item) =>
              `<a class="nav-link" href="${item.href}"${
                opts.path === item.href ? ' aria-current="page"' : ""
              }>${escapeHtml(item.label)}</a>`
          )
          .join("\n        ")}
      </nav>
    </div>
  </header>
  <main>
    ${opts.bodyHtml}

    <section class="pro-banner" id="upgrade-pro" aria-labelledby="pro-cta-heading">
      <div>
        <h2 id="pro-cta-heading">Close Every Supplier Account Faster — ClearRecon Pro ($49/mo)</h2>
        <p>Run unlimited monthly supplier statement reconciliations across TallyPrime, Xero, QuickBooks Online, and Google Sheets, persist learned vendor wire-fee write-off rules, and send unlimited 1-click vendor dispute packets.</p>
      </div>
      <a class="cta-btn cta-primary" href="${escapeHtml(opts.polarCheckoutUrl)}" data-upgrade-cta="seo-pro-banner" data-upgrade-tier="pro">
        <span class="cta-title">Unlock ClearRecon Pro — $49/month</span>
        <span class="cta-desc">Pay by card via Polar · Activate with your receipt · Unlimited suppliers</span>
      </a>
    </section>

    ${opts.path === "/pricing" ? `<article class="doc-card">${wiseInvoiceOffer}</article>` : ""}
    ${faqHtml}
  </main>
  <footer>
    <div>ClearRecon by <a href="https://pistacks.com">PiStack</a> — Deterministic Penny-Exact Supplier Statement &amp; AP Reconciliation Engine</div>
    <nav aria-label="Footer navigation">
      <a href="/">5-Pass Workbench</a>
      <a href="/tally-vendor-reconciliation">TallyPrime Reconciliation</a>
      <a href="/xero-supplier-statement-reconciliation">Xero Reconciliation</a>
      <a href="/quickbooks-ap-reconciliation">QuickBooks Reconciliation</a>
      <a href="/google-sheets-addon">Google Sheets Add-on</a>
      <a href="/pricing">Pricing</a>
      <a href="/llms.txt">llms.txt</a>
      <a href="/privacy">Privacy</a>
      <a href="/terms">Terms</a>
      <a href="/support">Support</a>
    </nav>
    <p>${retentionNotice}</p>
  </footer>
  ${opts.inlineScript ? `<script type="module">${opts.inlineScript}</script>` : ""}
  <script defer src="https://ops.pistacks.com/beacon.js" data-app="clearrecon"></script>
</body>
</html>`;
}

function buildSampleRunnerScript(buttonId: string, outputId: string, ledgerCsv: string, presetName: string): string {
  return `
    ${resultUpgradeScript}
    const STMT_CSV = ${safeJsonScript(DEMO_STATEMENT_CSV)};
    const LEDGER_CSV = ${safeJsonScript(ledgerCsv)};
    const btn = document.getElementById(${JSON.stringify(buttonId)});
    const out = document.getElementById(${JSON.stringify(outputId)});
    btn?.addEventListener("click", async () => {
      btn.disabled = true;
      out.hidden = false;
      out.removeAttribute("data-error");
      out.textContent = "Running 5-pass integer-cent reconciliation and proving closing balance gap...";
      try {
        const resp = await fetch("/api/v1/reconcile", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            vendorName: "DHL Express Global",
            currency: "USD",
            statementCutoffDate: "2026-11-30",
            statementCsv: STMT_CSV,
            ledgerCsv: LEDGER_CSV,
            isDemo: true
          })
        });
        const data = await resp.json();
        if (!resp.ok || !data.ok) {
          out.setAttribute("data-error", "true");
          out.textContent = data.message || data.error || "Reconciliation failed.";
          return;
        }
        const r = data.result;
        showResultUpgrade(r);
        out.innerHTML = "<strong>Penny-Exact Balance Proof Verified (" + r.detectedLedgerFormat + "):</strong> " +
          "Matched <strong>" + r.summary.matchedGroupsCount + "</strong> groups across Passes 1–4, isolated <strong>" +
          r.summary.missingInLedgerCount + "</strong> missing invoices, <strong>" +
          r.summary.duplicateChargesCount + "</strong> duplicate charge, <strong>" +
          r.summary.unappliedCreditsCount + "</strong> unapplied credit note, and <strong>" +
          r.summary.paymentsInTransitCount + "</strong> payment in transit · Unexplained drift: <code>$0.00</code>.<br>" +
          "<code style='display:inline-block;margin-block-top:0.35rem;'>" + r.balanceProof.equationText + "</code> " +
          "<a href='/?preset=" + ${JSON.stringify(presetName)} + "' style='font-weight:700;margin-inline-start:0.5rem;'>Open full interactive breakdown &amp; export CSV with Pro →</a>";
      } catch (err) {
        out.setAttribute("data-error", "true");
        out.textContent = "Network error: " + (err instanceof Error ? err.message : String(err));
      } finally {
        btn.disabled = false;
      }
    });
  `;
}

export function renderTallyReconciliationPage(env: Env, publicBaseUrl: string): string {
  const polarUrl = CHECKOUT_URL;

  const bodyHtml = `
    <article class="doc-card">
      <span class="pill">TallyPrime Sundry Creditor Dr/Cr Auto-Polarity · Indian Lakh &amp; Multi-Currency Support</span>
      <h1>TallyPrime Party Ledger vs Supplier Statement 5-Pass Penny-Exact Reconciler</h1>
      <p class="lead">Match TallyPrime purchases (Cr) and payments (Dr) to supplier invoices and receipts, down to the paise. ClearRecon gives AP teams a 5-pass, penny-exact closing balance proof and a shareable supplier dispute packet at <code>/dispute/:token</code>.</p>

      <div class="cta-grid">
        <a class="cta-btn cta-primary" href="/?preset=tally">
          <span class="cta-title">Open Pre-Filled TallyPrime vs Supplier Statement Demo</span>
          <span class="cta-desc">Loads a live Tally Sundry Creditor CSV (Purchase Cr / Payment Dr) into the 5-Pass Workbench</span>
        </a>
        <button type="button" id="run-tally-sample-btn" class="cta-btn cta-dark">
          <span class="cta-title">Trigger 1-Click Tally 5-Pass Sample Reconciliation Here</span>
          <span class="cta-desc">Executes POST /api/v1/reconcile live and proves $0.00 unexplained drift below</span>
        </button>
        <a class="cta-btn" href="${escapeHtml(polarUrl)}">
          <span class="cta-title">CA Firms &amp; AP Teams — ClearRecon Pro $49/mo</span>
          <span class="cta-desc">Reconcile unlimited Sundry Creditors with saved vendor tolerance rules</span>
        </a>
      </div>

      <div id="tally-sample-output" class="live-recon-box" hidden aria-live="polite"></div>
      ${renderResultUpgrade(env)}

      <h2>Why Spreadsheets Miss Tally Sundry Creditor Discrepancies</h2>
      <div class="grid-3">
        <div class="feature-box">
          <h3>Native Tally <code>Cr</code> / <code>Dr</code> Polarity</h3>
          <p>In Tally's Sundry Creditor ledger, <code>Purchase</code> vouchers carry <code>Credit</code> balances while supplier statements list invoices as <code>Debits</code>. ClearRecon aligns payable polarity automatically without manual sign flipping.</p>
        </div>
        <div class="feature-box">
          <h3>NEFT/RTGS Split Payments &amp; TDS/Bank Variances</h3>
          <p>Pass 4 matches 1 bundled supplier receipt against 2–4 split Tally payment vouchers, while Pass 2 isolates short-paid bank charges and rounding variances on matching bill numbers.</p>
        </div>
        <div class="feature-box">
          <h3>Tally Voucher Import CSV &amp; Vendor Packet</h3>
          <p>Export missing purchase bills directly as a Tally-ready adjustment CSV and send the supplier a tokenized 1-click link requesting missing tax invoice PDFs so you never lose Input Tax Credit (ITC).</p>
        </div>
      </div>

      <h2>Expected TallyPrime Ledger Vouchers Export Columns</h2>
      <pre role="region" aria-label="Sample TallyPrime Sundry Creditor CSV" tabindex="0"><code>Date,Particulars,Vch Type,Vch No.,Debit,Credit
3-Nov-2026,Purchase Import Freight,Purchase,842,,1250.00
11-Nov-2026,HDFC Bank NEFT Split 1,Payment,PAY-851,680.00,
11-Nov-2026,HDFC Bank NEFT Split 2,Payment,PAY-854,450.00,
23-Nov-2026,Regional Hub Freight,Purchase,INV-00819,,640.00</code></pre>
    </article>
  `;

  return renderReconSeoShell({
    path: "/tally-vendor-reconciliation",
    title: "TallyPrime Vendor & Party Ledger Reconciliation Tool (5-Pass Penny-Exact) — ClearRecon",
    description:
      "Reconcile TallyPrime Sundry Creditor party ledgers (Cr/Dr vouchers, Indian lakh formatting, NEFT/RTGS split payments) against supplier PDF and Excel statements with 100% deterministic balance proof.",
    softwareName: "ClearRecon — TallyPrime Vendor & Party Ledger Reconciler",
    featureList: [
      "Automatic TallyPrime Sundry Creditor CSV detection (Particulars, Vch Type, Vch No., Debit/Credit, Cr/Dr suffixes)",
      "Indian lakh separator (₹1,23,456.78) and multi-currency integer-paise/cent arithmetic",
      "5-pass matching covering prefix differences, TDS/bank variances, transposed voucher typos, and split NEFT/RTGS payments",
      "1-click Tally missing-purchase CSV export and shareable supplier invoice-copy request packet",
      "Streamable HTTP MCP server (/mcp) for AI accounting workflows",
    ],
    faqs: [
      {
        question: "How does ClearRecon handle Debit vs Credit reversal between Tally and supplier statements?",
        answer:
          "A supplier statement is written from the vendor's Accounts Receivable perspective (Invoices = Debit, Payments/Credit Notes = Credit), whereas your TallyPrime Sundry Creditor ledger is Accounts Payable (Purchase = Credit, Payment/Debit Note = Debit). ClearRecon converts both sides into a canonical signed payableDeltaCents (+amountCents for invoices owed, -amountCents for payments and credit/debit notes) before running Passes 1 through 5.",
      },
      {
        question: "Does ClearRecon catch voucher number prefix mismatches like 'GST/26-27/0842' vs '842'?",
        answer:
          "Yes. Canonical reference normalization strips common prefixes (INV, BILL, VCH) and leading zeros on numeric identifiers, and Pass 3 catches 1-character Damerau-Levenshtein digit transpositions (such as 891 keyed as 819) when amounts match to the exact paise/cent within ±7 days.",
      },
      {
        question: "Can our CA firm call ClearRecon from Claude Desktop, Cursor, or Google Sheets?",
        answer:
          "Yes. Use the ClearRecon Google Sheets Companion Add-on directly inside client workbooks, or connect any MCP client to https://clearrecon.pistacks.com/mcp to invoke reconcile_vendor_statement and summarize_discrepancies.",
      },
    ],
    polarCheckoutUrl: polarUrl,
    bodyHtml,
    inlineScript: buildSampleRunnerScript("run-tally-sample-btn", "tally-sample-output", DEMO_TALLY_LEDGER_CSV, "tally"),
  });
}

export function renderXeroReconciliationPage(env: Env, publicBaseUrl: string): string {
  const polarUrl = CHECKOUT_URL;

  const bodyHtml = `
    <article class="doc-card">
      <span class="pill">Xero ACCPAY / ACCPAYCREDIT / ACCPAYPAYMENT Auto-Detector + Dispute Packet Builder</span>
      <h1>Xero Accounts Payable Supplier Statement Auto-Matcher &amp; Dispute Packet Builder</h1>
      <p class="lead">Compare Xero ACCPAY bills and payments with a vendor statement to find missing invoices and unapplied credits. ClearRecon gives AP teams a 5-pass, penny-exact closing balance proof and a shareable supplier dispute packet at <code>/dispute/:token</code>.</p>

      <div class="cta-grid">
        <a class="cta-btn cta-primary" href="/?preset=xero">
          <span class="cta-title">Launch Pre-Filled Xero vs DHL Statement in Workbench</span>
          <span class="cta-desc">Runs all 5 passes on a Xero ACCPAY / ACCPAYPAYMENT export and builds a live vendor dispute packet</span>
        </a>
        <button type="button" id="run-xero-sample-btn" class="cta-btn cta-dark">
          <span class="cta-title">Run Instant 1-Click Xero Sample Reconciliation Here</span>
          <span class="cta-desc">Proves the $2,582.50 Xero vs Supplier closing gap to $0.00 unexplained drift live</span>
        </button>
        <a class="cta-btn" href="${escapeHtml(polarUrl)}">
          <span class="cta-title">Bookkeepers &amp; Finance Teams — Pro $49/mo</span>
          <span class="cta-desc">Unlimited Xero supplier reconciliations, learned bank-fee rules &amp; Xero CSV bill imports</span>
        </a>
      </div>

      <div id="xero-sample-output" class="live-recon-box" hidden aria-live="polite"></div>
      ${renderResultUpgrade(env)}

      <h2>Built Specifically for Xero Month-End AP Workflows</h2>
      <div class="grid-3">
        <div class="feature-box">
          <h3>Xero Batch Payment Unbundling (Pass 4)</h3>
          <p>When Xero exports individual <code>ACCPAYPAYMENT</code> allocations (<code>-$680.00</code> and <code>-$450.00</code>) while the vendor's statement shows one lump wire receipt (<code>$1,130.00</code>), Pass 4 pairs them deterministically via integer subset-sum.</p>
        </div>
        <div class="feature-box">
          <h3>1-Click Xero Bills Import CSV</h3>
          <p>Download missing supplier invoices and approved bank-fee variance adjustments pre-formatted with Xero's exact <code>*ContactName,*InvoiceNumber,*InvoiceDate,*DueDate</code> headers for direct Xero Bills CSV import.</p>
        </div>
        <div class="feature-box">
          <h3>Viral Read-Only Supplier Dispute Link</h3>
          <p>Generate a tokenized <code>/dispute/:shareToken</code> web packet listing missing invoice numbers and duplicate charges so the vendor's AR desk can reply in 1 click without email attachment ping-pong.</p>
        </div>
      </div>
    </article>
  `;

  return renderReconSeoShell({
    path: "/xero-supplier-statement-reconciliation",
    title: "Xero Supplier Statement Reconciliation & Missing Bill Finder — ClearRecon",
    description:
      "Automatically reconcile supplier PDF and CSV statements against Xero Accounts Payable (ACCPAY, ACCPAYCREDIT, ACCPAYPAYMENT), export Xero missing-bill CSVs, and send 1-click vendor dispute packets.",
    softwareName: "ClearRecon — Xero Supplier Statement Reconciliation Engine",
    featureList: [
      "Zero-config Xero CSV auto-detection (*ContactName, *InvoiceNumber, ACCPAY, ACCPAYCREDIT, ACCPAYPAYMENT)",
      "Pass 4 integer subset-sum matching for Xero batch payment runs vs single vendor remittance lines",
      "Learned per-vendor bank wire fee auto-write-off rules (e.g. variances under $15 -> Bank Charges)",
      "Direct Xero Bills CSV adjustment export and tokenized read-only supplier dispute packet URLs",
    ],
    faqs: [
      {
        question: "Why do I need supplier statement reconciliation if Xero bank feeds are already reconciled?",
        answer:
          "Bank feeds only show cash that has already left your bank account. They never alert you to unpaid supplier invoices lost in email inboxes (accrual understatement), unapplied vendor credit memos you are overpaying without deducting, or duplicate invoices billed twice on a vendor account.",
      },
      {
        question: "Can I import missing supplier invoices straight back into Xero?",
        answer:
          "Yes. After running reconciliation, choose XERO in the Export Missing Bills dropdown (or call POST /api/v1/export-csv with target: 'XERO') to download a CSV matching Xero's Bills import template.",
      },
      {
        question: "How do learned vendor rules work for recurring SWIFT / intermediary wire fees?",
        answer:
          "Tell the Exception Co-Pilot once (for example: 'For vendor DHL, auto-write-off wire fee variances under $15 to Bank Charges and ignore payments within 3 days of cutoff'). ClearRecon stores that rule in your isolated SQLite Durable Object workspace and applies it automatically on every future statement.",
      },
    ],
    polarCheckoutUrl: polarUrl,
    bodyHtml,
    inlineScript: buildSampleRunnerScript("run-xero-sample-btn", "xero-sample-output", DEMO_XERO_LEDGER_CSV, "xero"),
  });
}

export function renderQuickBooksReconciliationPage(env: Env, publicBaseUrl: string): string {
  const polarUrl = CHECKOUT_URL;

  const bodyHtml = `
    <article class="doc-card">
      <span class="pill">QuickBooks Online Bill / Vendor Credit / Bill Payment Auto-Matcher</span>
      <h1>QuickBooks Online Vendor Statement Reconciliation &amp; Missing Invoice Finder</h1>
      <p class="lead">Match the QuickBooks Online Vendor Transaction List to your supplier statement and isolate outstanding checks and duplicate bills. ClearRecon gives AP teams a 5-pass, penny-exact closing balance proof and a shareable supplier dispute packet at <code>/dispute/:token</code>.</p>

      <div class="cta-grid">
        <a class="cta-btn cta-primary" href="/?preset=qbo">
          <span class="cta-title">Open Pre-Filled QuickBooks Online AP Demo in Workbench</span>
          <span class="cta-desc">Loads a QBO Vendor Transaction CSV (Bill &amp; Bill Payment) and runs all 5 matching passes</span>
        </a>
        <button type="button" id="run-qbo-sample-btn" class="cta-btn cta-dark">
          <span class="cta-title">Run 1-Click QuickBooks Statement Reconciliation Here</span>
          <span class="cta-desc">Executes live 5-pass QBO matching and displays the penny-exact Balance Proof equation</span>
        </button>
        <a class="cta-btn" href="${escapeHtml(polarUrl)}">
          <span class="cta-title">CAS Practices &amp; Controllers — Pro $49/mo</span>
          <span class="cta-desc">Unlimited monthly QBO vendor reconciliations + QBO CSV adjustment exports</span>
        </a>
      </div>

      <div id="qbo-sample-output" class="live-recon-box" hidden aria-live="polite"></div>
      ${renderResultUpgrade(env)}

      <h2>How ClearRecon Accelerates QuickBooks Online Month-End Close</h2>
      <div class="grid-3">
        <div class="feature-box">
          <h3>Multi-Line QBO Report Banner Handling</h3>
          <p>QBO CSV exports often prepend 3–4 company title rows above <code>Date,Transaction Type,Num,Vendor,Amount,Open Balance</code>. ClearRecon auto-locates the true header row without manual spreadsheet cleanup.</p>
        </div>
        <div class="feature-box">
          <h3>Unapplied Vendor Credits &amp; Duplicate Bills</h3>
          <p>Flags vendor credit memos sitting on your supplier's statement that were never recorded as a <code>Vendor Credit</code> in QuickBooks—preventing immediate cash overpayment on your next ACH/check run.</p>
        </div>
        <div class="feature-box">
          <h3>QuickBooks Adjustment CSV + AI Agent MCP</h3>
          <p>Export missing bills formatted for QuickBooks Online import, or let Claude Desktop and Cursor reconcile QBO exports directly via ClearRecon's Streamable HTTP MCP endpoint (<code>/mcp</code>).</p>
        </div>
      </div>
    </article>
  `;

  return renderReconSeoShell({
    path: "/quickbooks-ap-reconciliation",
    title: "QuickBooks Online Vendor Statement Reconciliation & Missing Bill Finder — ClearRecon",
    description:
      "Reconcile vendor PDF and CSV statements against QuickBooks Online Accounts Payable (Bill, Vendor Credit, Bill Payment), catch missing bills and duplicate charges, and prove closing balances to $0.00 drift.",
    softwareName: "ClearRecon — QuickBooks Online AP Statement Reconciler",
    featureList: [
      "Automatic QuickBooks Online Vendor Transaction CSV header discovery and US date normalization",
      "5-pass deterministic integer-cent reconciliation across Bills, Vendor Credits, and Bill Payments",
      "Duplicate supplier billing detection before ACH or check runs release cash",
      "QuickBooks Online missing-bills CSV export and 1-click shareable vendor copy-request packets",
    ],
    faqs: [
      {
        question: "Does QuickBooks Online have native vendor statement reconciliation?",
        answer:
          "QuickBooks Online's Reconcile module is built for asset and bank/credit-card accounts against bank statements. Reconciling individual Accounts Payable vendor sub-ledgers against supplier statements typically forces QBO bookkeepers into manual Excel ticking—which ClearRecon replaces with a deterministic 5-pass integer-cent engine.",
      },
      {
        question: "Do I need to connect OAuth credentials to my client's QuickBooks Online company?",
        answer:
          "No OAuth connection or full-ledger sync is required. Export the Vendor Transaction List CSV from QuickBooks Online (or highlight it inside Google Sheets using our Companion Add-on) and run reconciliation immediately with strict workspace isolation.",
      },
      {
        question: "What if the supplier sends only a PDF or pasted email table instead of CSV?",
        answer:
          "Click 'Extract raw pasted PDF / email statement text' in the Workbench (or call POST /api/v1/extract-statement). ClearRecon extracts structured lines and verifies Opening + Lines == Closing Balance in integer cents before matching against QuickBooks.",
      },
    ],
    polarCheckoutUrl: polarUrl,
    bodyHtml,
    inlineScript: buildSampleRunnerScript("run-qbo-sample-btn", "qbo-sample-output", DEMO_QBO_LEDGER_CSV, "qbo"),
  });
}

export function renderGoogleSheetsAddonSeoPage(env: Env, publicBaseUrl: string): string {
  const polarUrl = CHECKOUT_URL;

  const bodyHtml = `
    <article class="doc-card">
      <span class="pill">Zero-Drive-Access Security (spreadsheets.currentonly) · Sidebar + REST + MCP</span>
      <h1>ClearRecon for Google Sheets — 0-Install AP Sidebar &amp; API Workflow Guide</h1>
      <p class="lead">Run reconciliation from your Google Sheets sidebar or paste both exports into the workbench. ClearRecon gives AP teams a 5-pass, penny-exact closing balance proof and a shareable supplier dispute packet at <code>/dispute/:token</code>.</p>

      <div class="cta-grid">
        <a class="cta-btn cta-primary" href="/?preset=xero">
          <span class="cta-title">Test Copy-Paste TSV Workflow in Live Workbench First</span>
          <span class="cta-desc">ClearRecon natively parses tab-separated cells copied straight from Google Sheets</span>
        </a>
        <a class="cta-btn cta-dark" href="${escapeHtml(polarUrl)}">
          <span class="cta-title">Unlock Unlimited Sheets Reconciliations — Pro $49/mo</span>
          <span class="cta-desc">Share one Pro workspace ID across your workbook sidebar &amp; web workbench</span>
        </a>
      </div>

      <h2>Workflow A: 0-Install Direct Google Sheets Copy-Paste (10 Seconds)</h2>
      <ol>
        <li>Select your AP Ledger range in Google Sheets (including headers) and press <code>Cmd+C</code> / <code>Ctrl+C</code>.</li>
        <li>Paste directly into the <strong>AP Ledger Export</strong> pane on <a href="/">ClearRecon Workbench</a> — ClearRecon's delimiter detector recognizes Google Sheets tab-separated (<code>TSV</code>) cells automatically.</li>
        <li>Paste the vendor's CSV, Sheets tab, or raw PDF statement text on the left and click <strong>Run 5-pass penny-exact reconciliation</strong>.</li>
      </ol>

      <h2>Workflow B: Companion Google Sheets Sidebar (Color-Coded Row Writeback)</h2>
      <ol>
        <li>In your AP Reconciliation Google Sheet, open <strong>Extensions → Apps Script</strong>.</li>
        <li>Add <code>appsscript.json</code>, <code>Code.gs</code>, and <code>Sidebar.html</code> from our packaged <code>google-sheets-addon/</code> bundle, pointing <code>CLEARRECON_API_BASE</code> to <code>${CLEARRECON_CANONICAL_ORIGIN}</code>.</li>
        <li>Reload the sheet and launch <strong>Extensions → ClearRecon AP Reconciliation → Open Reconciliation Sidebar</strong>.</li>
        <li>When you click Reconcile in the sidebar, ClearRecon writes match statuses (<code>PASS_1_EXACT</code>, <code>SHORT_PAID_BANK_FEE</code>, <code>PAYMENT_IN_TRANSIT</code>) onto your active sheet, creates a penny-verified <code>ClearRecon — Missing &amp; Disputed</code> tab, and generates a 1-click <code>${CLEARRECON_CANONICAL_ORIGIN}/dispute/:shareToken</code> link.</li>
      </ol>

      <h2>Workflow C: Direct Apps Script / API Automation</h2>
      <pre role="region" aria-label="Google Apps Script UrlFetchApp snippet for ClearRecon" tabindex="0"><code>function reconcileSheetViaClearRecon(statementCsv, ledgerCsv, workspaceId) {
  const response = UrlFetchApp.fetch("${CLEARRECON_CANONICAL_ORIGIN}/api/v1/reconcile", {
    method: "post",
    contentType: "application/json",
    headers: { "X-Workspace-Id": workspaceId },
    payload: JSON.stringify({
      vendorName: "Primary Supplier",
      currency: "USD",
      statementCsv: statementCsv,
      ledgerCsv: ledgerCsv
    })
  });
  return JSON.parse(response.getContentText());
}</code></pre>
    </article>
  `;

  return renderReconSeoShell({
    path: "/google-sheets-addon",
    title: "ClearRecon for Google Sheets — Supplier Statement Reconciliation Sidebar & Workflow Guide",
    description:
      "Reconcile supplier statements directly against Google Sheets AP ledger tabs with color-coded row writeback, penny-exact Balance Proof worksheets, and 1-click vendor dispute links.",
    softwareName: "ClearRecon for Google Sheets",
    featureList: [
      "Native Google Sheets TSV copy-paste delimiter auto-detection with zero installation",
      "Least-privilege spreadsheets.currentonly Google Apps Script sidebar with color-coded status writeback",
      "Automated 'ClearRecon — Missing & Disputed' audit tab generation with Balance Proof equation",
      "1-click shareable supplier dispute packet link right inside the Google Sheets sidebar",
    ],
    faqs: [
      {
        question: "What Google permissions does the ClearRecon Sheets sidebar require?",
        answer:
          "Only spreadsheets.currentonly (access strictly limited to the single workbook where you invoke the sidebar), script.container.ui (to render the sidebar), and script.external_request to https://clearrecon.pistacks.com. It never requests Drive-wide read permissions.",
      },
      {
        question: "Can I use my ClearRecon Pro ($49/mo) workspace inside Google Sheets?",
        answer:
          "Yes. Paste the same Workspace ID from your upgraded ClearRecon Pro workspace into the Google Sheets sidebar header to unlock unlimited monthly reconciliations and apply your learned vendor rules automatically.",
      },
    ],
    polarCheckoutUrl: polarUrl,
    bodyHtml,
  });
}

const wiseInvoiceOffer = `<h2>Request a Wise B2B invoice</h2>
  <p>For ClearRecon Pro ($49/month), email your company name, billing email and preferred currency (USD, EUR, GBP or CAD).</p>
  <a class="cta-btn cta-primary" href="mailto:nitin@pistacks.com?subject=ClearRecon%20Pro%20Wise%20invoice">Request invoice by email</a>`;

export function renderInvoiceFallback(): string {
  return `<!doctype html><html lang="en"><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>ClearRecon Pro · Wise B2B invoice</title>
    <style>body{margin:8vh auto;padding:1.5rem;max-width:32rem;color:#102e40;font:1rem/1.6 system-ui}
    a{color:#056354}.cta-btn{display:inline-block;padding:.75rem 1rem;background:#056354;color:white;border-radius:.5rem}</style>
    <main><h1>ClearRecon Pro</h1><p>Card checkout is temporarily unavailable.</p>
    ${wiseInvoiceOffer}<p><a href="/">Return to ClearRecon</a></p></main></html>`;
}

export function renderClearReconPricingPage(env: Env, publicBaseUrl: string): string {
  const polarUrl = CHECKOUT_URL;
  const pack19Url = PACK19_CHECKOUT_URL;

  const priceFeedbackBlock = (plan: "pack19" | "pro") => `<details class="price-feedback">
            <summary>Need a lower price? Tell us what's fair.</summary>
            <form method="post" action="/api/price-feedback">
              <input type="hidden" name="plan" value="${plan}">
              <label>Email
                <input name="email" type="email" autocomplete="email" required maxlength="254" pattern=".+@.+[.].+">
              </label>
              <label>What would you pay, or what was missing? (optional)
                <textarea name="note" rows="2" maxlength="1000"></textarea>
              </label>
              <button type="submit">Send feedback</button>
            </form>
            <div role="status"></div>
          </details>`;

  const bodyHtml = `
    <article class="doc-card">
      <span class="pill">Start With $19 One-Time or Go Unlimited on Pro</span>
      <h1>ClearRecon Pricing — One-Time Close Pack or Unlimited Monthly Plan</h1>
      <p class="lead">Test the 5-pass matching engine on built-in TallyPrime, Xero, and QuickBooks demos plus <strong>1 custom supplier statement free</strong> with zero signup. Buy a <strong>$19 One-Time Pack</strong> for a single close with no auto-renewal, or choose <strong>ClearRecon Pro ($49/month)</strong> for unlimited supplier reconciliations.</p>

      <div class="grid-3">
        <div class="feature-box">
          <h3>Free Workspace</h3>
          <p style="font-size:1.75rem;font-weight:800;margin:0.25rem 0;">$0 <span style="font-size:0.9rem;font-weight:500;color:var(--muted);">forever</span></p>
          <p>Evaluate every pass on real messy data before paying a cent.</p>
          <ul>
            <li>Unlimited TallyPrime, Xero &amp; QuickBooks interactive demos</li>
            <li><strong>1 full custom supplier statement</strong> reconciliation free</li>
            <li>5-pass integer-cent Balance Proof ($0.00 drift verification)</li>
            <li>Shareable vendor dispute packet</li>
            <li>Streamable HTTP MCP tools (<code>/mcp</code>) for Claude &amp; Cursor</li>
          </ul>
          <a class="cta-btn" href="/">
            <span class="cta-title">Try Free Reconciliation Tool</span>
            <span class="cta-desc">No account or credit card required</span>
          </a>
        </div>

        <div class="feature-box" style="border:2px solid var(--emerald);background:#ffffff;">
          <span class="pill">Lowest Friction · Zero Auto-Renewal</span>
          <h3>Single-Period Pack</h3>
          <p style="font-size:1.75rem;font-weight:800;margin:0.25rem 0;">$19 <span style="font-size:0.9rem;font-weight:500;color:var(--muted);">one-time</span></p>
          <p>For one month-end close, year-end catch-up, or single supplier audit. Never renews.</p>
          <ul>
            <li><strong>1 non-expiring single-period reconciliation credit</strong></li>
            <li><strong>1 ERP CSV export credit</strong> (Xero, QuickBooks Online, or Tally)</li>
            <li>Zero subscription — pay once by card via Polar</li>
            <li>Use immediately or save for your next closing cycle</li>
            <li>Recover anytime using your Polar receipt email &amp; order ID</li>
          </ul>
          <a class="cta-btn cta-primary" href="${escapeHtml(pack19Url)}" data-upgrade-cta="pricing-pack19" data-upgrade-tier="pack19">
            <span class="cta-title">Buy $19 One-Time Pack</span>
            <span class="cta-desc">No subscription · Non-expiring single export credit</span>
          </a>
          ${priceFeedbackBlock("pack19")}
        </div>

        <div class="feature-box" style="border:2px solid var(--accent);background:#ffffff;">
          <span class="pill">For Ongoing Monthly Closes</span>
          <h3>ClearRecon Pro</h3>
          <p style="font-size:1.75rem;font-weight:800;margin:0.25rem 0;">$49 <span style="font-size:0.9rem;font-weight:500;color:var(--muted);">/ month</span></p>
          <p>For bookkeepers, CA/CAS firms, controllers, and multi-supplier AP desks.</p>
          <ul>
            <li><strong>Unlimited monthly supplier statement reconciliations</strong></li>
            <li>Persistent per-vendor wire-fee auto-write-off &amp; cutoff rules</li>
            <li>75,000 monthly Workers AI unstructured PDF extraction tokens</li>
            <li>Unlimited ERP CSV exports for Xero, QuickBooks and Tally</li>
            <li>Unlimited tokenized read-only supplier dispute packets</li>
            <li>Full Web app + Google Sheets Add-on + REST &amp; MCP access</li>
          </ul>
          <a class="cta-btn cta-dark" href="${escapeHtml(polarUrl)}" data-upgrade-cta="pricing-pro" data-upgrade-tier="pro">
            <span class="cta-title">Start ClearRecon Pro — $49/mo</span>
            <span class="cta-desc">Activate with your Polar license key</span>
          </a>
          ${priceFeedbackBlock("pro")}
        </div>
      </div>
      <script>
        (() => {
          document.querySelectorAll('.price-feedback form').forEach(form => {
            const status = form.nextElementSibling;
            const button = form.querySelector('button');
            form.addEventListener('submit', async event => {
              event.preventDefault();
              if (button.disabled) return;
              button.disabled = true;
              status.textContent = 'Sending…';
              try {
                const response = await fetch(form.action, {
                  method: 'POST', headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify(Object.fromEntries(new FormData(form))),
                });
                const data = await response.json();
                if (response.ok && data.ok) {
                  form.reset();
                  form.hidden = true;
                  status.textContent = 'Thank you. We’ve received your feedback.';
                } else {
                  status.textContent = data.error || 'Please try again.';
                }
              } catch {
                status.textContent = 'We couldn’t send your feedback. Please try again.';
              } finally {
                button.disabled = false;
              }
            });
          });
        })();
      </script>
    </article>
  `;

  return renderReconSeoShell({
    path: "/pricing",
    title: "Pricing — ClearRecon ($0 Free Trial, $19 One-Time Pack & $49/mo Pro)",
    description:
      "ClearRecon pricing: run unlimited Tally, Xero, and QuickBooks demos plus 1 custom supplier statement free, buy a $19 One-Time Pack (zero auto-renewal, non-expiring single export credit), or upgrade to ClearRecon Pro ($49/mo) for unlimited monthly vendor reconciliations.",
    softwareName: "ClearRecon",
    featureList: [
      "Free tier with unlimited ERP demos and 1 custom supplier statement reconciliation",
      "$19 One-Time Single-Period Pack with 1 non-expiring reconciliation and ERP CSV export credit (zero auto-renewal)",
      "ClearRecon Pro ($49/mo) with unlimited monthly supplier statements and persistent vendor rules",
      "Isolated SQLite Durable Object workspace storage and HMAC-verified Polar.sh webhook activation",
      "Included Google Sheets Add-on compatibility and Streamable HTTP MCP server",
    ],
    faqs: [
      {
        question: "What is included in the $19 One-Time Single-Period Pack?",
        answer:
          "You get 1 non-expiring single-period reconciliation and ERP CSV export credit (Xero, QuickBooks Online, or Tally) with zero auto-renewal. Recover it on any browser using your Polar purchase email and order ID or checkout ID.",
      },
      {
        question: "How is ClearRecon Pro activated on my workspace after Polar.sh payment?",
        answer:
          "Open ClearRecon in the browser you use for reconciliation. Select Activate Polar License Key, paste your CRCN- key from Polar, and choose Activate Pro.",
      },
      {
        question: "Are there extra per-supplier or per-accounting-client charges on ClearRecon Pro?",
        answer:
          "No. One $49/month ClearRecon Pro workspace includes unlimited suppliers across TallyPrime, Xero, QuickBooks Online, Zoho Books, and Google Sheets.",
      },
    ],
    polarCheckoutUrl: polarUrl,
    bodyHtml,
  });
}

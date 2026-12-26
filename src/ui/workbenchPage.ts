import type { DiscrepancyKind, LedgerSourceFormat, MatchPass, SourceVerificationStatus, UnmatchedKind } from "../engine/types";
import { internalQueryMarkers } from "../opsTelemetry";
import { retentionNotice } from "./retention";
import { renderResultUpgrade, resultUpgradeScript } from "./resultUpgrade";
import { PRO_CHECKOUT_URL, PACK19_CHECKOUT_URL, CLEARRECON_CANONICAL_ORIGIN, DIAGNOSTICS } from "../distribution";
import {
  DEMO_CURRENCY,
  DEMO_CUTOFF_DATE,
  DEMO_INR_STATEMENT_CSV,
  DEMO_LEDGERS,
  DEMO_RAW_UNSTRUCTURED_STATEMENT_TEXT,
  DEMO_STATEMENT_CSV,
  DEMO_VENDOR_NAME,
} from "../engine/demo";

const resultLabels = {
  VERIFIED: "Source closing verified",
  MISMATCH: "Source closing does not match",
  NO_SOURCE_CLOSING: "Source closing not provided",
  INCOMPLETE: "Source data incomplete",
  EDITED_AFTER_EXTRACTION: "Edited after extraction",
  USER_ASSERTED: "Source closing entered by user",
  MISSING_IN_LEDGER: "Missing in ledger",
  UNAPPLIED_CREDIT_NOTE: "Unapplied credit note",
  PAYMENT_IN_TRANSIT: "Payment in transit",
  POST_CUTOFF_PAYMENT: "Payment after cutoff",
  PAYMENT_REVERSAL: "Payment reversal",
  DUPLICATE_SUPPLIER_CHARGE: "Duplicate supplier charge",
  UNRECORDED_STATEMENT_PAYMENT: "Statement payment missing in ledger",
  LEDGER_ONLY_INVOICE: "Invoice only in ledger",
  LEDGER_ONLY_CREDIT: "Credit only in ledger",
  PASS_0_MANUAL: "Manual match",
  PASS_1_EXACT: "Exact match",
  PASS_2_REF_DISCREPANCY: "Reference match with amount difference",
  PASS_3_FUZZY_REF_DATE: "Similar reference and date",
  PASS_4_SUBSET_SUM_SPLIT: "Grouped match",
  NONE: "No difference",
  SHORT_PAID_BANK_FEE: "Bank fee deduction",
  FX_RATE_VARIANCE: "Exchange rate difference",
  TAX_ROUNDING_DIFF: "Tax rounding difference",
  PARTIAL_PAYMENT: "Partial payment",
  AUTO: "Auto-detect",
  XERO: "Xero",
  QUICKBOOKS_ONLINE: "QuickBooks Online",
  TALLY: "TallyPrime",
  ZOHO_BOOKS: "Zoho Books",
  NETSUITE: "NetSuite",
  GENERIC_CSV: "Generic CSV",
} satisfies Record<SourceVerificationStatus | UnmatchedKind | MatchPass | DiscrepancyKind | LedgerSourceFormat | "AUTO", string>;

function escapeHtmlJson(obj: unknown): string {
  return JSON.stringify(obj).replace(/</g, "\\u003c");
}

export function renderWorkbenchHtml(env: Env, publicBaseUrl: string, page?: typeof DIAGNOSTICS[number]): string {
  const title = page?.title ?? "Prove the closing balance on every vendor statement";
  const description = page?.description ?? "Find missing bills, duplicate charges and payments in transit before you close the month.";
  const canonical = CLEARRECON_CANONICAL_ORIGIN + (page?.path ?? "/");
  const bootstrapData = escapeHtmlJson({
    ledgers: DEMO_LEDGERS,
    preset: page?.preset,
    demoVendorName: DEMO_VENDOR_NAME,
    demoCurrency: DEMO_CURRENCY,
    demoCutoffDate: DEMO_CUTOFF_DATE,
    demoStatementCsv: DEMO_STATEMENT_CSV,
    tallyStatementCsv: page?.preset === "tally" ? DEMO_INR_STATEMENT_CSV : undefined,
    demoRawStatementText: DEMO_RAW_UNSTRUCTURED_STATEMENT_TEXT,
    publicBaseUrl,
  });

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title} | ClearRecon</title>
  <meta name="description" content="${description}">
  <link rel="canonical" href="${canonical}">
  <meta property="og:type" content="website">
  <meta property="og:site_name" content="ClearRecon">
  <meta property="og:title" content="${title} | ClearRecon">
  <meta property="og:description" content="${description}">
  <meta property="og:url" content="${canonical}">
  <style>
    :root {
      --bg: #f7f3ea;
      --surface: #fffdf9;
      --surface-subtle: #efe9dc;
      --border: #d8cfbe;
      --border-strong: #b6ab96;
      --ink: #141920;
      --ink-muted: #566070;
      --brass: #7c5c24;
      --accent: #141920;
      --accent-hover: #27303f;
      --accent-soft: #eef2f6;
      --emerald: #0f5327;
      --emerald-bg: #e7f6ec;
      --emerald-border: #a7dcb9;
      --amber: #854905;
      --amber-bg: #fff4db;
      --amber-border: #e7c98f;
      --crimson: #b42318;
      --crimson-bg: #fef3f2;
      --crimson-border: #fecdca;
      --radius: 10px;
      --serif: "Iowan Old Style", "Palatino Linotype", "Book Antiqua", Baskerville, Charter, Georgia, serif;
      --mono: "SFMono-Regular", "JetBrains Mono", ui-monospace, Menlo, Consolas, monospace;
      --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
    }

    * { box-sizing: border-box; }

    body {
      margin: 0;
      font-family: var(--sans);
      background: var(--bg);
      background-image: radial-gradient(rgba(20, 25, 32, 0.035) 1px, transparent 0);
      background-size: 24px 24px;
      color: var(--ink);
      line-height: 1.55;
      font-variant-numeric: tabular-nums;
      -webkit-font-smoothing: antialiased;
    }

    .topbar {
      background: var(--ink);
      color: var(--surface);
      border-block-end: 3px solid var(--crimson);
      padding: 0.8rem 1.25rem;
    }
    .topbar-inner {
      max-inline-size: 1360px;
      margin-inline: auto;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 1rem;
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 0.75rem;
      text-decoration: none;
      color: inherit;
    }
    .brand-mark {
      inline-size: 2.15rem;
      block-size: 2.15rem;
      border-radius: 6px;
      background: var(--crimson);
      border: 1.5px solid #f3c623;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-family: var(--mono);
      font-weight: 800;
      color: #fffdf9;
      font-size: 0.92rem;
    }
    .brand-title {
      font-family: var(--serif);
      font-weight: 700;
      font-size: 1.24rem;
      letter-spacing: -0.02em;
    }
    .brand-sub {
      display: block;
      font-family: var(--mono);
      font-size: 0.73rem;
      color: #cbd5e1;
    }
    .topnav {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 0.65rem;
      font-size: 0.85rem;
    }
    .topnav a {
      color: #cbd5e1;
      text-decoration: none;
      padding: 0.3rem 0.55rem;
      border-radius: 6px;
    }
    .topnav a:hover, .topnav a:focus-visible {
      color: #ffffff;
      background: rgba(255, 255, 255, 0.12);
    }
    .plan-pill {
      font-family: var(--mono);
      font-size: 0.74rem;
      background: rgba(255, 255, 255, 0.08);
      border: 1px solid #4b5563;
      color: #f3c623;
      padding: 0.28rem 0.65rem;
      border-radius: 6px;
    }

    main {
      max-inline-size: 1360px;
      margin-inline: auto;
      padding: 1.35rem 1.25rem 2rem;
      display: grid;
      gap: 1.25rem;
    }

    .hero-bar {
      background: var(--surface);
      border: 1.5px solid var(--ink);
      border-radius: var(--radius);
      padding: 1.5rem;
      display: grid;
      grid-template-columns: minmax(0, 1.15fr) minmax(0, 0.98fr);
      align-items: start;
      gap: 1.5rem;
      box-shadow: 6px 6px 0 rgba(20, 25, 32, 0.08);
    }
    @media (max-width: 960px) {
      .hero-bar { grid-template-columns: 1fr; }
    }
    .eyebrow-kicker {
      display: inline-flex;
      align-items: center;
      gap: 0.5rem;
      font-family: var(--mono);
      font-size: 0.74rem;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.08em;
      color: var(--brass);
      margin: 0 0 0.55rem;
    }
    .eyebrow-kicker::before {
      content: "";
      inline-size: 18px;
      block-size: 2px;
      background: var(--crimson);
    }
    .samples { width: 100%; display: flex; flex-wrap: wrap; gap: .55rem; margin-block-start: 1.1rem; }
    .samples .btn { flex: 1 1 11.5rem; justify-content: center; }
    .hero-copy h1 {
      font-family: var(--serif);
      margin: 0 0 0.65rem;
      font-size: clamp(1.75rem, 2.9vw, 2.35rem);
      line-height: 1.12;
      letter-spacing: -0.025em;
      text-wrap: balance;
    }
    .hero-copy p {
      margin: 0 0 0.55rem;
      color: var(--ink-muted);
      font-size: 0.95rem;
      max-inline-size: 68ch;
    }
    .recon-specimen {
      background: #faf6ed;
      border: 1px solid var(--border);
      border-block-start: 4px solid var(--crimson);
      border-radius: 8px;
      overflow: hidden;
    }
    .recon-spec-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.5rem;
      padding: 0.6rem 0.9rem;
      background: var(--surface-subtle);
      border-block-end: 1px solid var(--border);
      font-family: var(--mono);
      font-size: 0.72rem;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.04em;
    }
    .recon-spec-rows {
      padding: 0.25rem 0.9rem;
      font-size: 0.82rem;
    }
    .recon-spec-row {
      display: flex;
      align-items: baseline;
      justify-content: space-between;
      gap: 0.75rem;
      padding: 0.48rem 0;
      border-block-end: 1px dashed var(--border);
    }
    .recon-spec-row:last-child { border-block-end: 0; }
    .recon-spec-row code {
      font-family: var(--mono);
      font-weight: 700;
      font-size: 0.79rem;
    }
    .recon-spec-cite {
      display: block;
      font-family: var(--mono);
      font-size: 0.72rem;
      color: var(--ink-muted);
    }
    .recon-amt {
      font-family: var(--mono);
      font-weight: 700;
      white-space: nowrap;
      text-align: end;
    }
    .recon-amt.red { color: var(--crimson); }
    .recon-amt.ok { color: var(--emerald); }
    .recon-amt.amber { color: var(--amber); }
    .recon-spec-foot {
      padding: 0.55rem 0.9rem;
      background: var(--ink);
      color: #f8fafc;
      font-family: var(--mono);
      font-size: 0.74rem;
      display: flex;
      justify-content: space-between;
      gap: 0.5rem;
      flex-wrap: wrap;
    }

    .btn {
      appearance: none;
      border: 1px solid var(--border-strong);
      background: var(--surface);
      color: var(--ink);
      font-family: inherit;
      font-size: 0.85rem;
      font-weight: 600;
      padding: 0.58rem 0.9rem;
      border-radius: 7px;
      cursor: pointer;
      min-inline-size: 24px;
      min-block-size: 40px;
      display: inline-flex;
      align-items: center;
      gap: 0.45rem;
      text-align: start;
      line-height: 1.3;
      transition: background 0.14s, border-color 0.14s;
    }
    .btn:hover { background: var(--surface-subtle); border-color: var(--ink); }
    .btn:focus-visible { outline: 2.5px solid var(--ink); outline-offset: 2px; }
    .btn-primary {
      background: var(--crimson);
      border-color: var(--crimson);
      color: #ffffff;
    }
    .btn-primary:hover { background: #911b12; border-color: #911b12; color: #ffffff; }
    .btn-emerald {
      background: var(--ink);
      border-color: var(--ink);
      color: #ffffff;
    }
    .btn-emerald:hover { background: #27303f; border-color: #27303f; color: #ffffff; }

    .meta-strip {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 1rem 1.25rem;
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
      gap: 1rem;
      align-items: end;
    }
    .field {
      display: flex;
      flex-direction: column;
      gap: 0.32rem;
    }
    .field label {
      font-size: 0.81rem;
      font-weight: 600;
      color: var(--ink);
    }
    .field .field-hint {
      font-size: 0.75rem;
      color: var(--ink-muted);
    }
    .field input, .field select, .field textarea {
      font-family: inherit;
      font-size: 0.88rem;
      padding: 0.52rem 0.7rem;
      border: 1px solid var(--border-strong);
      border-radius: 7px;
      background: #ffffff;
      color: var(--ink);
    }
    .field textarea {
      font-family: var(--mono);
      font-size: 0.8rem;
      line-height: 1.45;
      resize: vertical;
      min-block-size: 155px;
    }

    .split-inputs {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(340px, 1fr));
      gap: 1.15rem;
    }
    .pane {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 1.1rem 1.2rem;
      display: flex;
      flex-direction: column;
      gap: 0.8rem;
    }
    .pane-head {
      display: flex;
      flex-wrap: wrap;
      align-items: flex-start;
      justify-content: space-between;
      gap: 0.65rem;
    }
    .pane-head h2 {
      margin: 0;
      font-size: 1rem;
    }
    .pane-head p {
      margin: 0.15rem 0 0;
      font-size: 0.8rem;
      color: var(--ink-muted);
    }

    .action-dock {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 1rem 1.25rem;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 0.85rem;
    }

    .status-banner {
      padding: 0.85rem 1.1rem;
      border-radius: 8px;
      font-size: 0.88rem;
      border: 1px solid var(--border);
      background: var(--surface-subtle);
    }
    .status-banner[data-tone="error"] {
      background: var(--crimson-bg);
      border-color: var(--crimson-border);
      color: var(--crimson);
    }
    .status-banner[data-tone="ok"] {
      background: var(--emerald-bg);
      border-color: var(--emerald-border);
      color: #065f46;
    }

    .proof-card {
      background: var(--surface);
      border: 2px solid var(--emerald-border);
      border-radius: var(--radius);
      padding: 1.15rem 1.25rem;
      display: grid;
      gap: 0.9rem;
    }
    .proof-header {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 0.75rem;
    }
    .proof-badge {
      display: inline-flex;
      align-items: center;
      gap: 0.4rem;
      font-family: var(--mono);
      font-size: 0.8rem;
      font-weight: 700;
      padding: 0.3rem 0.7rem;
      border-radius: 999px;
      background: var(--emerald-bg);
      color: var(--emerald);
      border: 1px solid var(--emerald-border);
    }
    .kpi-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(165px, 1fr));
      gap: 0.75rem;
    }
    .kpi {
      background: var(--surface-subtle);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 0.7rem 0.85rem;
    }
    .kpi-label {
      font-size: 0.75rem;
      color: var(--ink-muted);
      display: block;
    }
    .kpi-val {
      font-family: var(--mono);
      font-variant-numeric: tabular-nums;
      font-size: 1.12rem;
      font-weight: 700;
      margin-block-start: 0.2rem;
      display: block;
    }
    .equation-strip {
      font-family: var(--mono);
      font-variant-numeric: tabular-nums;
      font-size: 0.8rem;
      background: #0f172a;
      color: #e2e8f0;
      padding: 0.75rem 0.95rem;
      border-radius: 8px;
      overflow-x: auto;
    }

    /* Modern Web Guidance: Accessible Tabs with forced-colors-safe border underline */
    .tabs-shell {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      overflow: hidden;
    }
    .tablist {
      display: flex;
      overflow-x: auto;
      border-block-end: 1px solid var(--border);
      background: var(--surface-subtle);
      gap: 0.25rem;
      padding-inline: 0.75rem;
    }
    [role="tab"] {
      position: relative;
      flex: none;
      appearance: none;
      border: none;
      background: transparent;
      font-family: inherit;
      font-size: 0.88rem;
      font-weight: 600;
      color: var(--ink-muted);
      padding: 0.85rem 1rem;
      cursor: pointer;
    }
    [role="tab"]:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: -2px;
    }
    [role="tab"][aria-selected="true"] {
      color: var(--accent);
    }
    [role="tab"][aria-selected="true"]::after {
      content: "";
      position: absolute;
      inset: auto 0 0;
      border-block-end: 3px solid var(--accent);
    }
    .panel-inner {
      padding: 1.15rem 1.25rem;
    }

    /* Modern Web Guidance: Responsive sticky table + container query stacked fallback */
    .table-wrapper {
      overflow: auto;
      max-inline-size: 100%;
      max-block-size: min(520px, 75vh);
      container-type: inline-size;
      border: 1px solid var(--border);
      border-radius: 8px;
    }
    table {
      inline-size: 100%;
      border-collapse: separate;
      border-spacing: 0;
      font-size: 0.85rem;
    }
    caption {
      text-align: start;
      padding: 0.65rem 0.9rem;
      font-weight: 600;
      font-size: 0.83rem;
      color: var(--ink-muted);
      background: var(--surface-subtle);
      border-block-end: 1px solid var(--border);
    }
    thead {
      position: sticky;
      inset-block-start: 0;
      z-index: 1;
      background: var(--surface-subtle);
    }
    th, td {
      padding: 0.65rem 0.85rem;
      text-align: start;
      border-block-end: 1px solid #e2e8f0;
      vertical-align: top;
    }
    tbody th {
      position: sticky;
      inset-inline-start: 0;
      background: var(--surface);
      font-family: var(--mono);
      font-weight: 600;
    }
    .num {
      font-family: var(--mono);
      font-variant-numeric: tabular-nums;
      text-align: end;
      white-space: nowrap;
    }

    @container (width < 600px) {
      table, thead, tbody, tr, th, td { display: block; }
      thead { display: none; }
      tr {
        margin: 0.75rem;
        border: 1px solid var(--border);
        border-radius: 8px;
      }
      tbody th {
        position: sticky;
        inset-block-start: 0;
        z-index: 2;
        background: var(--surface-subtle);
      }
      .num { text-align: start; }
      table.exceptions-tbl {
        --label-2: "Category";
        --label-3: "Date";
        --label-4: "Amount";
        --label-5: "Gap Impact";
        --label-6: "Next Action";
      }
      table.exceptions-tbl td:nth-child(2)::before { content: var(--label-2) ": "; font-weight: 600; }
      table.exceptions-tbl td:nth-child(3)::before { content: var(--label-3) ": "; font-weight: 600; }
      table.exceptions-tbl td:nth-child(4)::before { content: var(--label-4) ": "; font-weight: 600; }
      table.exceptions-tbl td:nth-child(5)::before { content: var(--label-5) ": "; font-weight: 600; }
      table.exceptions-tbl td:nth-child(6)::before { content: var(--label-6) ": "; font-weight: 600; }
    }

    .tag {
      display: inline-block;
      font-family: var(--mono);
      font-size: 0.73rem;
      font-weight: 700;
      padding: 0.18rem 0.5rem;
      border-radius: 5px;
      white-space: nowrap;
    }
    .tag-crimson { background: var(--crimson-bg); color: var(--crimson); border: 1px solid var(--crimson-border); }
    .tag-amber { background: var(--amber-bg); color: var(--amber); border: 1px solid var(--amber-border); }
    .tag-emerald { background: var(--emerald-bg); color: var(--emerald); border: 1px solid var(--emerald-border); }
    .tag-blue { background: var(--accent-soft); color: var(--accent); border: 1px solid #93c5fd; }

    /* Assistant chat */
    .assistant-grid {
      display: grid;
      grid-template-columns: 1.6fr 1fr;
      gap: 1.15rem;
    }
    @media (max-width: 900px) {
      .assistant-grid { grid-template-columns: 1fr; }
    }
    .chat-log {
      background: var(--surface-subtle);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 0.9rem;
      min-block-size: 220px;
      max-block-size: 360px;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 0.75rem;
    }
    .chat-msg {
      padding: 0.7rem 0.9rem;
      border-radius: 8px;
      font-size: 0.86rem;
      white-space: pre-wrap;
    }
    .chat-msg-user {
      background: var(--accent);
      color: #ffffff;
      align-self: flex-end;
      max-inline-size: 88%;
    }
    .chat-msg-bot {
      background: var(--surface);
      border: 1px solid var(--border);
      align-self: flex-start;
      max-inline-size: 95%;
    }
    .prompt-chips {
      display: flex;
      flex-wrap: wrap;
      gap: 0.5rem;
      margin-block: 0.65rem;
    }

    /* Modern Web Guidance: Native <dialog> scroll containment & modal styling */
    dialog:modal {
      overscroll-behavior: contain;
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 0;
      max-inline-size: min(680px, 94vw);
      inline-size: 100%;
      box-shadow: 0 20px 45px rgb(15 23 42 / 0.25);
    }
    dialog::backdrop {
      overflow: hidden;
      overscroll-behavior: contain;
      background: rgb(15 23 42 / 0.55);
    }
    .dialog-body {
      padding: 1.35rem;
      display: grid;
      gap: 1rem;
    }
    .dialog-body h1 {
      margin: 0;
      font-size: 1.18rem;
    }

    /* Modern Web Guidance: Accessible copy button with opacity live-region bubble */
    .copy-row {
      display: flex;
      flex-wrap: wrap;
      gap: 0.6rem;
      align-items: center;
    }
    .copy-row input {
      flex: 1 1 280px;
      font-family: var(--mono);
      font-size: 0.82rem;
      padding: 0.55rem 0.75rem;
      border: 1px solid var(--border-strong);
      border-radius: 7px;
      background: var(--surface-subtle);
    }
    .copy {
      position: relative;
      display: inline-flex;
      align-items: center;
    }
    .copy .tip {
      position: absolute;
      inset-block-end: calc(100% + 6px);
      inset-inline-end: 0;
      background: #0f172a;
      color: #ffffff;
      font-size: 0.75rem;
      font-weight: 600;
      padding: 0.25rem 0.55rem;
      border-radius: 5px;
      white-space: nowrap;
      opacity: 0;
      pointer-events: none;
      transition: opacity 0.15s;
    }
    .copy-button[data-copied] + .tip,
    .copy-button[data-failed] + .tip {
      opacity: 1;
    }

    #checkout-success-banner {
      margin-block-end: 0.9rem;
      padding: 0.95rem 1.15rem;
      border-radius: var(--radius);
      background: var(--emerald-bg);
      border: 1px solid var(--emerald-border);
      color: var(--ink);
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 0.75rem;
    }
    #use-own { justify-content: center; }
    details:not([open]) > :not(summary),
    [data-result-only][hidden] { display: none !important; }
    #use-own[hidden], #checkout-success-banner[hidden] { display: none; }
    #checkout-success-banner p { margin: 0.2rem 0 0; font-size: 0.88rem; color: var(--ink-muted); }

    #license {
      margin-block-end: 1rem;
      font-size: .9rem;
      color: var(--emerald);
    }
    #license summary { cursor: pointer; font-weight: 600; }
    #license[open] {
      padding: 1rem;
      background: var(--emerald-bg);
      border: 1px solid var(--emerald-border);
      border-radius: var(--radius);
    }
    #license form { display: flex; flex-wrap: wrap; gap: .6rem; margin-top: .75rem; }
    #license input { flex: 1 1 20rem; min-width: 0; }
    #license-status { align-self: center; color: var(--ink); }

    footer {
      max-inline-size: 1360px;
      margin-inline: auto;
      padding: 1.5rem 1.25rem 2.5rem;
      color: var(--ink-muted);
      font-size: 0.82rem;
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      gap: 1rem;
      border-block-start: 1px solid var(--border);
    }
    footer a { color: var(--ink-muted); }
  </style>
</head>
<body>
  <header class="topbar">
    <div class="topbar-inner">
      <a href="/" class="brand">
        <span class="brand-mark" aria-hidden="true">¢=</span>
        <span>
          <span class="brand-title">ClearRecon</span>
          <span class="brand-sub">Supplier Statement &amp; AP Balance Reconciliation</span>
        </span>
      </a>
      <nav class="topnav" aria-label="Primary product navigation">
        <a href="/tally-vendor-reconciliation">TallyPrime</a>
        <a href="/xero-supplier-statement-reconciliation">Xero</a>
        <a href="/quickbooks-ap-reconciliation">QuickBooks</a>
        <a href="/google-sheets-addon">Google Sheets Add-on</a>
        <a href="/pricing">Pricing ($19 Pack / $49/mo)</a>
        <a href="/support">Support</a>
        <span id="entitlement-pill" class="plan-pill">1st Custom Statement Free • $19 Pack / Pro $49/mo</span>
      </nav>
    </div>
  </header>

  <main>
    <section class="hero-bar" aria-labelledby="recon-heading">
      <div class="hero-copy">
        <p class="eyebrow-kicker">Month-End Vendor Statement &amp; ERP Tie-Out</p>
        <h1 id="recon-heading">${title}</h1>
        <p>${description}</p>
        <p>Month-end AP close stalls when a vendor statement demands $3,752.50 while your ERP shows $1,170.00. ClearRecon matches exact refs, transposed typos, wire fees, and bundled remittances across TallyPrime, Xero, QuickBooks, and Zoho Books—proving every cent of the gap.</p>
        <div class="samples" aria-label="One-click examples" role="group">
          ${Object.entries(DEMO_LEDGERS).map(([key, ledger]) =>
            `<button type="button" class="btn btn-emerald" data-preset="${key}">Run ${ledger.label} Sample${key === "tally" ? " (5 discrepancies)" : ""}</button>`
          ).join("")}
        </div>
      </div>
      <aside class="recon-specimen" aria-label="Sample DHL Express Global closing balance tie-out">
        <div class="recon-spec-head">
          <span>DHL Express Global · Nov 30 Cutoff</span>
          <span class="tag tag-crimson">$2,582.50 Gap Explained</span>
        </div>
        <div class="recon-spec-rows">
          <div class="recon-spec-row">
            <div><code>INV-00842</code> Re-billed Nov 19<span class="recon-spec-cite">Duplicate supplier charge on statement</span></div>
            <span class="recon-amt red">+$1,250.00</span>
          </div>
          <div class="recon-spec-row">
            <div><code>INV-00914 / 00918</code> Unentered Bills<span class="recon-spec-cite">Fuel &amp; bonded handling missing in AP</span></div>
            <span class="recon-amt red">+$795.00</span>
          </div>
          <div class="recon-spec-row">
            <div><code>ACH-1130</code> Sent Nov 29 + <code>PMT-9904</code> Fee<span class="recon-spec-cite">$720.00 in transit + $12.50 intermediary wire fee</span></div>
            <span class="recon-amt amber">+$732.50</span>
          </div>
          <div class="recon-spec-row">
            <div><code>CN-0044</code> Credit + <code>INV-00891↔00819</code><span class="recon-spec-cite">-$195.00 damaged carton credit · $640 typo cleared</span></div>
            <span class="recon-amt ok">-$195.00</span>
          </div>
        </div>
        <div class="recon-spec-foot">
          <span>Stmt $3,752.50 − Ledger $1,170.00</span>
          <span>Unexplained: $0.00</span>
        </div>
      </aside>
    </section>

    <section id="checkout-success-banner" role="status" aria-live="polite" hidden>
      <div>
        <strong style="color:var(--emerald);font-size:0.96rem">Verify your ClearRecon purchase</strong>
        <p>Enter your billing email and Polar order or checkout ID, or use the license key from your receipt.</p>
      </div>
      <button type="button" id="checkout-success-dismiss" class="btn">Dismiss</button>
    </section>

    <details id="license">
      <summary>Activate a $19 pack or Pro with a receipt or license key</summary>
      <form class="field" style="flex-direction:row">
        <input type="password" id="license-key" aria-label="Polar license key" placeholder="CRCN-..." autocomplete="off" required>
        <button type="submit" class="btn btn-emerald">Activate license</button>
      </form>
      <form id="receipt-form" class="field" style="flex-direction:row">
        <input id="receipt-id" aria-label="Polar order or checkout ID" placeholder="Polar order or checkout ID" autocomplete="off" required>
        <input id="receipt-email" type="email" aria-label="Billing email" placeholder="Billing email" autocomplete="email" required>
        <button type="submit" class="btn">Verify receipt</button>
      </form>
      <span id="license-status" role="status"></span>
    </details>

    <details style="background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);padding:0.85rem 1rem;"><summary style="cursor:pointer;font-weight:600;font-size:0.88rem;">Optional: Supplier name, currency, cutoff date &amp; ERP format (auto-detected)</summary><section class="meta-strip" style="margin-block-start:0.85rem;" aria-label="Reconciliation context settings">
      <div class="field">
        <label for="vendor-name-input">Supplier name for rule lookup &amp; dispute packet</label>
        <input id="vendor-name-input" type="text" value="" placeholder="Auto-detected from statement (e.g. DHL Express Global)">
        <span class="field-hint">Matches saved workspace tolerance rules and labels your shareable vendor packet.</span>
      </div>
      <div class="field">
        <label for="currency-select">Statement settlement currency for cent formatting</label>
        <select id="currency-select">
          <option value="USD" selected>USD ($) — US Dollar</option>
          <option value="GBP">GBP (£) — British Pound</option>
          <option value="EUR">EUR (€) — Euro</option>
          <option value="INR">INR (₹) — Indian Rupee</option>
          <option value="AUD">AUD (A$) — Australian Dollar</option>
          <option value="CAD">CAD (C$) — Canadian Dollar</option>
        </select>
        <span class="field-hint">Used across exact-cent balance check and ERP CSV adjustment exports.</span>
      </div>
      <div class="field">
        <label for="cutoff-date-input">Statement cutoff date for payment-in-transit window</label>
        <input id="cutoff-date-input" type="date" value="2026-11-30">
        <span class="field-hint">Determines whether unreflected ledger payments fall inside your vendor cutoff rule.</span>
      </div>
      <div class="field">
        <label for="ledger-format-select">AP ledger ERP format (auto-detected on run)</label>
        <select id="ledger-format-select">
          <option value="AUTO" selected>Auto-detect ERP format (Xero / QBO / Tally / Zoho / CSV)</option>
          <option value="XERO">Xero Payable Invoices &amp; Payments CSV</option>
          <option value="QUICKBOOKS_ONLINE">QuickBooks Online Vendor Transaction CSV</option>
          <option value="TALLY">TallyPrime Sundry Creditor Vouchers CSV</option>
          <option value="ZOHO_BOOKS">Zoho Books Vendor Bills &amp; Credits CSV</option>
          <option value="NETSUITE">NetSuite Vendor Ledger CSV</option>
          <option value="GENERIC_CSV">Generic CSV or Google Sheets TSV Paste</option>
        </select>
        <span class="field-hint">Automatically recognizes Dr/Cr polarity in Tally, ACCPAY in Xero, and QBO bills.</span>
      </div>
    </section></details>

    <section class="split-inputs" aria-label="Supplier statement and AP ledger input panes">
      <div class="pane">
        <div class="pane-head">
          <div>
            <h2>1. Supplier Statement Lines (CSV, TSV, or Extracted PDF Text)</h2>
            <p>Paste tabular vendor statement rows, or extract lines from raw PDF/OCR/email text.</p>
          </div>
          <div style="display:flex;gap:0.5rem;flex-wrap:wrap;">
            <label class="btn" style="cursor:pointer;">Upload CSV / XLSX<input type="file" id="stmt-file-picker" accept=".csv,.tsv,.txt,.xlsx" hidden></label>
            <button type="button" id="btn-open-extractor" class="btn" command="show-modal" commandfor="raw-extract-dialog">
              Paste PDF / email text
            </button>
          </div>
        </div>
        <div class="field">
          <label for="statement-csv-input">Supplier statement CSV or tab-separated rows to reconcile</label>
          <span class="field-hint">Copyable CSV example: <code style="user-select:all;font-family:var(--mono);font-size:0.75rem;background:var(--surface-subtle);padding:0.12rem 0.35rem;border-radius:4px;">date,ref,amount&#10;2026-03-31,INV-1001,1250.00</code></span>
          <textarea id="statement-csv-input" spellcheck="false" placeholder="date,ref,amount&#10;2026-03-31,INV-1001,1250.00"></textarea>
        </div>
      </div>

      <div class="pane">
        <div class="pane-head">
          <div>
            <h2>2. AP Ledger Export (Xero, QuickBooks, Tally, Zoho Books, or Sheets)</h2>
            <p>Paste your accounting export or copy-paste cells directly from Google Sheets.</p>
          </div>
          <div style="display:flex;gap:0.5rem;align-items:center;flex-wrap:wrap;">
            <label class="btn" style="cursor:pointer;">Upload ERP CSV / XLSX<input type="file" id="ledger-file-picker" accept=".csv,.tsv,.txt,.xlsx" hidden></label>
            <span id="detected-format-badge" class="tag tag-blue">Format: Auto-detect</span>
          </div>
        </div>
        <div class="field">
          <label for="ledger-csv-input">Accounts Payable ledger CSV or Google Sheets rows to compare against vendor statement</label>
          <span class="field-hint">Copyable CSV example: <code style="user-select:all;font-family:var(--mono);font-size:0.75rem;background:var(--surface-subtle);padding:0.12rem 0.35rem;border-radius:4px;">date,ref,amount&#10;2026-03-31,INV-1001,1250.00</code></span>
          <textarea id="ledger-csv-input" spellcheck="false" placeholder="date,ref,amount&#10;2026-03-31,INV-1001,1250.00"></textarea>
        </div>
      </div>
    </section>

    <section class="action-dock" aria-label="Reconciliation execution and export controls">
      <div style="display:flex; flex-wrap:wrap; gap:0.7rem;">
        <button type="button" id="btn-run-reconcile" class="btn btn-primary">
          Reconcile statement &amp; prove closing balance
        </button>
        <button type="button" id="btn-create-dispute" class="btn" data-result-only hidden disabled>
          Create shareable supplier dispute packet — generates a read-only vendor link for missing PDFs
        </button>
      </div>
      <div data-result-only hidden style="display:flex; flex-wrap:wrap; gap:0.55rem; align-items:center;">
        <label for="export-target-select" style="font-size:0.81rem; font-weight:600;">ERP missing-bills CSV target:</label>
        <select id="export-target-select" style="padding:0.48rem 0.65rem; border-radius:7px; border:1px solid var(--border-strong); font-size:0.84rem;">
          <option value="XERO">Xero Bills &amp; Fee Adjustments CSV</option>
          <option value="QUICKBOOKS_ONLINE">QuickBooks Online Bills CSV</option>
          <option value="NETSUITE">NetSuite Vendor Bills CSV</option>
          <option value="TALLY">TallyPrime Voucher Template CSV</option>
        </select>
        <button type="button" id="btn-export-csv" class="btn" disabled>
          Download missing bills &amp; adjustments CSV · $19 pack or Pro
        </button>
      </div>
    </section>

    <div id="status-banner" class="status-banner" role="status">
      Paste both exports or pick a one-click sample above. Samples are free.
    </div>

    <button type="button" class="btn btn-emerald" id="use-own" hidden>Use my own statement and ledger</button>
    <section id="proof-section" class="proof-card" data-result-only hidden aria-labelledby="proof-heading">
      <div class="proof-header">
        <div>
          <h2 id="proof-heading" style="margin:0; font-size:1.08rem;">Closing Balance Proof</h2>
          <p id="proof-subtitle" style="margin:0.15rem 0 0; font-size:0.83rem; color:var(--ink-muted);"></p>
        </div>
        <div style="display:flex; flex-wrap:wrap; align-items:center; gap:0.55rem;">
          <span id="proof-badge" class="proof-badge"></span>
          <button type="button" id="btn-flag-ops" class="btn" style="font-size:0.78rem; padding:0.35rem 0.7rem;" data-ops-report data-ops-rule="RECON_CSV_OR_MATCH_EDGE_CASE" data-ops-detail="User flagged supplier statement or ERP ledger edge case for auto-fix">
            Flag ERP format or matching edge case — sends anonymized diagnostic rule to PiStack engineering
          </button>
        </div>
      </div>
      <div class="kpi-grid" id="kpi-grid"></div>
      <div id="reconciliation-warnings" role="alert" hidden></div>
      <div class="equation-strip" id="equation-strip"></div>
      <div style="display:flex; flex-wrap:wrap; gap:0.6rem; align-items:center;" aria-label="Month-end close deliverables">
        <button type="button" id="btn-export-workpaper" class="btn btn-emerald">Download Tie-Out Workpaper (.xlsx)</button>
        <button type="button" id="btn-export-inquiry" class="btn">Download Supplier Inquiry Email (.eml)</button>
        <button type="button" id="btn-export-review-csv" class="btn">Download Review Schedule (.csv)</button>
        <button type="button" id="btn-open-assistant" class="btn btn-primary">Open Live Reconciliation Assistant</button>
      </div>
      ${renderResultUpgrade(env)}
    </section>

    <section class="tabs-shell" data-result-only hidden aria-label="Reconciliation findings and exception Q&amp;A">
      <div class="tablist" role="tablist" aria-label="Reconciliation result views">
        <button type="button" role="tab" id="tab-exceptions" aria-selected="true">
          Unmatched Exceptions &amp; Missing Invoices (<span id="count-exceptions">0</span>)
        </button>
        <button type="button" role="tab" id="tab-matches" aria-selected="false">
          Matched Transactions (<span id="count-matches">0</span>)
        </button>
        <button type="button" role="tab" id="tab-assistant" aria-selected="false">
          Reconciliation Assistant &amp; Rules (<span id="count-rules">0</span>)
        </button>
      </div>

      <div role="tabpanel" id="panel-exceptions" aria-labelledby="tab-exceptions">
        <div class="panel-inner">
          <div id="exceptions-empty" class="status-banner">
            No unmatched exceptions loaded yet — run a reconciliation or load the DHL demo above to inspect missing bills, duplicate vendor charges, unapplied credits, and payments in transit.
          </div>
          <div id="exceptions-table-wrap" tabindex="0" role="region" aria-labelledby="exceptions-caption" class="table-wrapper" hidden>
            <table class="exceptions-tbl">
              <caption id="exceptions-caption">Unmatched supplier statement and AP ledger exceptions explaining the month-end balance gap</caption>
              <thead>
                <tr>
                  <th scope="col">Reference</th>
                  <th scope="col">Exception Classification</th>
                  <th scope="col">Date &amp; Side</th>
                  <th scope="col" class="num">Line Amount</th>
                  <th scope="col" class="num">Gap Contribution</th>
                  <th scope="col">Recommended Bookkeeper Action</th>
                </tr>
              </thead>
              <tbody id="exceptions-tbody"></tbody>
            </table>
          </div>
        </div>
      </div>

      <div role="tabpanel" id="panel-matches" aria-labelledby="tab-matches" hidden="until-found">
        <div class="panel-inner">
          <div id="matches-empty" class="status-banner">
            No matched transactions yet — once you run reconciliation, exact matches, wire-fee variances, transposed-reference matches, and bundled split payments appear here.
          </div>
          <div id="matches-table-wrap" tabindex="0" role="region" aria-labelledby="matches-caption" class="table-wrapper" hidden>
            <table>
              <caption id="matches-caption">Matched transactions linking vendor statement lines to AP ledger records</caption>
              <thead>
                <tr>
                  <th scope="col">Statement Ref(s)</th>
                  <th scope="col">Ledger Ref(s)</th>
                  <th scope="col">Pass &amp; Variance Status</th>
                  <th scope="col" class="num">Statement Net</th>
                  <th scope="col" class="num">Ledger Net</th>
                  <th scope="col" class="num">Variance</th>
                  <th scope="col">Audit Explanation</th>
                </tr>
              </thead>
              <tbody id="matches-tbody"></tbody>
            </table>
          </div>
        </div>
      </div>

      <div role="tabpanel" id="panel-assistant" aria-labelledby="tab-assistant" hidden="until-found">
        <div class="panel-inner">
          <div class="assistant-grid">
            <div>
              <h3 style="margin:0 0 0.25rem; font-size:0.98rem;">Ask why a vendor balance differs, propose matches, or approve variances</h3>
              <p style="margin:0 0 0.65rem; font-size:0.82rem; color:var(--ink-muted);">Streams live answers with tool progress and one-click confirmation cards before updating your reconciliation.</p>
              <div id="assistant-island-root">
                <div class="status-banner">Run a sample or reconcile your own files above to start a live streaming assistant thread bound to your session.</div>
              </div>
            </div>

            <div>
              <h3 style="margin:0 0 0.35rem; font-size:0.98rem;">Saved Vendor Rules</h3>
              <p style="margin:0 0 0.65rem; font-size:0.81rem; color:var(--ink-muted);">Automatically applied whenever you reconcile statements from matching suppliers.</p>
              <div id="rules-list" style="display:grid; gap:0.6rem;">
                <div class="status-banner">No learned vendor rules saved yet — propose a wire-fee write-off or cutoff rule in the assistant to persist it for future month-end closes.</div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  </main>

  <!-- Native Modal Dialog 1: Raw Unstructured PDF / Email Statement Extractor -->
  <dialog id="raw-extract-dialog" closedby="any" aria-labelledby="raw-extract-title">
    <div class="dialog-body">
      <h1 id="raw-extract-title">Extract Structured Lines from Raw PDF, OCR, or Email Statement Text</h1>
      <p style="margin:0; font-size:0.86rem; color:var(--ink-muted);">Paste messy text copied from a supplier PDF or email. ClearRecon extracts tabular lines and checks that Opening Balance + Extracted Lines = Closing Balance to the exact cent.</p>
      <div class="field">
        <label for="raw-statement-textarea">Unstructured supplier statement text to parse and balance-verify</label>
        <span class="field-hint">Copyable line example: <code style="user-select:all;font-family:var(--mono);font-size:0.75rem;background:var(--surface-subtle);padding:0.12rem 0.35rem;border-radius:4px;">2026-03-31 INV-1001 1250.00</code></span>
        <textarea id="raw-statement-textarea" style="min-block-size:230px;" spellcheck="false" placeholder="2026-03-31 INV-1001 1250.00"></textarea>
      </div>
      <div id="extract-feedback" class="status-banner" hidden></div>
      <div style="display:flex; flex-wrap:wrap; justify-content:space-between; gap:0.65rem;">
        <button type="button" id="btn-fill-raw-demo" class="btn">
          Run sample DHL PDF extraction
        </button>
        <div style="display:flex; flex-wrap:wrap; gap:0.55rem;">
          <form method="dialog" style="margin:0;">
            <button value="cancel" class="btn">Dismiss extractor without replacing statement pane</button>
          </form>
          <button type="button" id="btn-run-extract" class="btn btn-primary" autofocus>
            Extract &amp; verify balance equation — populates statement pane with typed CSV lines
          </button>
        </div>
      </div>
    </div>
  </dialog>

  <!-- Native Modal Dialog 2: Shareable Vendor Dispute & Copy-Request Packet -->
  <dialog id="dispute-dialog" closedby="any" aria-labelledby="dispute-dialog-title">
    <div class="dialog-body">
      <h1 id="dispute-dialog-title">Shareable Supplier Dispute &amp; Missing-Invoice Copy Request Packet Ready</h1>
      <p style="margin:0; font-size:0.86rem; color:var(--ink-muted);">Email this read-only link to your supplier’s Accounts Receivable desk. They can see exact missing invoice numbers, disputed duplicate charges, and click one button to confirm PDF copies were sent — without needing a ClearRecon login.</p>
      <div class="field">
        <label for="dispute-url-field">Read-only supplier dispute packet link ready to send to vendor AR</label>
        <div class="copy-row">
          <input id="dispute-url-field" type="text" readonly value="">
          <span class="copy">
            <button type="button" class="btn btn-primary copy-button" command="--copy" commandfor="dispute-url-field">
              Copy supplier packet URL to clipboard for vendor email
            </button>
            <span class="tip" role="status"></span>
          </span>
        </div>
      </div>
      <div style="display:flex; flex-wrap:wrap; justify-content:space-between; gap:0.65rem; align-items:center;">
        <button type="button" id="dispute-preview" class="btn btn-emerald">
          Open live supplier dispute packet in new tab to preview what the vendor sees
        </button>
        <form method="dialog" style="margin:0;">
          <button value="close" class="btn" autofocus>Return to reconciliation</button>
        </form>
      </div>
    </div>
  </dialog>

  <footer>
    <div>
      <strong>ClearRecon by <a href="https://hub.pistacks.com">PiStack</a></strong> — Supplier Statement &amp; Accounts Payable Balance Reconciliation.
    </div>
    <div style="display:flex; gap:0.95rem; flex-wrap:wrap;">
      <a href="/tally-vendor-reconciliation">TallyPrime</a>
      <a href="/xero-supplier-statement-reconciliation">Xero</a>
      <a href="/quickbooks-ap-reconciliation">QuickBooks</a>
      <a href="/google-sheets-addon">Google Sheets Add-on</a>
      <a href="/pricing">Pricing</a>
      ${DIAGNOSTICS.map(page => `<a href="${page.path}">${page.title}</a>`).join("")}
            <a href="/privacy">Privacy</a>
      <a href="/terms">Terms</a>
      <a href="/support">Support</a>
    </div>
    <p>${retentionNotice}</p>
  </footer>

  <script id="clearrecon-bootstrap" type="application/json">${bootstrapData}</script>
  <script>
    (() => {
      ${resultUpgradeScript}
      const boot = JSON.parse(document.getElementById('clearrecon-bootstrap').textContent);

      // Workspace identity: initialized server-side via HttpOnly cookie (/api/v1/workspace/init)
      const WS_KEY = 'clearrecon_workspace_id';
      let workspaceId = '';
      let workspaceVerified = false;
      let workspaceInitPromise = null;

      async function ensureWorkspaceReady() {
        if (!workspaceInitPromise) {
          workspaceInitPromise = fetch('/api/v1/workspace/init', {
            method: 'POST',
            credentials: 'same-origin',
          })
            .then((r) => (r.ok ? r.json() : null))
            .then((data) => {
              if (data && data.ok && data.workspaceId) {
                workspaceId = data.workspaceId;
                workspaceVerified = true;
                localStorage.setItem(WS_KEY, workspaceId);
                renderEntitlement(data.entitlement);
                renderVendorRules(data.vendorRules);
              }
            })
            .catch(() => {});
        }
        await workspaceInitPromise;
        if (!workspaceVerified || !workspaceId) {
          workspaceInitPromise = null;
          throw new Error('Could not initialize authenticated workspace. Reload and try again.');
        }
        return workspaceId;
      }

      let currentSessionId = null;
      let currentRevision = 0;
      let currentResult = null;
      let loadedPreset = null;
      let extractedSampleCsv = null;
      let extractedMeta = null;
      let userEditedCutoff = false;
      let chatIslandLoaded = false;
      let chatIslandPromise = null;

      function csvEscapeCell(val) {
        const s = String(val == null ? '' : val);
        return /[",\\n\\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
      }

      const elVendor = document.getElementById('vendor-name-input');
      const elCurrency = document.getElementById('currency-select');
      const elCutoff = document.getElementById('cutoff-date-input');
      const elFormat = document.getElementById('ledger-format-select');
      const elStmt = document.getElementById('statement-csv-input');
      const elLedger = document.getElementById('ledger-csv-input');
      const elStatus = document.getElementById('status-banner');
      const elFormatBadge = document.getElementById('detected-format-badge');
      const elEntitlement = document.getElementById('entitlement-pill');
      const btnDispute = document.getElementById('btn-create-dispute');
      const btnExport = document.getElementById('btn-export-csv');

      const useOwn = document.getElementById('use-own');
      useOwn.addEventListener('click', () => {
        if (!loadedPreset || elStmt.value !== loadedPreset.statementCsv || elLedger.value !== loadedPreset.ledgerCsv) return;
        location.assign('/?import=1' + (internalRun ? '&internal=1' : ''));
      });
      for (const input of [elStmt, elLedger]) input.addEventListener('input', () => { useOwn.hidden = true; });
      if (elCutoff) elCutoff.addEventListener('change', () => { userEditedCutoff = true; });
      const resultLabels = ${escapeHtmlJson(resultLabels)};
      function resultLabel(value) {
        if (Object.hasOwn(resultLabels, value)) return resultLabels[value];
        const words = String(value ?? '').replaceAll('_', ' ').toLowerCase();
        return words.charAt(0).toUpperCase() + words.slice(1);
      }

      if (elFormat && elFormatBadge) {
        elFormat.addEventListener('change', () => {
          const label = resultLabel(elFormat.value);
          elFormatBadge.textContent = 'Format: ' + label;
        });
      }
      for (const [pickerId, targetEl] of [['stmt-file-picker', elStmt], ['ledger-file-picker', elLedger]]) {
        const picker = document.getElementById(pickerId);
        if (picker && targetEl) {
          picker.addEventListener('change', async () => {
            const f = picker.files && picker.files[0];
            if (!f) return;
            if (/\\.xlsx$/i.test(f.name)) {
              setStatus('Reading Excel workbook ' + f.name + '...', 'neutral');
              try {
                await ensureWorkspaceReady();
                const buf = await f.arrayBuffer();
                const resp = await fetch('/api/v1/import-file?currency=' + encodeURIComponent(elCurrency.value || 'USD'), {
                  method: 'POST',
                  headers: {
                    'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                    'X-Workspace-Id': workspaceId,
                  },
                  credentials: 'same-origin',
                  body: buf,
                });
                const data = await resp.json();
                if (!resp.ok || !data.ok) {
                  setStatus(data.error || 'Could not import Excel workbook.', 'error');
                  return;
                }
                targetEl.value = data.csvText;
                if (targetEl === elStmt) {
                  extractedMeta = data.importId
                    ? {
                        importId: data.importId,
                        openingBalanceCents: data.openingBalanceCents || 0,
                        extractedClosingBalanceCents: data.extractedClosingBalanceCents,
                      }
                    : null;
                  userEditedCutoff = false;
                }
                useOwn.hidden = true;
                setStatus('Imported sheet "' + data.sheetName + '" from ' + f.name + ' (' + data.rowCount + ' rows). Click Reconcile statement below.', 'ok');
              } catch {
                setStatus('Failed to upload Excel file.', 'error');
              }
              return;
            }
            targetEl.value = await f.text();
            if (targetEl === elStmt) { extractedMeta = null; userEditedCutoff = false; }
            useOwn.hidden = true;
            setStatus('Loaded ' + f.name + ' (' + targetEl.value.split(/\\r?\\n/).filter(Boolean).length + ' lines). Click Reconcile statement below.');
          });
        }
      }

      function setStatus(msg, tone = 'neutral') {
        elStatus.textContent = msg;
        if (tone === 'neutral') elStatus.removeAttribute('data-tone');
        else elStatus.setAttribute('data-tone', tone);
      }

      function fmtMoney(cents, ccy) {
        const sign = cents < 0 ? '-' : '';
        const abs = Math.abs(cents);
        const whole = Math.trunc(abs / 100).toString().replace(/\\B(?=(\\d{3})+(?!\\d))/g, ',');
        const rem = String(abs % 100).padStart(2, '0');
        const map = { USD: '$', GBP: '£', EUR: '€', INR: '₹', AUD: 'A$', CAD: 'C$' };
        const sym = map[ccy] || (ccy + ' ');
        return sign + sym + whole + '.' + rem;
      }

      function esc(str) {
        const d = document.createElement('div');
        d.textContent = str == null ? '' : String(str);
        return d.innerHTML;
      }

      // Modern Web Guidance: Dialog light-dismiss fallback when <dialog closedby> is unsupported
      if (!('closedBy' in HTMLDialogElement.prototype)) {
        const outside = (e, dialog) => {
          const r = dialog.getBoundingClientRect();
          return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
        };
        for (const dialog of document.querySelectorAll('dialog[closedby="any"]')) {
          let pressedOutside = false;
          dialog.addEventListener('pointerdown', (e) => { pressedOutside = outside(e, dialog); });
          dialog.addEventListener('pointerup', (e) => { if (pressedOutside && outside(e, dialog)) dialog.close(); });
        }
      }

      // Modern Web Guidance: Invoker command fallback for show-modal & copy buttons
      const copyTimers = new WeakMap();
      let lastCopyAnnouncement = '';

      function legacyCopy(text) {
        const prev = document.activeElement;
        const field = Object.assign(document.createElement('textarea'), { value: text });
        field.setAttribute('readonly', '');
        field.style.cssText = 'position:fixed;inset-block-start:0;opacity:0';
        document.body.append(field);
        field.select();
        try { return document.execCommand('copy'); }
        finally {
          field.remove();
          if (prev && prev.focus) prev.focus({ preventScroll: true });
        }
      }

      function reportCopy(button, ok) {
        const tip = button.nextElementSibling;
        clearTimeout(copyTimers.get(button));
        button.removeAttribute('data-copied');
        button.removeAttribute('data-failed');
        let message = ok ? 'Copied link' : 'Copy failed';
        if (message === lastCopyAnnouncement) message += '\\u00A0';
        lastCopyAnnouncement = message;
        if (tip) tip.textContent = '';
        void button.offsetWidth;
        button.setAttribute(ok ? 'data-copied' : 'data-failed', '');
        if (tip) requestAnimationFrame(() => { tip.textContent = message; });
        copyTimers.set(button, setTimeout(() => {
          button.removeAttribute('data-copied');
          button.removeAttribute('data-failed');
          if (tip) tip.textContent = '';
        }, 2200));
      }

      async function performCopy(button, target) {
        const text = target.matches('input, textarea') ? target.value : target.innerText.trim();
        if (!text) return;
        try {
          await navigator.clipboard.writeText(text);
          reportCopy(button, true);
        } catch {
          if (legacyCopy(text)) reportCopy(button, true);
          else reportCopy(button, false);
        }
      }

      if ('CommandEvent' in window) {
        document.addEventListener('command', (event) => {
          if (event.command && event.command.startsWith('--copy')) {
            performCopy(event.source, event.target);
          }
        }, true);
      } else {
        document.addEventListener('click', (event) => {
          if (event.defaultPrevented) return;
          const copyBtn = event.target.closest('button[command^="--copy"]');
          if (copyBtn) {
            const target = document.getElementById(copyBtn.getAttribute('commandfor'));
            if (target) performCopy(copyBtn, target);
            return;
          }
          const modalBtn = event.target.closest('button[command="show-modal"]');
          if (modalBtn) {
            const dlg = document.getElementById(modalBtn.getAttribute('commandfor'));
            if (dlg && !dlg.open) dlg.showModal();
          }
        });
      }

      // Accessible Tabs + hidden="until-found" beforematch sync
      const tabs = Array.from(document.querySelectorAll('[role="tab"]'));
      const panels = [
        document.getElementById('panel-exceptions'),
        document.getElementById('panel-matches'),
        document.getElementById('panel-assistant'),
      ];

      function selectTab(index, moveFocus = false) {
        tabs.forEach((t, idx) => {
          const active = idx === index;
          t.setAttribute('aria-selected', active ? 'true' : 'false');
          t.tabIndex = active ? 0 : -1;
          if (active && moveFocus) t.focus();
        });
        panels.forEach((p, idx) => {
          if (idx === index) p.removeAttribute('hidden');
          else p.setAttribute('hidden', 'until-found');
        });
        if (index === 2 && currentSessionId && currentResult) {
          mountStreamingAssistant();
        }
      }

      async function loadChatIslandScript() {
        if (chatIslandLoaded && window.ClearReconChat) return true;
        if (!chatIslandPromise) {
          chatIslandPromise = new Promise((resolve) => {
            const s = document.createElement('script');
            s.type = 'module';
            s.src = '/assets/chat-island.js';
            s.onload = () => { chatIslandLoaded = true; resolve(true); };
            s.onerror = () => resolve(false);
            document.head.append(s);
          });
        }
        return chatIslandPromise;
      }

      function buildDynamicStarterPrompts(result) {
        const ccy = result.currency;
        const prompts = [
          'Why is ' + result.vendorName + ' off by ' + fmtMoney(result.balanceProof.targetGapCents, ccy) + '?',
        ];
        const firstVar = result.matches.find((m) => m.varianceCents !== 0);
        if (firstVar) {
          const ref = firstVar.statementLines[0]?.reference || firstVar.id;
          prompts.push('Propose approving the ' + fmtMoney(Math.abs(firstVar.varianceCents), ccy) + ' variance on ' + ref + ' to Bank Charges');
        }
        const firstDup = result.unmatched.find((u) => u.kind === 'DUPLICATE_SUPPLIER_CHARGE' && !u.excludedByOverride);
        if (firstDup) {
          prompts.push('Propose marking duplicate charge ' + firstDup.line.reference + ' as disputed');
        } else {
          prompts.push('Save a vendor rule for ' + result.vendorName + ': auto-write-off variances under $15 to Bank Charges and 3-day cutoff');
        }
        return prompts;
      }

      async function refreshSessionFromServer(sessionId, minRevision) {
        if (!sessionId || sessionId !== currentSessionId) return;
        try {
          const resp = await fetch('/api/v1/sessions/' + encodeURIComponent(sessionId), {
            headers: { 'X-Workspace-Id': workspaceId },
            credentials: 'same-origin',
          });
          if (!resp.ok) return;
          const data = await resp.json();
          if (!data.ok || data.sessionId !== currentSessionId) return;
          if (typeof data.revision === 'number' && data.revision < currentRevision) return;
          if (minRevision && typeof data.revision === 'number' && data.revision < minRevision) return;
          currentRevision = data.revision || currentRevision;
          renderEntitlement(data.entitlement);
          renderVendorRules(data.vendorRules);
          renderReconciliation(data.result);
          mountStreamingAssistant();
        } catch {}
      }

      async function mountStreamingAssistant() {
        if (!currentSessionId || !currentResult) return;
        const container = document.getElementById('assistant-island-root');
        if (!container) return;
        const ok = await loadChatIslandScript();
        if (!ok || !window.ClearReconChat) return;
        const bp = currentResult.balanceProof;
        const ccy = currentResult.currency;
        window.ClearReconChat.mount(container, {
          workspaceId,
          sessionId: currentSessionId,
          revision: currentRevision,
          vendorName: currentResult.vendorName,
          currency: ccy,
          cutoffDate: currentResult.statementCutoffDate,
          targetGapFormatted: fmtMoney(bp.targetGapCents, ccy),
          unexplainedFormatted: fmtMoney(bp.unexplainedDiffCents, ccy),
          unmatchedCount: currentResult.unmatched.length,
          starterPrompts: buildDynamicStarterPrompts(currentResult),
          onSessionUpdated: (data) => {
            if (data.sessionId && data.sessionId !== currentSessionId) return;
            if (typeof data.revision === 'number' && data.revision < currentRevision) return;
            if (typeof data.revision === 'number') currentRevision = data.revision;
            if (data.vendorRules) renderVendorRules(data.vendorRules);
            if (data.result) {
              renderReconciliation(data.result);
              setStatus('Confirmed action applied (Rev ' + currentRevision + '). Reconciliation updated live.', 'ok');
              mountStreamingAssistant();
            }
          },
          onRevisionDetected: (sid, rev) => {
            refreshSessionFromServer(sid, rev);
          },
        });
      }

      if (typeof window.addEventListener === 'function') {
        window.addEventListener('focus', () => {
          if (currentSessionId) refreshSessionFromServer(currentSessionId, currentRevision);
        });
      }

      tabs.forEach((tab, idx) => {
        tab.tabIndex = idx === 0 ? 0 : -1;
        tab.addEventListener('click', () => selectTab(idx, false));
        tab.addEventListener('keydown', (e) => {
          if (e.key === 'ArrowRight') { e.preventDefault(); selectTab((idx + 1) % tabs.length, true); }
          else if (e.key === 'ArrowLeft') { e.preventDefault(); selectTab((idx - 1 + tabs.length) % tabs.length, true); }
        });
      });
      panels.forEach((panel, idx) => {
        panel.addEventListener('beforematch', () => selectTab(idx, false));
      });

      function renderEntitlement(ent) {
        if (!ent) return;
        if (ent.plan === 'PRO') {
          elEntitlement.textContent = 'PRO Plan Active';
        } else if (ent.packCreditsRemaining > 0) {
          const n = ent.packCreditsRemaining;
          elEntitlement.textContent = n + (n === 1 ? ' $19 Pack credit ready' : ' $19 Pack credits ready') + ' • Pro $49/mo';
        } else {
          const rem = Math.max(0, ent.freeReconsLimit - ent.freeReconsUsed);
          elEntitlement.textContent = 'FREE Tier (' + rem + ' free custom statement left) • $19 Pack / Pro $49/mo';
        }
      }

      function renderVendorRules(rules) {
        document.getElementById('count-rules').textContent = String((rules || []).length);
        const box = document.getElementById('rules-list');
        if (!rules || rules.length === 0) {
          box.innerHTML = '<div class="status-banner">No learned vendor rules saved yet — teach a wire-fee write-off or statement cutoff rule in Exception Q&A to persist it for future month-end closes.</div>';
          return;
        }
        box.innerHTML = rules.map((r) => {
          const badges = [];
          if (r.maxWriteOffCents > 0) badges.push('Auto-write-off ≤ ' + fmtMoney(r.maxWriteOffCents, elCurrency.value) + ' → ' + esc(r.writeOffAccount));
          if (r.cutoffIgnoreDays > 0) badges.push('Cutoff transit window: ' + r.cutoffIgnoreDays + 'd');
          if (r.fxToleranceBps > 0) badges.push('FX tolerance: ' + (r.fxToleranceBps / 100).toFixed(2) + '%');
          return '<div style="border:1px solid var(--border); border-radius:8px; padding:0.75rem; background:var(--surface-subtle);">' +
            '<div style="font-weight:700; font-size:0.88rem;">' + esc(r.vendorName) + '</div>' +
            '<div style="font-size:0.8rem; color:var(--emerald); margin-block-start:0.2rem; font-family:var(--mono);">' + badges.join(' • ') + '</div>' +
          '</div>';
        }).join('');
      }

      function renderReconciliation(result) {
        currentResult = result;
        showResultUpgrade(result);
        btnDispute.disabled = false;
        btnExport.disabled = false;
        elFormatBadge.textContent = 'Detected format: ' + resultLabel(result.detectedLedgerFormat);

        const bp = result.balanceProof;
        const ccy = result.currency;
        document.getElementById('proof-subtitle').textContent =
          result.vendorName + ' as of ' + result.statementCutoffDate +
          (result.appliedRule ? ' • Learned rule applied (' + result.appliedRule.vendorName + ')' : '');

        const flagBtn = document.getElementById('btn-flag-ops');
        if (flagBtn) {
          flagBtn.setAttribute('data-ops-rule', result.detectedLedgerFormat + '_' + (result.unmatched[0]?.kind || 'MATCH_CHECK'));
          flagBtn.setAttribute('data-ops-detail', 'Format ' + result.detectedLedgerFormat + ': ' + result.unmatched.length + ' unmatched, isPennyExact=' + bp.isPennyExact);
        }
        const proofBadge = document.getElementById('proof-badge');
        const srcStatus = result.sourceVerification?.status || 'NO_SOURCE_CLOSING';
        const signOffLabel = result.summary?.readyForSignOff ? 'READY FOR SIGN-OFF' : resultLabel(srcStatus);
        proofBadge.textContent = bp.isPennyExact
          ? 'MATH TIE-OUT: ' + fmtMoney(bp.unexplainedDiffCents, ccy) + ' UNEXPLAINED · ' + signOffLabel
          : 'CHECK VARIANCE: ' + fmtMoney(bp.unexplainedDiffCents, ccy);

        for (const element of document.querySelectorAll('[data-result-only]')) element.hidden = false;

        const kpis = [
          ['Statement Closing Balance', fmtMoney(bp.statementClosingCents, ccy)],
          ['AP Ledger Closing Balance', fmtMoney(bp.ledgerClosingCents, ccy)],
          ['Net Balance Gap Explained', fmtMoney(bp.targetGapCents, ccy)],
          ['Missing Bills in Ledger', '+' + fmtMoney(bp.missingInvoicesCents, ccy)],
          ['Duplicate Vendor Charges', '+' + fmtMoney(bp.duplicateChargesCents, ccy)],
          ['Unapplied Credit Notes', '-' + fmtMoney(bp.unappliedCreditsCents, ccy)],
          ['Payments in Transit', '+' + fmtMoney(bp.paymentsInTransitCents, ccy)],
          ['Matched Fee/FX Variances', fmtMoney(bp.amountVariancesCents, ccy)],
        ];
        document.getElementById('kpi-grid').innerHTML = kpis.map(([lbl, val]) =>
          '<div class="kpi"><span class="kpi-label">' + esc(lbl) + '</span><span class="kpi-val">' + esc(val) + '</span></div>'
        ).join('');

        const warningBox = document.getElementById('reconciliation-warnings');
        warningBox.textContent = (result.warnings || []).join(' ');
        warningBox.hidden = !warningBox.textContent;
        const otherAdj = bp.otherAdjustmentsCents || 0;
        const exclAdj = bp.excludedItemsCents || 0;
        document.getElementById('equation-strip').textContent =
          'Balance Proof: Missing (' + fmtMoney(bp.missingInvoicesCents, ccy) + ') + Duplicate Charges (' +
          fmtMoney(bp.duplicateChargesCents, ccy) + ') - Unapplied Credits (' + fmtMoney(bp.unappliedCreditsCents, ccy) +
          ') + Payments in Transit (' + fmtMoney(bp.paymentsInTransitCents, ccy) + ') + Line Variances (' +
          fmtMoney(bp.amountVariancesCents, ccy) + ')' +
          (otherAdj !== 0 ? ' + Opening/Other (' + fmtMoney(otherAdj, ccy) + ')' : '') +
          (exclAdj !== 0 ? ' + Excluded (' + fmtMoney(exclAdj, ccy) + ')' : '') +
          ' == ' + fmtMoney(bp.explainedGapCents, ccy) +
          ' (Statement ' + fmtMoney(bp.statementClosingCents, ccy) + ' - Ledger ' + fmtMoney(bp.ledgerClosingCents, ccy) + ')';

        // Exceptions Table
        document.getElementById('count-exceptions').textContent = String(result.unmatched.length);
        const excEmpty = document.getElementById('exceptions-empty');
        const excWrap = document.getElementById('exceptions-table-wrap');
        if (result.unmatched.length === 0) {
          excEmpty.hidden = false;
          excEmpty.textContent = 'Zero unmatched items — every supplier statement line and AP ledger entry matched cleanly!';
          excWrap.hidden = true;
        } else {
          excEmpty.hidden = true;
          excWrap.hidden = false;
          document.getElementById('exceptions-tbody').innerHTML = result.unmatched.map((u) => {
            const tagClass =
              u.kind === 'MISSING_IN_LEDGER' || u.kind === 'DUPLICATE_SUPPLIER_CHARGE'
                ? 'tag-crimson'
                : u.kind === 'UNAPPLIED_CREDIT_NOTE'
                  ? 'tag-emerald'
                  : 'tag-amber';
            const cutoffBadge = u.withinCutoffRule
              ? ' <span class="tag tag-emerald">WITHIN ' + u.withinCutoffRule.daysFromCutoff + 'D CUTOFF RULE</span>'
              : '';
            const signPrefix = u.gapContributionCents >= 0 ? '+' : '';
            return '<tr>' +
              '<th scope="row">' + esc(u.line.reference) + '</th>' +
              '<td><span class="tag ' + tagClass + '">' + esc(resultLabel(u.kind)) + '</span>' + cutoffBadge + '</td>' +
              '<td>' + esc(u.line.date) + ' • ' + esc(u.side) + '</td>' +
              '<td class="num">' + esc(fmtMoney(u.line.amountCents, ccy)) + '</td>' +
              '<td class="num">' + esc(signPrefix + fmtMoney(u.gapContributionCents, ccy)) + '</td>' +
              '<td>' + esc(u.recommendedAction) + '</td>' +
            '</tr>';
          }).join('');
        }

        // Matches Table
        document.getElementById('count-matches').textContent = String(result.matches.length);
        const matEmpty = document.getElementById('matches-empty');
        const matWrap = document.getElementById('matches-table-wrap');
        if (result.matches.length === 0) {
          matEmpty.hidden = false;
          matWrap.hidden = true;
        } else {
          matEmpty.hidden = true;
          matWrap.hidden = false;
          document.getElementById('matches-tbody').innerHTML = result.matches.map((m) => {
            const sRefs = m.statementLines.map((s) => s.reference).join(', ') || '—';
            const lRefs = m.ledgerLines.map((l) => l.reference).join(', ') || '—';
            const tagCls = m.varianceCents === 0 ? 'tag-emerald' : (m.autoResolvedByRule ? 'tag-blue' : 'tag-amber');
            const statusText = resultLabel(m.pass) + (m.discrepancyKind === 'NONE' ? '' : ' • ' + resultLabel(m.discrepancyKind));
            const ruleTag = m.autoResolvedByRule
              ? ' <span class="tag tag-emerald">AUTO → ' + esc(m.autoResolvedByRule.account) + '</span>'
              : '';
            return '<tr>' +
              '<th scope="row">' + esc(sRefs) + '</th>' +
              '<td style="font-family:var(--mono);">' + esc(lRefs) + '</td>' +
              '<td><span class="tag ' + tagCls + '">' + esc(statusText) + '</span>' + ruleTag + '</td>' +
              '<td class="num">' + esc(fmtMoney(m.statementNetCents, ccy)) + '</td>' +
              '<td class="num">' + esc(fmtMoney(m.ledgerNetCents, ccy)) + '</td>' +
              '<td class="num">' + esc(fmtMoney(m.varianceCents, ccy)) + '</td>' +
              '<td>' + esc(m.explanation.replace(/^FUZZY_REF_MATCH: /, '')) + '</td>' +
            '</tr>';
          }).join('');
        }
      }

      async function executeReconciliation(autoPreview = false) {
        const statementCsv = elStmt.value.trim();
        const ledgerCsv = elLedger.value.trim();
        const stmtRows = statementCsv.split(/\\r?\\n/).filter(line => line.trim()).length;
        const ledgerRows = ledgerCsv.split(/\\r?\\n/).filter(line => line.trim()).length;
        if (stmtRows < 2 || ledgerRows < 2) {
          const targetEl = stmtRows < 2 ? elStmt : elLedger;
          const missingPane = stmtRows < 2 ? 'Supplier Statement' : 'AP Ledger';
          setStatus(missingPane + ' needs a header row and at least 1 data row below it (for example: date,ref,amount and 2026-03-31,INV-1001,1250.00), or pick a one-click sample above.', 'error');
          if (targetEl && typeof targetEl.focus === 'function') targetEl.focus();
          return;
        }

        const runButtons = document.querySelectorAll('[data-preset], #btn-run-reconcile');
        runButtons.forEach(button => { button.disabled = true; });
        setStatus('Running 5-pass integer-cent matcher and verifying closing balance equation...', 'neutral');
        try {
          await ensureWorkspaceReady();
          const extractedSample = statementCsv === extractedSampleCsv &&
            Object.values(boot.ledgers).some(ledger => ledger.csv === ledgerCsv);
          const resp = await fetch('/api/v1/reconcile', {
            method: 'POST',
            credentials: 'same-origin',
            headers: {
              'Content-Type': 'application/json',
              'X-Workspace-Id': workspaceId,
              ...(autoPreview === true || internalRun ? { 'X-PiStack-Internal': '1' } : {}),
              ...(extractedSample ? { 'X-PiStack-Sample': '1' } : {}),
            },
            body: JSON.stringify({
              vendorName: elVendor.value.trim() || 'Supplier',
              currency: elCurrency.value,
              statementCutoffDate: (userEditedCutoff || (statementCsv === loadedPreset?.statementCsv && ledgerCsv === loadedPreset?.ledgerCsv)) ? (elCutoff.value || undefined) : undefined,
              forceLedgerFormat: elFormat.value === 'AUTO' ? undefined : elFormat.value,
              statementCsv,
              ledgerCsv,
              importId: extractedMeta?.importId || undefined,
              statementOpeningCents: extractedMeta ? extractedMeta.openingBalanceCents : undefined,
              sessionId: currentSessionId || undefined,
              isDemo: statementCsv === loadedPreset?.statementCsv && ledgerCsv === loadedPreset.ledgerCsv,
            }),
          });

          const data = await resp.json();
          if (!resp.ok || !data.ok) {
            renderEntitlement(data.entitlement);
            setStatus(data.message || data.error || 'Reconciliation request could not complete.', 'error');
            if (resp.status === 402) {
              const pack = document.createElement('a');
              pack.href = '${PACK19_CHECKOUT_URL}';
              pack.textContent = 'Buy $19 One-Time Pack (No renewal)';
              const upgrade = document.createElement('a');
              upgrade.href = '${PRO_CHECKOUT_URL}';
              upgrade.textContent = 'Or Go Pro ($49/month)';
              elStatus.append(' ', pack, ' · ', upgrade);
              elStatus.scrollIntoView({ block: 'center' });
            }
            return;
          }

          useOwn.hidden = !(loadedPreset && elStmt.value === loadedPreset.statementCsv && elLedger.value === loadedPreset.ledgerCsv);
          currentSessionId = data.sessionId;
          currentRevision = data.revision || 1;
          try { sessionStorage.setItem('clearrecon_active_session_' + workspaceId, currentSessionId); } catch {}
          renderEntitlement(data.entitlement);
          renderVendorRules(data.vendorRules);
          renderReconciliation(data.result);
          if (tabs[2] && tabs[2].getAttribute('aria-selected') === 'true') {
            mountStreamingAssistant();
          }
          setStatus(data.result.summary.matchedGroupsCount + ' groups matched · ' +
            data.result.unmatched.length + ' discrepancies · ' + document.getElementById('proof-badge').textContent,
            data.result.balanceProof.isPennyExact ? 'ok' : 'error');
          elStatus.scrollIntoView({ block: 'start' });
        } catch (err) {
          setStatus('Network error while calling reconciliation engine: ' + (err && err.message ? err.message : String(err)), 'error');
        } finally {
          runButtons.forEach(button => { button.disabled = false; });
        }
      }

      function loadPreset(name, run, autoPreview = false) {
        if (!Object.hasOwn(boot.ledgers, name)) return;
        const ledger = boot.ledgers[name];
        elVendor.value = boot.demoVendorName;
        const inRupees = name === 'tally' && Boolean(boot.tallyStatementCsv);
        elCurrency.value = inRupees ? 'INR' : boot.demoCurrency;
        elCutoff.value = boot.demoCutoffDate;
        elFormat.value = ledger.format;
        elStmt.value = inRupees ? boot.tallyStatementCsv : boot.demoStatementCsv;
        elLedger.value = ledger.csv;
        loadedPreset = { statementCsv: elStmt.value, ledgerCsv: elLedger.value };
        currentSessionId = null;
        if (run) executeReconciliation(autoPreview);
        else setStatus(ledger.label + ' sample loaded. Run reconciliation to check the closing balance.');
      }

      document.querySelectorAll('[data-preset]').forEach(button => {
        button.addEventListener('click', () => loadPreset(button.dataset.preset, true));
      });
      document.getElementById('btn-run-reconcile').addEventListener('click', executeReconciliation);

      // Raw Unstructured Statement Extractor Modal
      const rawDlg = document.getElementById('raw-extract-dialog');
      const rawTextarea = document.getElementById('raw-statement-textarea');
      const extractFeedback = document.getElementById('extract-feedback');

      document.getElementById('btn-fill-raw-demo').addEventListener('click', () => {
        rawTextarea.value = boot.demoRawStatementText;
        document.getElementById('btn-run-extract').click();
      });

      document.getElementById('btn-run-extract').addEventListener('click', async () => {
        const rawText = rawTextarea.value.trim();
        if (!rawText) {
          extractFeedback.hidden = false;
          extractFeedback.setAttribute('data-tone', 'error');
          extractFeedback.textContent = 'Paste statement text or choose “Run sample DHL PDF extraction” for a one-click sample.';
          return;
        }
        extractFeedback.hidden = false;
        extractFeedback.removeAttribute('data-tone');
        extractFeedback.textContent = 'Extracting structured lines and verifying Opening + Lines == Closing Balance...';

        try {
          await ensureWorkspaceReady();
          const resp = await fetch('/api/v1/extract-statement', {
            method: 'POST',
            credentials: 'same-origin',
            headers: {
              ...(internalRun ? { 'X-PiStack-Internal': '1' } : {}),
              'Content-Type': 'application/json',
              'X-Workspace-Id': workspaceId,
            },
            body: JSON.stringify({
              rawText,
              defaultCurrency: elCurrency.value,
            }),
          });
          const data = await resp.json();
          if (!resp.ok || !data.ok) {
            extractFeedback.setAttribute('data-tone', 'error');
            extractFeedback.textContent = data.error || 'Could not extract statement lines from provided text.';
            return;
          }

          const ext = data.extracted;
          if (ext.vendorName) elVendor.value = ext.vendorName;
          if (ext.currency) elCurrency.value = ext.currency;
          if (ext.statementCutoffDate) elCutoff.value = ext.statementCutoffDate;

          const csvRows = ['Date,Document Ref,Type,Debit,Credit,Currency,Description'];
          for (const l of ext.lines) {
            const dr = l.type === 'INVOICE' ? (l.amountCents / 100).toFixed(2) : '';
            const cr = l.type !== 'INVOICE' ? (l.amountCents / 100).toFixed(2) : '';
            csvRows.push([
              csvEscapeCell(l.date),
              csvEscapeCell(l.reference),
              csvEscapeCell(l.type),
              dr,
              cr,
              csvEscapeCell(l.currency),
              csvEscapeCell(l.description || ''),
            ].join(','));
          }
          elStmt.value = csvRows.join('\\n');
          extractedMeta = {
            importId: ext.importId || null,
            openingBalanceCents: ext.openingBalanceCents || 0,
            extractedClosingBalanceCents: ext.extractedClosingBalanceCents,
          };
          extractedSampleCsv = rawText === boot.demoRawStatementText ? elStmt.value : null;
          renderEntitlement(data.entitlement);
          rawDlg.close();
          setStatus(
            'Extracted ' + ext.lines.length + ' statement line(s)' +
            (ext.vendorName ? ' for ' + ext.vendorName : '') +
            ' via ' + ext.extractionMethod +
            ' • Balance equation verified: ' + String(ext.balanceEquationVerified) +
            ' (Closing ' + fmtMoney(ext.computedClosingBalanceCents, ext.currency) + '). Click “Reconcile statement & prove closing balance” to compare against your ledger.',
            'ok'
          );
        } catch (err) {
          extractFeedback.setAttribute('data-tone', 'error');
          extractFeedback.textContent = 'Extractor request failed: ' + (err && err.message ? err.message : String(err));
        }
      });

      // Dispute Packet creation
      const disputeDlg = document.getElementById('dispute-dialog');
      btnDispute.addEventListener('click', async () => {
        if (!currentSessionId && !currentResult) return;
        setStatus('Generating shareable read-only supplier dispute and missing-invoice request packet...', 'neutral');
        try {
          await ensureWorkspaceReady();
          const resp = await fetch('/api/v1/disputes', {
            method: 'POST',
            credentials: 'same-origin',
            headers: {
              ...(internalRun ? { 'X-PiStack-Internal': '1' } : {}),
              'Content-Type': 'application/json',
              'X-Workspace-Id': workspaceId,
            },
            body: JSON.stringify({
              sessionId: currentSessionId,
              companyName: 'Accounts Payable Team',
            }),
          });
          const data = await resp.json();
          if (!resp.ok || !data.ok) {
            setStatus(data.error || 'Could not generate supplier dispute packet.', 'error');
            return;
          }
          const shareUrl = data.shareUrl;
          document.getElementById('dispute-url-field').value = shareUrl;
          document.getElementById('dispute-preview').onclick = () => window.open(shareUrl, '_blank', 'noopener');
          disputeDlg.showModal();
          setStatus('Shareable supplier dispute packet created and penny-verified: ' + shareUrl, 'ok');
          showExportUpgrade('dispute-packet', currentResult);
        } catch (err) {
          setStatus('Failed to create dispute packet: ' + (err && err.message ? err.message : String(err)), 'error');
        }
      });

      // CSV Export
      btnExport.addEventListener('click', async () => {
        if (!currentSessionId && !currentResult) return;
        const target = document.getElementById('export-target-select').value;
        try {
          await ensureWorkspaceReady();
          const resp = await fetch('/api/v1/export-csv', {
            method: 'POST',
            credentials: 'same-origin',
            headers: {
              'Content-Type': 'application/json',
              'X-Workspace-Id': workspaceId,
            },
            body: JSON.stringify({
              sessionId: currentSessionId,
              target,
            }),
          });
          if (!resp.ok) {
            if (resp.status === 402) {
              setStatus('ERP CSV export requires a $19 One-Time Pack or Pro. ', 'neutral');
              const pack = document.createElement('a');
              pack.href = '${PACK19_CHECKOUT_URL}';
              pack.textContent = 'Buy $19 One-Time Pack';
              const link = document.createElement('a');
              link.href = '${PRO_CHECKOUT_URL}';
              link.textContent = 'Or Go Pro · $49/month';
              elStatus.append(pack, ' · ', link);
              elStatus.scrollIntoView({ block: 'center' });
            } else setStatus('Could not export ERP missing-bills CSV.', 'error');
            return;
          }
          const csvBlob = await resp.blob();
          const exclCredits = Number(resp.headers.get('X-ClearRecon-Excluded-Credits') || '0');
          const exclUnapproved = Number(resp.headers.get('X-ClearRecon-Excluded-Unapproved') || '0');
          const dlUrl = URL.createObjectURL(csvBlob);
          const a = document.createElement('a');
          a.href = dlUrl;
          a.download = 'clearrecon-' + target.toLowerCase() + '-adjustments.csv';
          document.body.append(a);
          a.click();
          a.remove();
          URL.revokeObjectURL(dlUrl);
          const notes = [];
          if (exclCredits > 0) notes.push(exclCredits + ' credit/negative row(s) excluded per ' + target + ' bill import rules');
          if (exclUnapproved > 0) notes.push(exclUnapproved + ' unapproved item(s) kept in Review Schedule');
          setStatus('Downloaded ' + target + ' posting-authorized CSV.' + (notes.length ? ' (' + notes.join('; ') + ')' : ''), 'ok');
        } catch (err) {
          setStatus('CSV download failed: ' + (err && err.message ? err.message : String(err)), 'error');
        }
      });

      // Close-ready Deliverable Downloads & Live Assistant Trigger
      async function downloadPostBlob(url, payload, fallbackFilename, successMsg) {
        await ensureWorkspaceReady();
        const resp = await fetch(url, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json', 'X-Workspace-Id': workspaceId },
          body: JSON.stringify(payload),
        });
        if (!resp.ok) {
          const err = await resp.json().catch(() => ({}));
          setStatus(err.error || 'Export failed.', 'error');
          return;
        }
        const blob = await resp.blob();
        const disp = resp.headers.get('Content-Disposition') || '';
        const fnMatch = disp.match(/filename="([^"]+)"/);
        const dlUrl = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = dlUrl;
        a.download = fnMatch ? fnMatch[1] : fallbackFilename;
        document.body.append(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(dlUrl);
        setStatus(successMsg, 'ok');
      }

      document.getElementById('btn-export-workpaper')?.addEventListener('click', () => {
        if (!currentSessionId) return;
        downloadPostBlob('/api/v1/export-workpaper', { sessionId: currentSessionId }, 'clearrecon-workpaper.xlsx', 'Downloaded formula-live 4-tab Excel tie-out workpaper (.xlsx).');
      });

      document.getElementById('btn-export-inquiry')?.addEventListener('click', () => {
        if (!currentSessionId) return;
        downloadPostBlob('/api/v1/export-inquiry-email', { sessionId: currentSessionId, companyName: 'Accounts Payable Team', includeShareLink: true }, 'clearrecon-supplier-inquiry.eml', 'Downloaded supplier-ready exception inquiry email draft (.eml).');
      });

      document.getElementById('btn-export-review-csv')?.addEventListener('click', () => {
        if (!currentSessionId) return;
        downloadPostBlob('/api/v1/export-csv', { sessionId: currentSessionId, target: document.getElementById('export-target-select').value, mode: 'REVIEW' }, 'clearrecon-review-schedule.csv', 'Downloaded AP exceptions review schedule (.csv).');
      });

      document.getElementById('btn-open-assistant')?.addEventListener('click', () => {
        selectTab(2, true);
        mountStreamingAssistant();
        document.getElementById('panel-assistant')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });

      const params = new URLSearchParams(location.search);
      const internalRun = ${JSON.stringify(internalQueryMarkers)}.some(name => params.getAll(name).includes("1"));
      const activatedKey = 'clearrecon_activated_' + workspaceId;
      if (localStorage.getItem(activatedKey) === '1') {
        const initialPlan = elEntitlement.textContent;
        fetch('/api/v1/workspace', { headers: { 'X-Workspace-Id': workspaceId } })
          .then(response => response.ok ? response.json() : null)
          .then(data => {
            if (data && elEntitlement.textContent === initialPlan) renderEntitlement(data.entitlement);
          })
          .catch(() => {}); // Reconciliation also refreshes the plan.
      }

      const checkoutSuccessBanner = document.getElementById('checkout-success-banner');
      const checkoutSuccessDismiss = document.getElementById('checkout-success-dismiss');
      if (checkoutSuccessDismiss && checkoutSuccessBanner) {
        checkoutSuccessDismiss.addEventListener('click', () => {
          checkoutSuccessBanner.hidden = true;
        });
      }
      const license = document.getElementById('license');
      const licenseKey = document.getElementById('license-key');
      const licenseStatus = document.getElementById('license-status');
      const receipt = document.getElementById('receipt-form');
      const receiptId = document.getElementById('receipt-id');
      const email = document.getElementById('receipt-email');
      const returningId = params.get('checkout_id') || params.get('order_id');
      if (returningId) {
        params.delete('checkout_id');
        params.delete('order_id');
        history.replaceState(null, '', location.pathname + (params.size ? '?' + params : '') + location.hash);
      }
      if (params.get('checkout') === 'canceled') {
        checkoutSuccessBanner.hidden = false;
        checkoutSuccessBanner.querySelector('strong').textContent = 'Checkout canceled';
        checkoutSuccessBanner.querySelector('p').textContent = 'Continue reconciling here or return to pricing when ready.';
      } else if (params.get('checkout') === 'success' || returningId) {
        checkoutSuccessBanner.hidden = false;
        license.open = true;
        receiptId.value = returningId || '';
        (returningId ? email : licenseKey).focus();
      } else if (params.get('import') === '1') {
        elStmt.focus();
        elStmt.scrollIntoView({ block: 'center' });
        setStatus('Paste your supplier statement and AP ledger, then run reconciliation.');
      }
      license.addEventListener('submit', async (event) => {
        event.preventDefault();
        const byReceipt = event.target === receipt;
        const button = event.target.querySelector('button');
        button.disabled = true;
        licenseStatus.textContent = 'Verifying purchase…';
        try {
          await ensureWorkspaceReady();
          const response = await fetch('/api/v1/billing/activate-license', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json', 'X-Workspace-Id': workspaceId },
            body: JSON.stringify(byReceipt ? { receiptId: receiptId.value.trim(), email: email.value.trim() } : { licenseKey: licenseKey.value.trim() }),
          });
          const data = await response.json();
          if (!response.ok || !data.ok) {
            licenseStatus.textContent = data.error || 'Activation failed. Please try again.';
            (byReceipt ? receiptId : licenseKey).select();
            return;
          }
          receipt.reset();
          licenseKey.value = '';
          checkoutSuccessBanner.hidden = true;
          if (data.plan === 'pack19') {
            elEntitlement.textContent = '$19 pack credits remaining: ' + data.packCreditsRemaining;
            licenseStatus.textContent = 'Pack receipt verified for this workspace.';
          } else {
            renderEntitlement({ plan: 'PRO' });
            licenseStatus.textContent = 'Pro is active for this workspace.';
          }
          localStorage.setItem(activatedKey, '1');
        } catch {
          licenseStatus.textContent = 'Could not verify your purchase. Please try again.';
        } finally {
          button.disabled = false;
        }
      });

      const preset = (params.get('preset') || (params.get('demo') ? 'xero' : '')).toLowerCase();
      if (preset) loadPreset(preset === 'demo' ? 'xero' : preset, true, true);
      else if (boot.preset) loadPreset(boot.preset, false);
    })();
  </script>
  <script defer src="https://ops.pistacks.com/beacon.js" data-app="clearrecon"></script>
</body>
</html>`;
}

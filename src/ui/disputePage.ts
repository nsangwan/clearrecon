import type { DisputePacket } from "../do/workspaceStore";
import { formatCents } from "../engine/money";

function esc(val: string | undefined | null): string {
  if (!val) return "";
  return val
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function renderDisputePacketHtml(packet: DisputePacket, publicBaseUrl: string): string {
  const ccy = packet.currency;
  const missingTotal = packet.missingInvoices.reduce((a, b) => a + b.amountCents, 0);
  const dupTotal = packet.duplicateCharges.reduce((a, b) => a + b.amountCents, 0);
  const creditTotal = packet.unappliedCredits.reduce((a, b) => a + b.amountCents, 0);

  const missingRowsHtml =
    packet.missingInvoices.length === 0
      ? `<tr><td colspan="4">No missing invoice copies are currently needed for this statement period.</td></tr>`
      : packet.missingInvoices
          .map(
            (m) => `<tr>
              <th scope="row">${esc(m.reference)}</th>
              <td>${esc(m.date)}</td>
              <td class="num">${esc(formatCents(m.amountCents, ccy))}</td>
              <td>${esc(m.description ? `${m.description} — ${m.note}` : m.note)}</td>
            </tr>`
          )
          .join("");

  const disputedRowsHtml = [
    ...packet.duplicateCharges.map(
      (d) => `<tr>
        <th scope="row">${esc(d.reference)}</th>
        <td><span class="badge badge-crimson">DUPLICATE CHARGE</span></td>
        <td>${esc(d.date)}</td>
        <td class="num">${esc(formatCents(d.amountCents, ccy))}</td>
        <td>${esc(d.note)}</td>
      </tr>`
    ),
    ...packet.unappliedCredits.map(
      (c) => `<tr>
        <th scope="row">${esc(c.reference)}</th>
        <td><span class="badge badge-emerald">UNAPPLIED CREDIT NOTE</span></td>
        <td>${esc(c.date)}</td>
        <td class="num">-${esc(formatCents(c.amountCents, ccy))}</td>
        <td>${esc(c.note)}</td>
      </tr>`
    ),
    ...packet.amountVariances.map(
      (v) => `<tr>
        <th scope="row">${esc(v.reference)}</th>
        <td><span class="badge badge-amber">${esc(v.discrepancyKind)}</span></td>
        <td>${esc(v.date)}</td>
        <td class="num">${esc(formatCents(v.varianceCents, ccy))}</td>
        <td>${esc(v.explanation)}</td>
      </tr>`
    ),
    ...packet.paymentsInTransit.map(
      (p) => `<tr>
        <th scope="row">${esc(p.reference)}</th>
        <td><span class="badge badge-blue">PAYMENT IN TRANSIT</span></td>
        <td>${esc(p.date)}</td>
        <td class="num">${esc(formatCents(p.amountCents, ccy))}</td>
        <td>${esc(p.note)}</td>
      </tr>`
    ),
  ].join("");

  const responsesHtml =
    packet.supplierResponses.length === 0
      ? `<div class="empty-note" id="empty-responses">No supplier responses logged yet — click one of the quick response buttons below to notify ${esc(packet.companyName)} immediately.</div>`
      : packet.supplierResponses
          .map(
            (r) => `<div class="resp-item">
              <div class="resp-meta"><strong>${esc(r.authorName)}</strong> • <span class="badge badge-emerald">${esc(r.statusTag)}</span> • ${esc(r.createdAt.slice(0, 16).replace("T", " "))} UTC</div>
              <div>${esc(r.message)}</div>
            </div>`
          )
          .join("");

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Supplier Statement Reconciliation &amp; Copy Request — ${esc(packet.vendorName)} | ClearRecon</title>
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
    body {
      margin: 0;
      font-family: var(--sans);
      background: var(--bg);
      color: var(--ink);
      line-height: 1.5;
    }
    .packet-wrap {
      max-inline-size: 1020px;
      margin-inline: auto;
      padding: 1.75rem 1.25rem 3rem;
      display: grid;
      gap: 1.25rem;
    }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 1.35rem;
    }
    .header-grid {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      gap: 1rem;
      border-block-end: 1px solid var(--border);
      padding-block-end: 1rem;
      margin-block-end: 1rem;
    }
    h1 { margin: 0 0 0.3rem; font-size: 1.35rem; }
    h2 { margin: 0 0 0.65rem; font-size: 1.05rem; }
    .summary-strip {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(175px, 1fr));
      gap: 0.75rem;
    }
    .stat {
      background: #f1f5f9;
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 0.7rem 0.85rem;
    }
    .stat-lbl { font-size: 0.76rem; color: var(--muted); display: block; }
    .stat-val { font-family: var(--mono); font-variant-numeric: tabular-nums; font-weight: 700; font-size: 1.08rem; }
    .table-wrapper { overflow-x: auto; border: 1px solid var(--border); border-radius: 8px; }
    table { inline-size: 100%; border-collapse: collapse; font-size: 0.86rem; }
    caption { text-align: start; padding: 0.6rem 0.85rem; background: #f1f5f9; font-weight: 600; font-size: 0.82rem; color: var(--muted); border-block-end: 1px solid var(--border); }
    th, td { padding: 0.65rem 0.85rem; text-align: start; border-block-end: 1px solid #e2e8f0; }
    tbody th { font-family: var(--mono); }
    .num { font-family: var(--mono); font-variant-numeric: tabular-nums; text-align: end; white-space: nowrap; }
    .badge { font-family: var(--mono); font-size: 0.72rem; font-weight: 700; padding: 0.18rem 0.5rem; border-radius: 5px; }
    .badge-crimson { background: #fef2f2; color: #b91c1c; border: 1px solid #fca5a5; }
    .badge-emerald { background: #ecfdf5; color: #047857; border: 1px solid #6ee7b7; }
    .badge-amber { background: #fffbeb; color: #b45309; border: 1px solid #fcd34d; }
    .badge-blue { background: #eff6ff; color: #1d4ed8; border: 1px solid #93c5fd; }
    .btn {
      appearance: none;
      border: 1px solid #94a3b8;
      background: #ffffff;
      color: var(--ink);
      font-family: inherit;
      font-size: 0.85rem;
      font-weight: 600;
      padding: 0.58rem 0.9rem;
      border-radius: 7px;
      cursor: pointer;
    }
    .btn-primary { background: var(--accent); border-color: var(--accent); color: #ffffff; }
    .resp-item { border: 1px solid var(--border); border-radius: 8px; padding: 0.75rem 0.9rem; background: #f8fafc; margin-block-end: 0.55rem; font-size: 0.87rem; }
    .resp-meta { font-size: 0.78rem; color: var(--muted); margin-block-end: 0.25rem; }
    .empty-note { padding: 0.8rem; background: #f1f5f9; border-radius: 7px; font-size: 0.85rem; color: var(--muted); }
    .viral-banner {
      background: #0f172a;
      color: #f8fafc;
      border-radius: 10px;
      padding: 1.1rem 1.35rem;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 1rem;
    }
    .viral-banner a {
      color: #0f172a;
      background: #34d399;
      text-decoration: none;
      font-weight: 700;
      font-size: 0.86rem;
      padding: 0.55rem 0.95rem;
      border-radius: 7px;
    }
    @media print {
      .no-print { display: none !important; }
      body { background: #ffffff; }
    }
  </style>
</head>
<body>
  <main class="packet-wrap">
    <section class="card">
      <div class="header-grid">
        <div>
          <span class="badge badge-emerald">PENNY-VERIFIED STATEMENT AUDIT PACKET</span>
          <h1 style="margin-block-start:0.45rem;">Supplier Statement Query &amp; Copy Request: ${esc(packet.vendorName)}</h1>
          <p style="margin:0; color:var(--muted); font-size:0.88rem;">
            Prepared by <strong>${esc(packet.companyName)}</strong> • Statement Cutoff: <strong>${esc(packet.statementCutoffDate)}</strong> • Packet ID: <code>${esc(packet.shareToken)}</code>
          </p>
        </div>
        <div class="no-print">
          <button type="button" onclick="window.print()" class="btn">
            Print or save PDF copy of this reconciliation packet for AR records
          </button>
        </div>
      </div>

      <div class="summary-strip">
        <div class="stat">
          <span class="stat-lbl">Supplier Statement Balance</span>
          <span class="stat-val">${esc(formatCents(packet.statementClosingCents, ccy))}</span>
        </div>
        <div class="stat">
          <span class="stat-lbl">${esc(packet.companyName)} AP Balance</span>
          <span class="stat-val">${esc(formatCents(packet.ledgerClosingCents, ccy))}</span>
        </div>
        <div class="stat">
          <span class="stat-lbl">Net Explained Difference</span>
          <span class="stat-val">${esc(formatCents(packet.netGapCents, ccy))}</span>
        </div>
        <div class="stat">
          <span class="stat-lbl">Missing Invoice Copies Needed</span>
          <span class="stat-val">${packet.missingInvoices.length} (${esc(formatCents(missingTotal, ccy))})</span>
        </div>
        <div class="stat">
          <span class="stat-lbl">Duplicate / Credit Adjustments</span>
          <span class="stat-val">${esc(formatCents(dupTotal - creditTotal, ccy))}</span>
        </div>
      </div>
    </section>

    <section class="card">
      <h2>1. Missing Invoices — Please Send PDF Tax Invoice Copies (${packet.missingInvoices.length})</h2>
      <p style="margin:0 0 0.8rem; font-size:0.86rem; color:var(--muted);">These invoices appear on your statement but were never received by our Accounts Payable inbox. Please email PDF copies so we can approve and include them in the next payment run.</p>
      <div class="table-wrapper" tabindex="0" role="region" aria-labelledby="missing-tbl-cap">
        <table>
          <caption id="missing-tbl-cap">Invoices billed on supplier statement that require PDF copies before AP entry</caption>
          <thead>
            <tr>
              <th scope="col">Invoice Reference</th>
              <th scope="col">Statement Date</th>
              <th scope="col" class="num">Billed Amount</th>
              <th scope="col">Requested Action from Supplier AR</th>
            </tr>
          </thead>
          <tbody>${missingRowsHtml}</tbody>
        </table>
      </div>
    </section>

    <section class="card">
      <h2>2. Disputed Duplicate Charges, Unapplied Credits, Variances &amp; Remittances in Transit</h2>
      <div class="table-wrapper" tabindex="0" role="region" aria-labelledby="disputed-tbl-cap">
        <table>
          <caption id="disputed-tbl-cap">Line-by-line items explaining the remaining difference between your statement and our AP ledger</caption>
          <thead>
            <tr>
              <th scope="col">Document Ref</th>
              <th scope="col">Status Category</th>
              <th scope="col">Date</th>
              <th scope="col" class="num">Amount / Variance</th>
              <th scope="col">Reconciliation Detail</th>
            </tr>
          </thead>
          <tbody>${disputedRowsHtml || `<tr><td colspan="5">No disputed duplicates, variances, or unapplied credit notes on this statement.</td></tr>`}</tbody>
        </table>
      </div>
    </section>

    <section class="card no-print">
      <h2>3. 1-Click Supplier AR Response Log</h2>
      <p style="margin:0 0 0.75rem; font-size:0.86rem; color:var(--muted);">Click a quick status update below or leave a note with tracking/credit memo numbers so ${esc(packet.companyName)} can close month-end immediately.</p>

      <div id="responses-container" style="margin-block-end:0.9rem;">${responsesHtml}</div>

      <div style="display:flex; flex-wrap:wrap; gap:0.55rem; margin-block-end:0.85rem;">
        <button type="button" class="btn" data-quick-tag="PDF_SENT" data-quick-msg="All requested missing PDF invoice copies have been emailed to Accounts Payable.">
          1-Click Reply: Confirm missing PDF invoice copies were emailed to AP
        </button>
        <button type="button" class="btn" data-quick-tag="CREDIT_ISSUED" data-quick-msg="Confirmed duplicate charge — offsetting credit memo has been issued on your account.">
          1-Click Reply: Confirm duplicate charge was credited on supplier account
        </button>
        <button type="button" class="btn" data-quick-tag="PAYMENT_LOCATED" data-quick-msg="Located your payment in transit and applied it against open invoices.">
          1-Click Reply: Confirm payment in transit was located and applied
        </button>
      </div>

      <form id="supplier-note-form" style="display:grid; gap:0.65rem;">
        <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(220px, 1fr)); gap:0.65rem;">
          <div>
            <label for="author-name" style="display:block; font-size:0.8rem; font-weight:600; margin-block-end:0.25rem;">Your name or AR desk identifier</label>
            <input id="author-name" type="text" placeholder="e.g. Sarah Jenkins — DHL Collections" style="inline-size:100%; padding:0.5rem 0.7rem; border:1px solid var(--border); border-radius:7px;">
          </div>
          <div>
            <label for="status-tag" style="display:block; font-size:0.8rem; font-weight:600; margin-block-end:0.25rem;">Response category for bookkeeper queue</label>
            <select id="status-tag" style="inline-size:100%; padding:0.5rem 0.7rem; border:1px solid var(--border); border-radius:7px;">
              <option value="PDF_SENT">PDF Invoice Copies Sent</option>
              <option value="CREDIT_ISSUED">Credit Note Issued for Disputed Charge</option>
              <option value="PAYMENT_LOCATED">Remittance Located &amp; Applied</option>
              <option value="GENERAL_NOTE">General AR Clarification Note</option>
            </select>
          </div>
        </div>
        <div>
          <label for="note-message" style="display:block; font-size:0.8rem; font-weight:600; margin-block-end:0.25rem;">Supplier response details (credit note number, dispatch date, or comment)</label>
          <input id="note-message" type="text" required placeholder="e.g. Sent PDFs for INV-00914 and INV-00918; credit CN-0099 voids duplicate INV-00842." style="inline-size:100%; padding:0.55rem 0.7rem; border:1px solid var(--border); border-radius:7px;">
        </div>
        <div>
          <button type="submit" class="btn btn-primary">
            Post supplier response to packet — updates the AP bookkeeper’s reconciliation record
          </button>
        </div>
      </form>
    </section>

    <aside class="viral-banner">
      <div>
        <strong>Prepared &amp; penny-verified with ClearRecon</strong>
        <div style="font-size:0.83rem; color:#cbd5e1;">Reconcile messy vendor PDF &amp; CSV statements against Xero, QuickBooks, Tally, Zoho Books, and Google Sheets in 10 seconds.</div>
      </div>
      <a href="${esc(publicBaseUrl)}/">Try ClearRecon Free (1st Statement Instant, Zero Signup)</a>
    </aside>
  </main>

  <script>
    (() => {
      const token = ${JSON.stringify(packet.shareToken)};
      const container = document.getElementById('responses-container');
      const authorInput = document.getElementById('author-name');
      const tagSelect = document.getElementById('status-tag');
      const msgInput = document.getElementById('note-message');

      async function submitResponse(statusTag, message) {
        const resp = await fetch('/api/v1/disputes/' + encodeURIComponent(token) + '/respond', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            authorName: authorInput.value.trim() || 'Supplier AR Representative',
            statusTag,
            message,
          }),
        });
        const data = await resp.json();
        if (!resp.ok || !data.ok) return;
        const empty = document.getElementById('empty-responses');
        if (empty) empty.remove();
        const latest = data.packet.supplierResponses[data.packet.supplierResponses.length - 1];
        const div = document.createElement('div');
        div.className = 'resp-item';
        const meta = document.createElement('div');
        meta.className = 'resp-meta';
        meta.textContent = latest.authorName + ' • ' + latest.statusTag + ' • Just now';
        const body = document.createElement('div');
        body.textContent = latest.message;
        div.append(meta, body);
        container.append(div);
        msgInput.value = '';
      }

      for (const btn of document.querySelectorAll('[data-quick-tag]')) {
        btn.addEventListener('click', () => {
          submitResponse(btn.getAttribute('data-quick-tag'), btn.getAttribute('data-quick-msg'));
        });
      }

      document.getElementById('supplier-note-form').addEventListener('submit', (e) => {
        e.preventDefault();
        if (!msgInput.value.trim()) return;
        submitResponse(tagSelect.value, msgInput.value.trim());
      });
    })();
  </script>
  <script defer src="https://ops.pistacks.com/beacon.js" data-app="clearrecon"></script>
</body>
</html>`;
}

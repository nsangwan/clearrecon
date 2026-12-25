import { BILLING_CURRENCIES, proUpgrade } from "../pro";

function escAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

export function renderResultUpgrade(env: Env): string {
  const pro = proUpgrade(env);
  const href = escAttr(pro.checkoutUrl);
  const pack19Href = escAttr(pro.pack19CheckoutUrl);
  const currencyOptions = BILLING_CURRENCIES.map(
    (ccy) => `<option value="${ccy}">${ccy}</option>`
  ).join("");
  return `
    <aside id="result-pro" hidden style="margin-top:1.1rem;padding:1.25rem;border-radius:12px;background:#102e40;color:#ffffff;overflow-wrap:anywhere">
      <div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:baseline;gap:0.5rem">
        <strong style="font-size:1.12rem">${pro.pack19Plan} or ${pro.plan}</strong>
        <span style="font-size:0.84rem;color:#cbd5e1;font-variant-numeric:tabular-nums">Card checkout or Wise B2B invoice (USD · EUR · GBP · CAD)</span>
      </div>
      <div id="result-context" style="margin-top:0.45rem;color:#99f6e4;font-weight:600;font-variant-numeric:tabular-nums"></div>
      <ul style="margin:0.65rem 0 0.9rem;padding-left:1.2rem;font-size:0.9rem;color:#e2e8f0">
        <li style="margin-bottom:0.2rem"><strong>$19 One-Time Pack:</strong> ${pro.pack19Deliverables}</li>
        ${pro.deliverables.map((item) => `<li style="margin-bottom:0.2rem">${item}</li>`).join("")}
        <li><code style="background:transparent;color:#ffffff">${pro.mcpEndpoint}</code></li>
      </ul>
      <div style="display:flex;flex-wrap:wrap;align-items:center;gap:0.75rem">
        <a id="result-pack19-checkout" href="${pack19Href}" data-upgrade-cta="post-recon-pack19" data-upgrade-tier="pack19"
           style="display:inline-block;padding:0.7rem 1.05rem;border-radius:8px;background:#99f6e4;color:#102e40;font-weight:700;text-decoration:none">Buy $19 One-Time Pack (No renewal)</a>
        <a id="result-pro-checkout" href="${href}" data-upgrade-cta="post-recon-result" data-upgrade-tier="pro"
           style="display:inline-block;padding:0.7rem 1.05rem;border-radius:8px;border:1px solid #99f6e4;color:#ffffff;font-weight:600;text-decoration:none">Or go Pro · $49/mo unlimited</a>
        <span style="font-size:0.84rem;color:#cbd5e1">Instant Polar receipt or license key by email.</span>
      </div>
      <details class="price-feedback" style="margin-top:0.75rem;font-size:0.9rem">
        <summary style="cursor:pointer;color:#99f6e4;padding:4px 0;text-underline-offset:3px">Need a lower price? Tell us what's fair.</summary>
        <form method="post" action="/api/price-feedback" style="margin-top:0.65rem;display:grid;gap:0.65rem;max-width:520px">
          <input type="hidden" name="plan" value="pro">
          <label style="display:flex;flex-direction:column;gap:0.25rem;font-size:0.82rem;color:#e2e8f0">
            <span>Email</span>
            <input name="email" type="email" autocomplete="email" required maxlength="254" pattern=".+@.+[.].+"
                   style="padding:0.5rem 0.65rem;border-radius:7px;border:1px solid #475569;background:#ffffff;color:#0f172a;font-size:0.88rem">
          </label>
          <label style="display:flex;flex-direction:column;gap:0.25rem;font-size:0.82rem;color:#e2e8f0">
            <span>What would you pay, or what was missing? (optional)</span>
            <textarea name="note" rows="2" maxlength="1000"
                      style="padding:0.5rem 0.65rem;border-radius:7px;border:1px solid #475569;background:#ffffff;color:#0f172a;font-size:0.86rem;font-family:inherit;resize:vertical"></textarea>
          </label>
          <button type="submit" style="justify-self:start;padding:0.5rem 0.9rem;border-radius:7px;border:1px solid #99f6e4;background:rgba(153,246,228,0.14);color:#99f6e4;font:inherit;font-weight:600;cursor:pointer">Send feedback</button>
        </form>
        <div role="status" aria-live="polite" style="margin-top:0.5rem;font-size:0.84rem;color:#99f6e4"></div>
      </details>
      <details id="wise-invoice-panel" style="margin-top:0.95rem;padding-top:0.85rem;border-top:1px solid rgba(255,255,255,0.18)">
        <summary id="wise-invoice-toggle" style="cursor:pointer;font-weight:600;color:#e2e8f0;font-size:0.92rem">
          Need a multi-currency Wise B2B invoice? Request an invoice in USD, EUR, GBP, or CAD
        </summary>
        <form id="wise-invoice-form" style="margin-top:0.85rem;display:grid;gap:0.65rem;max-width:680px">
          <p style="margin:0;font-size:0.85rem;color:#cbd5e1">
            We send a Wise invoice payable by local bank transfer (ACH, SEPA, Faster Payments, or EFT) within 1 business day.
          </p>
          <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:0.65rem">
            <label style="display:flex;flex-direction:column;gap:0.25rem;font-size:0.82rem;color:#e2e8f0">
              <span>Work email</span>
              <input id="lead-email" name="email" type="email" required autocomplete="email" placeholder="ap@company.com"
                     style="padding:0.5rem 0.65rem;border-radius:7px;border:1px solid #475569;background:#ffffff;color:#0f172a;font-size:0.88rem">
            </label>
            <label style="display:flex;flex-direction:column;gap:0.25rem;font-size:0.82rem;color:#e2e8f0">
              <span>Company or accounting firm</span>
              <input id="lead-company" name="company" type="text" required maxlength="120" autocomplete="organization" placeholder="Acme Distribution Ltd"
                     style="padding:0.5rem 0.65rem;border-radius:7px;border:1px solid #475569;background:#ffffff;color:#0f172a;font-size:0.88rem">
            </label>
          </div>
          <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:0.65rem">
            <label style="display:flex;flex-direction:column;gap:0.25rem;font-size:0.82rem;color:#e2e8f0">
              <span>Plan</span>
              <select id="lead-plan" name="plan"
                      style="padding:0.5rem 0.65rem;border-radius:7px;border:1px solid #475569;background:#ffffff;color:#0f172a;font-size:0.88rem">
                <option value="pro">Pro — $49/mo</option>
                <option value="team">Team — $149/mo</option>
                <option value="enterprise">Enterprise — custom</option>
              </select>
            </label>
            <label style="display:flex;flex-direction:column;gap:0.25rem;font-size:0.82rem;color:#e2e8f0">
              <span>Billing currency</span>
              <select id="lead-currency" name="currency"
                      style="padding:0.5rem 0.65rem;border-radius:7px;border:1px solid #475569;background:#ffffff;color:#0f172a;font-size:0.88rem">
                ${currencyOptions}
              </select>
            </label>
          </div>
          <label style="display:flex;flex-direction:column;gap:0.25rem;font-size:0.82rem;color:#e2e8f0">
            <span>Notes (optional)</span>
            <textarea id="lead-notes" name="notes" rows="2" maxlength="1000" placeholder="Monthly supplier count, ERP (Xero, QBO, TallyPrime, Zoho), or billing contact"
                      style="padding:0.5rem 0.65rem;border-radius:7px;border:1px solid #475569;background:#ffffff;color:#0f172a;font-size:0.86rem;font-family:inherit"></textarea>
          </label>
          <input type="text" name="website" tabindex="-1" autocomplete="off" aria-hidden="true"
                 style="position:absolute;left:-9999px;width:1px;height:1px;opacity:0;pointer-events:none">
          <div style="display:flex;flex-wrap:wrap;align-items:center;gap:0.75rem">
            <button type="submit" id="lead-submit"
                    style="padding:0.6rem 1rem;border-radius:8px;border:none;background:#ffffff;color:#102e40;font-weight:700;font-size:0.88rem;cursor:pointer">
              Send Wise invoice request
            </button>
            <span id="lead-status" role="status" aria-live="polite" style="font-size:0.84rem;color:#99f6e4"></span>
          </div>
        </form>
      </details>
    </aside>`;
}

export const resultUpgradeScript = `
  const proPanel = document.getElementById('result-pro');
  if (proPanel) {
    const leadForm = proPanel.querySelector('#wise-invoice-form');
    const leadStatus = proPanel.querySelector('#lead-status');
    const leadSubmit = proPanel.querySelector('#lead-submit');
    if (leadForm) {
      leadForm.addEventListener('submit', async event => {
        event.preventDefault();
        if (leadSubmit?.disabled) return;
        if (leadSubmit) leadSubmit.disabled = true;
        if (leadStatus) leadStatus.textContent = 'Sending invoice request…';
        try {
          const fd = new FormData(leadForm);
          const body = {
            email: String(fd.get('email') || '').trim(),
            company: String(fd.get('company') || '').trim(),
            plan: String(fd.get('plan') || 'pro'),
            currency: String(fd.get('currency') || 'USD'),
            notes: String(fd.get('notes') || '').trim(),
            website: String(fd.get('website') || ''),
          };
          const resp = await fetch('/api/v1/lead', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          });
          const data = await resp.json().catch(() => ({}));
          if (!resp.ok || !data.ok) {
            if (leadStatus) leadStatus.textContent = data.error || 'Could not submit invoice request. Please check your entries.';
            return;
          }
          if (data.delivered) {
            leadForm.reset();
            if (leadStatus) leadStatus.textContent = data.nextSteps;
          } else if (data.mailtoHref && leadStatus) {
            leadStatus.textContent = data.nextSteps + ' ';
            const fallbackLink = document.createElement('a');
            fallbackLink.href = data.mailtoHref;
            fallbackLink.textContent = 'Open pre-filled email to nitin@pistacks.com';
            fallbackLink.style.color = '#ffffff';
            fallbackLink.style.textDecoration = 'underline';
            leadStatus.append(fallbackLink);
          } else if (leadStatus) {
            leadStatus.textContent = data.nextSteps || 'Invoice request received.';
          }
        } catch {
          if (leadStatus) leadStatus.textContent = 'Network error sending request. Email nitin@pistacks.com directly.';
        } finally {
          if (leadSubmit) leadSubmit.disabled = false;
        }
      });
    }
    const pfForm = proPanel.querySelector('.price-feedback form');
    if (pfForm) {
      const pfStatus = pfForm.nextElementSibling;
      const pfButton = pfForm.querySelector('button[type="submit"]');
      pfForm.addEventListener('submit', async event => {
        event.preventDefault();
        if (pfButton?.disabled) return;
        if (pfButton) pfButton.disabled = true;
        if (pfStatus) pfStatus.textContent = 'Sending…';
        try {
          const response = await fetch(pfForm.getAttribute('action') || '/api/price-feedback', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(Object.fromEntries(new FormData(pfForm))),
          });
          const data = await response.json().catch(() => ({}));
          if (response.ok && data.ok) {
            pfForm.reset();
            pfForm.hidden = true;
            if (pfStatus) pfStatus.textContent = 'Thank you. We’ve received your feedback.';
          } else if (pfStatus) {
            pfStatus.textContent = data.error || 'Please try again.';
          }
        } catch {
          if (pfStatus) pfStatus.textContent = 'We couldn’t send your feedback. Please try again.';
        } finally {
          if (pfButton) pfButton.disabled = false;
        }
      });
    }
  }

  let configLoaded = false;
  function hydrateConversionConfig() {
    if (configLoaded || !proPanel || typeof fetch !== 'function') return;
    configLoaded = true;
    const checkoutLink = proPanel.querySelector('[data-upgrade-cta="post-recon-result"]') || proPanel.querySelector('[data-upgrade-cta="post-recon-pack19"]');
    const pack19Link = proPanel.querySelector('#result-pack19-checkout');
    const leadCurrencyEl = proPanel.querySelector('#lead-currency');
    Promise.resolve(fetch('/api/v1/config'))
      .then(resp => (resp && resp.ok ? resp.json() : null))
      .then(cfg => {
        if (!cfg) return;
        if (pack19Link && !pack19Link.href.includes("?internal=1") && cfg.checkout?.pack19 && typeof cfg.checkout.pack19 === 'string') {
          pack19Link.href = cfg.checkout.pack19;
        }
        if (checkoutLink && !checkoutLink.href.includes("?internal=1") && cfg.checkout?.pro && typeof cfg.checkout.pro === 'string') {
          checkoutLink.href = cfg.checkout.pro;
        }
        if (leadCurrencyEl && Array.isArray(cfg.currencies) && cfg.currencies.length > 0) {
          const current = leadCurrencyEl.value;
          leadCurrencyEl.innerHTML = cfg.currencies
            .map(ccy => '<option value="' + ccy + '">' + ccy + '</option>')
            .join('');
          if (cfg.currencies.includes(current)) leadCurrencyEl.value = current;
        }
      })
      .catch(() => {});
  }

  function showResultUpgrade(result) {
    if (!proPanel) return;
    hydrateConversionConfig();
    const count = result.unmatched.length;
    const gap = new Intl.NumberFormat('en', { style: 'currency', currency: result.currency })
      .format(result.balanceProof.targetGapCents / 100);
    const contextEl = document.getElementById('result-context');
    if (contextEl) {
      contextEl.textContent =
        count + (count === 1 ? ' discrepancy' : ' discrepancies') + ' · ' + gap + ' closing balance gap. ' +
        (count ? 'Share the exceptions with your vendor or reconcile the rest of your monthly statements.' : 'Run the rest of your monthly supplier statements without limits.');
    }
    const leadCurrencyEl = proPanel.querySelector('#lead-currency');
    if (leadCurrencyEl && ['USD', 'EUR', 'GBP', 'CAD'].includes(result.currency)) {
      leadCurrencyEl.value = result.currency;
    }
    proPanel.hidden = false;
  }

  function showExportUpgrade(target, result) {
    if (!proPanel) return;
    hydrateConversionConfig();
    const contextEl = document.getElementById('result-context');
    if (contextEl) {
      const vendor = result?.vendorName ? ' for ' + result.vendorName : '';
      contextEl.textContent =
        'Exported ' + target + ' adjustments' + vendor + '. Upgrade to ClearRecon Pro for unlimited monthly vendor statements or request a Wise B2B invoice below.';
    }
    const checkoutLink = proPanel.querySelector('[data-upgrade-cta="post-recon-result"]') || proPanel.querySelector('[data-upgrade-cta]');
    if (checkoutLink && checkoutLink.dataset) {
      checkoutLink.dataset.upgradeCta = 'post-export-' + String(target || 'csv').toLowerCase();
    }
    proPanel.hidden = false;
  }
`;

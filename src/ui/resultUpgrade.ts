import { BILLING_CURRENCIES, proUpgrade } from "../pro";

function escAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

export function renderResultUpgrade(env: Env): string {
  const pro = proUpgrade(env);
  const href = escAttr(pro.checkoutUrl);
  const currencyOptions = BILLING_CURRENCIES.map(
    (ccy) => `<option value="${ccy}">${ccy}</option>`
  ).join("");
  return `
    <aside id="result-pro" hidden style="margin-top:1.1rem;padding:1.25rem;border-radius:12px;background:#102e40;color:#ffffff;overflow-wrap:anywhere">
      <div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:baseline;gap:0.5rem">
        <strong style="font-size:1.12rem">${pro.plan}</strong>
        <span style="font-size:0.84rem;color:#cbd5e1;font-variant-numeric:tabular-nums">Card checkout or Wise B2B invoice (USD · EUR · GBP · CAD)</span>
      </div>
      <div id="result-context" style="margin-top:0.45rem;color:#99f6e4;font-weight:600;font-variant-numeric:tabular-nums"></div>
      <ul style="margin:0.65rem 0 0.9rem;padding-left:1.2rem;font-size:0.9rem;color:#e2e8f0">
        ${pro.deliverables.map((item) => `<li style="margin-bottom:0.2rem">${item}</li>`).join("")}
        <li><code style="background:transparent;color:#ffffff">${pro.mcpEndpoint}</code></li>
      </ul>
      <div style="display:flex;flex-wrap:wrap;align-items:center;gap:0.75rem">
        <a id="result-pro-checkout" href="${href}" data-upgrade-cta="post-recon-result" data-upgrade-tier="pro"
           style="display:inline-block;padding:0.7rem 1.05rem;border-radius:8px;background:#99f6e4;color:#102e40;font-weight:700;text-decoration:none">Upgrade to ClearRecon Pro · $49/mo</a>
        <span style="font-size:0.84rem;color:#cbd5e1">Instant Polar license key by email.</span>
      </div>
      <details id="wise-invoice-panel" style="margin-top:0.95rem;padding-top:0.85rem;border-top:1px solid rgba(255,255,255,0.18)">
        <summary id="wise-invoice-toggle" data-upgrade-cta="wise-invoice-toggle" data-upgrade-tier="wise_invoice" style="cursor:pointer;font-weight:600;color:#e2e8f0;font-size:0.92rem">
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
  function sendUpgradeIntent(source, tier, currency) {
    const payload = { action: 'upgrade_click' };
    if (tier) payload.tier = tier;
    if (source) payload.source = source;
    if (currency && ['USD', 'EUR', 'GBP', 'CAD'].includes(currency)) payload.currency = currency;
    fetch('/api/v1/intent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      keepalive: true,
    }).catch(() => {});
  }

  if (proPanel) {
    const checkoutLink = proPanel.querySelector('[data-upgrade-cta="post-recon-result"]') || proPanel.querySelector('[data-upgrade-cta]');
    const leadCurrencyEl = proPanel.querySelector('#lead-currency');
    if (checkoutLink) {
      checkoutLink.addEventListener('click', event => {
        event.stopPropagation();
        const ds = event.currentTarget?.dataset || {};
        sendUpgradeIntent(ds.upgradeCta || 'post-recon-result', ds.upgradeTier || 'pro', leadCurrencyEl?.value);
      });
    }

    const wisePanel = proPanel.querySelector('#wise-invoice-panel');
    const wiseToggle = proPanel.querySelector('#wise-invoice-toggle');
    if (wiseToggle) {
      wiseToggle.addEventListener('click', event => {
        event.stopPropagation();
        if (!wisePanel || !wisePanel.open) {
          const ds = event.currentTarget?.dataset || {};
          sendUpgradeIntent(ds.upgradeCta || 'wise-invoice-toggle', ds.upgradeTier || 'wise_invoice', leadCurrencyEl?.value);
        }
      });
    }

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
  }

  let configLoaded = false;
  function hydrateConversionConfig() {
    if (configLoaded || !proPanel || typeof fetch !== 'function') return;
    configLoaded = true;
    const checkoutLink = proPanel.querySelector('[data-upgrade-cta="post-recon-result"]') || proPanel.querySelector('[data-upgrade-cta]');
    const leadCurrencyEl = proPanel.querySelector('#lead-currency');
    Promise.resolve(fetch('/api/v1/config'))
      .then(resp => (resp && resp.ok ? resp.json() : null))
      .then(cfg => {
        if (!cfg) return;
        if (checkoutLink && cfg.checkout?.pro && typeof cfg.checkout.pro === 'string') {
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

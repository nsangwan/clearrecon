import { proUpgrade } from "../pro";

export function renderResultUpgrade(env: Env): string {
  const pro = proUpgrade(env);
  const href = pro.checkoutUrl.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
  return `
    <aside id="result-pro" hidden style="margin-top:1rem;padding:1.15rem;border-radius:12px;background:#102e40;color:white;overflow-wrap:anywhere">
      <strong style="font-size:1.15rem">${pro.plan}</strong>
      <div id="result-context" style="margin-top:.4rem;color:#99f6e4;font-weight:600"></div>
      <ul style="padding-left:1.2rem;font-size:.92rem">
        ${pro.deliverables.map(item => `<li>${item}</li>`).join("")}
        <li><code style="background:transparent;color:white">${pro.mcpEndpoint}</code></li>
      </ul>
      <a href="${href}" data-upgrade-cta="post-recon-result"
         style="display:inline-block;padding:.7rem 1rem;border-radius:8px;background:#99f6e4;color:#102e40;font-weight:700;text-decoration:none">Upgrade to ClearRecon Pro · $49/mo</a>
    </aside>`;
}

export const resultUpgradeScript = `
  const proPanel = document.getElementById('result-pro');
  proPanel.querySelector('[data-upgrade-cta]').addEventListener('click', event => {
    event.stopPropagation();
    const endpoint = 'https://ops.pistacks.com/v1/beacon';
    const body = JSON.stringify({
      app: 'clearrecon', kind: 'funnel', stage: 'upgrade_click',
      route: location.pathname, context: event.currentTarget.dataset.upgradeCta
    });
    if (!navigator.sendBeacon?.(endpoint, new Blob([body], { type: 'application/json' }))) {
      fetch(endpoint, { method: 'POST', body, headers: { 'Content-Type': 'application/json' }, keepalive: true }).catch(() => {});
    }
  });

  function showResultUpgrade(result) {
    const count = result.unmatched.length;
    const gap = new Intl.NumberFormat('en', { style: 'currency', currency: result.currency })
      .format(result.balanceProof.targetGapCents / 100);
    document.getElementById('result-context').textContent =
      count + (count === 1 ? ' discrepancy' : ' discrepancies') + ' · ' + gap + ' closing balance gap. ' +
      (count ? 'Share the exceptions with your vendor in one packet.' : 'Run the rest of your vendor statements in a batch.');
    proPanel.hidden = false;
  }
`;

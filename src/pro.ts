export const CLEARRECON_CANONICAL_ORIGIN = "https://clearrecon.pistacks.com";

export const BILLING_CURRENCIES = ["USD", "EUR", "GBP", "CAD"] as const;
export type BillingCurrency = (typeof BILLING_CURRENCIES)[number];

export function validatePolarCheckoutUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (
      url.protocol !== "https:" ||
      url.hostname !== "buy.polar.sh" ||
      url.username ||
      url.password ||
      url.port ||
      url.pathname.length <= 1
    ) {
      return null;
    }
    return url.href;
  } catch {
    return null;
  }
}

export const CHECKOUT_URL = CLEARRECON_CANONICAL_ORIGIN + "/checkout/pro";

export function getPublicConfig(env: Env) {
  const monthlyUsd = Number.parseInt(env.PRO_PRICE_MONTHLY_USD || "49", 10) || 49;
  return {
    ok: true as const,
    checkout: {
      pro: CHECKOUT_URL,
    },
    currencies: [...BILLING_CURRENCIES],
    billing: {
      monthlyUsd,
      currencies: [...BILLING_CURRENCIES],
      wiseInvoiceAvailable: true,
    },
  };
}

export function wiseInvoiceLinks(origin = CLEARRECON_CANONICAL_ORIGIN) {
  return {
    wiseB2bInvoiceUrl: `${origin}/pricing#upgrade-pro`,
    wiseB2bInvoiceEndpoint: `${origin}/api/v1/lead`,
  };
}

export function proUpgrade(
  env: Env,
  publicBaseUrl = CLEARRECON_CANONICAL_ORIGIN
) {
  const { monthlyUsd } = getPublicConfig(env).billing;
  return {
    plan: `ClearRecon Pro ($${monthlyUsd}/mo)`,
    deliverables: [
      "Unlimited monthly vendor reconciliations, batch CSV/PDF imports and ERP CSV exports",
      "Up to 150 monthly PDF & email vendor statement extractions",
      "Shareable vendor dispute packets (/dispute/:token) and saved vendor write-off rules",
      "Google Sheets add-on and hosted MCP endpoint",
    ],
    checkoutUrl: CHECKOUT_URL,
    polarCheckoutUrl: validatePolarCheckoutUrl(env.POLAR_CHECKOUT_URL),
    monthlyUsd,
    ...wiseInvoiceLinks(publicBaseUrl),
    mcpEndpoint: CLEARRECON_CANONICAL_ORIGIN + "/mcp",
  };
}

export function mcpUpgrade(env: Env) {
  return {
    ...proUpgrade(env),
    freeLimit: 1,
    freeLimitUnit: "distinct supplier statement per workspace",
    upgradeUrl: CHECKOUT_URL,
    invoicePlans: { teamMonthlyUsd: 149, enterprise: "custom" },
    access: "Reuse X-Workspace-Id across requests. For Pro, send Authorization: Bearer <Polar license key>.",
    recovery: 'Pro activation or recovery via POST /api/v1/billing/activate-license with the same X-Workspace-Id and JSON {"licenseKey":"<Polar license key>"} or {"email":"<purchase email>","receiptId":"<Polar order ID or checkout ID>"}.',
  };
}

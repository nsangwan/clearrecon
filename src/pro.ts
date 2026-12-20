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

export function getPolarCheckoutUrl(
  env: Env,
  publicBaseUrl = CLEARRECON_CANONICAL_ORIGIN
): string {
  const validated = validatePolarCheckoutUrl(Reflect.get(env, "POLAR_CHECKOUT_URL"));
  if (validated) return validated;
  return `${publicBaseUrl.replace(/\/+$/, "")}/pricing#upgrade-pro`;
}

export function getPublicConfig(env: Env) {
  const proCheckoutUrl = validatePolarCheckoutUrl(Reflect.get(env, "POLAR_CHECKOUT_URL"));
  const monthlyUsd = Number.parseInt(env.PRO_PRICE_MONTHLY_USD || "49", 10) || 49;
  return {
    ok: true as const,
    checkout: {
      pro: proCheckoutUrl,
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
  return {
    plan: "ClearRecon Pro ($49/mo)",
    deliverables: [
      "Unlimited monthly vendor statement reconciliations and batch CSV/PDF imports",
      "75,000 monthly Workers AI PDF extraction tokens",
      "Shareable vendor dispute packets (/dispute/:token) and saved vendor write-off rules",
      "Google Sheets add-on and hosted MCP endpoint",
    ],
    checkoutUrl: getPolarCheckoutUrl(env, publicBaseUrl),
    ...wiseInvoiceLinks(publicBaseUrl),
    mcpEndpoint: CLEARRECON_CANONICAL_ORIGIN + "/mcp",
  };
}

export function mcpUpgrade(env: Env) {
  return {
    ...proUpgrade(env),
    monthlyUsd: getPublicConfig(env).billing.monthlyUsd,
    freeLimit: 1,
    freeLimitUnit: "distinct supplier statement per workspace",
    upgradeUrl: CLEARRECON_CANONICAL_ORIGIN + "/checkout/pro",
    access: "Send X-Workspace-Id for repeat runs or Authorization: Bearer <Polar license key> for Pro.",
  };
}

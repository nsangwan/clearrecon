export const CLEARRECON_CANONICAL_ORIGIN = "https://clearrecon.pistacks.com";

export function getPolarCheckoutUrl(
  env: Env,
  publicBaseUrl = CLEARRECON_CANONICAL_ORIGIN
): string {
  const raw = Reflect.get(env, "POLAR_CHECKOUT_URL");
  if (typeof raw === "string" && raw.trim().startsWith("http")) {
    return raw.trim();
  }
  return `${publicBaseUrl.replace(/\/+$/, "")}/pricing#upgrade-pro`;
}

export function proUpgrade(env: Env) {
  return {
    plan: "ClearRecon Pro ($49/mo)",
    deliverables: [
      "Unlimited monthly vendor statement reconciliations and batch CSV/PDF ingestion",
      "75,000 monthly Workers AI PDF extraction tokens",
      "Shareable vendor dispute packets (/dispute/:token) and persistent learned vendor write-off rules",
      "Google Sheets add-on and hosted Streamable HTTP MCP endpoint",
    ],
    checkoutUrl: getPolarCheckoutUrl(env),
    mcpEndpoint: CLEARRECON_CANONICAL_ORIGIN + "/mcp",
  };
}

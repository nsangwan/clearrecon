export const POLAR_ORG_ID = "2ac2e0b7-0186-4cc8-bf1c-108d1e3171ab";
export const POLAR_PRODUCT_ID = "3d3d32b0-f66f-4bc8-8ace-c9241ff8b1a7";
export const POLAR_BENEFIT_ID = "a0e4d869-d62e-4e86-9392-dfbf659c447d";
export const POLAR_PACK19_PRODUCT_ID = "4448f096-32be-42ae-8bee-ca52ef1c5e5d";

export function getPack19ProductId(env: Partial<Env>): string {
  const raw = Reflect.get(env, "POLAR_PACK19_PRODUCT_ID");
  return typeof raw === "string" && raw.trim() ? raw.trim() : POLAR_PACK19_PRODUCT_ID;
}

export async function validatePolarLicense(key: string) {
  const response = await fetch("https://api.polar.sh/v1/customer-portal/license-keys/validate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ key, organization_id: POLAR_ORG_ID, benefit_id: POLAR_BENEFIT_ID }),
    signal: AbortSignal.timeout(10000),
  });
  if (response.status >= 500 || response.status === 429) {
    throw new Error("Polar validation unavailable");
  }
  if (!response.ok) return false;

  const license = await response.json<{
    customer_id?: string;
    benefit_id?: string;
    status?: string;
    expires_at?: string | null;
  }>();
  return Boolean(license?.customer_id) && license?.benefit_id === POLAR_BENEFIT_ID &&
    license.status === "granted" &&
    (license.expires_at == null ||
      (typeof license.expires_at === "string" && Date.parse(license.expires_at) > Date.now())) ? license : false;
}

export type PolarState = {
  active: boolean;
  expires: number;
  occurred: number;
  customerId?: string;
  licenseExpires?: number;
  blocked?: boolean;
};

export const monthlyFallback = 31 * 86400_000;

export function polarState(type: string, data: Record<string, unknown>, timestamp: unknown): PolarState | null {
  const subscription = data.subscription as Record<string, unknown> | undefined;
  const status = type.startsWith("subscription.") ? data.status : subscription?.status;
  const occurred = typeof timestamp === "string" ? Date.parse(timestamp) : Date.now();
  if (!Number.isFinite(occurred)) return null;
  const end = data.ends_at ?? data.current_period_end ?? data.expires_at ?? subscription?.current_period_end;
  const expires = end == null ? occurred + monthlyFallback : Date.parse(String(end));
  const activeStatus = status === "active" || status === "trialing";
  let active: boolean;
  switch (type) {
    case "subscription.active":
      active = status == null || activeStatus;
      break;
    case "subscription.updated":
    case "subscription.uncanceled":
      if (!status) return null;
      active = activeStatus;
      break;
    case "subscription.canceled":
      active = activeStatus && end != null && expires > Date.now();
      break;
    case "order.paid":
      active = data.paid !== false && (data.status == null || data.status === "paid") &&
        (status == null || activeStatus);
      break;
    case "order.refunded":
      if (typeof data.refunded_amount === "number" && typeof data.total_amount === "number" &&
          data.refunded_amount < data.total_amount) return null;
      active = false;
      break;
    case "subscription.revoked":
    case "subscription.expired":
    case "subscription.past_due":
    case "benefit_grant.revoked":
    case "license_key.revoked":
      active = false;
      break;
    default:
      return null;
  }
  return {
    active: active && Number.isFinite(expires),
    blocked: ["order.refunded", "subscription.revoked", "benefit_grant.revoked", "license_key.revoked"].includes(type),
    expires: Number.isFinite(expires) ? expires : 0, occurred,
    customerId: typeof data.customer_id === "string" ? data.customer_id : undefined,
  };
}

export async function checkLicense(env: Env, key: string): Promise<PolarState | null> {
  const license = await validatePolarLicense(key);
  if (!license) return null;
  const customerId = license.customer_id;
  const latest = customerId ? await env.RECON_WORKSPACE.getByName("polar:" + customerId).getPolarState() : null;
  const now = Date.now();
  if (latest && (!latest.active || latest.expires <= now)) return null;
  return {
    active: true, customerId, occurred: latest?.occurred ?? 0,
    licenseExpires: license.expires_at ? Date.parse(license.expires_at) : undefined,
    expires: Math.min(latest?.expires ?? now + monthlyFallback,
      license.expires_at ? Date.parse(license.expires_at) : Infinity),
  };
}

// Match both fields from a signed paid order. Never use a return URL as proof.
export async function receiptKey(id: unknown, email: unknown) {
  if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{16,128}$/.test(id) ||
      typeof email !== "string" || !email.includes("@") || email.length > 254) return null;
  const bytes = new TextEncoder().encode(id + ":" + email.trim().toLowerCase());
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
}

export async function recoverReceipt(env: Env, id: unknown, email: unknown) {
  const key = await receiptKey(id, email);
  if (!key) return null;
  const customer = await env.RECON_WORKSPACE.getByName("receipts:polar").receiptCustomer(key);
  if (!customer) return null;
  const state = await env.RECON_WORKSPACE.getByName("polar:" + customer).getPolarState();
  return state?.active && state.customerId === customer && state.expires > Date.now() ? state : null;
}

export async function recoverPack19Receipt(env: Env, id: unknown, email: unknown) {
  const key = await receiptKey(id, email);
  if (!key) return null;
  const record = await env.RECON_WORKSPACE.getByName("receipts:polar").packReceiptLookup(key);
  if (!record) return null;
  const credits = await env.RECON_WORKSPACE.getByName("polar:" + record.customer).getPackCredit(record.orderKey);
  if (!credits || credits.revokedAt != null) return null;
  return { customerId: record.customer, orderKey: record.orderKey, credit: credits };
}

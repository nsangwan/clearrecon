export const POLAR_ORG_ID = "2ac2e0b7-0186-4cc8-bf1c-108d1e3171ab";
export const POLAR_PRODUCT_ID = "3d3d32b0-f66f-4bc8-8ace-c9241ff8b1a7";
export const POLAR_BENEFIT_ID = "a0e4d869-d62e-4e86-9392-dfbf659c447d";

export async function validatePolarLicense(key: string): Promise<boolean> {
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
    benefit_id?: string;
    status?: string;
    expires_at?: string | null;
  }>();
  return license?.benefit_id === POLAR_BENEFIT_ID &&
    license.status === "granted" &&
    (license.expires_at == null ||
      (typeof license.expires_at === "string" && Date.parse(license.expires_at) > Date.now()));
}

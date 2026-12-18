import { OPS_APP, emitOps } from "./opsTelemetry";
import { BILLING_CURRENCIES, type BillingCurrency } from "./pro";

const INTENT_MAX_BYTES = 4 * 1024;
const LEAD_MAX_BYTES = 16 * 1024;
const ALLOWED_PLANS = ["pro", "team", "enterprise"] as const;
type LeadPlan = (typeof ALLOWED_PLANS)[number];

const PLAN_LABELS: Record<LeadPlan, string> = {
  pro: "ClearRecon Pro ($49/mo)",
  team: "ClearRecon Team ($149/mo)",
  enterprise: "ClearRecon Enterprise (custom)",
};

const SINGLE_LINE_RE = /^[^\p{Cc}\p{Zl}\p{Zp}]+$/u;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const NOTES_RE = /^[^\x00-\x08\x0b\x0c\x0e-\x1f\x7f]*$/;
const SLUG_RE = /^[a-zA-Z0-9_-]+$/;

const fallbackBuckets = new Map<string, number[]>();
const MAX_FALLBACK_KEYS = 2000;

export function resetFallbackRateLimitsForTests(): void {
  fallbackBuckets.clear();
}

function getClientIp(request: Request): string {
  const cfIp = request.headers.get("CF-Connecting-IP")?.trim();
  if (cfIp) return cfIp;
  const xff = request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim();
  if (xff) return xff;
  return "unknown";
}

async function enforcePerIpRateLimit(
  request: Request,
  binding: RateLimit | undefined,
  bucketName: string,
  maxRequests: number,
  windowMs: number
): Promise<boolean> {
  const ip = getClientIp(request);
  if (binding && typeof binding.limit === "function") {
    const res = await binding.limit({ key: ip });
    return Boolean(res?.success);
  }
  const now = Date.now();
  const key = `${bucketName}:${ip}`;
  if (fallbackBuckets.size > MAX_FALLBACK_KEYS) {
    fallbackBuckets.clear();
  }
  const existing = (fallbackBuckets.get(key) ?? []).filter((ts) => now - ts < windowMs);
  if (existing.length >= maxRequests) {
    fallbackBuckets.set(key, existing);
    return false;
  }
  existing.push(now);
  fallbackBuckets.set(key, existing);
  return true;
}

async function readBoundedUtf8Body(request: Request, maxBytes: number): Promise<string | null> {
  const contentLengthHeader = request.headers.get("Content-Length");
  if (contentLengthHeader !== null) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return null;
    }
  }
  const reader = request.body?.getReader();
  if (!reader) {
    const text = await request.text();
    const encoded = new TextEncoder().encode(text);
    return encoded.byteLength > maxBytes ? null : text;
  }
  const bytes = new Uint8Array(maxBytes);
  let size = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    if (size + value.length > maxBytes) {
      await reader.cancel();
      return null;
    }
    bytes.set(value, size);
    size += value.length;
  }
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
    bytes.subarray(0, size)
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseCurrency(value: unknown): BillingCurrency | null {
  if (typeof value !== "string") return null;
  const upper = value.trim().toUpperCase();
  return (BILLING_CURRENCIES as readonly string[]).includes(upper)
    ? (upper as BillingCurrency)
    : null;
}

function parsePlan(value: unknown): LeadPlan | null {
  if (typeof value !== "string") return null;
  const lower = value.trim().toLowerCase();
  return (ALLOWED_PLANS as readonly string[]).includes(lower)
    ? (lower as LeadPlan)
    : null;
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function conversionJson(
  body: unknown,
  status: number,
  corsHeaders: Record<string, string>
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...corsHeaders,
    },
  });
}

export async function handleIntentRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  corsHeaders: Record<string, string>
): Promise<Response> {
  if (request.method !== "POST") {
    return conversionJson({ ok: false, error: "Use POST for /api/v1/intent." }, 405, corsHeaders);
  }

  const allowed = await enforcePerIpRateLimit(
    request,
    Reflect.get(env, "INTENT_LIMIT") as RateLimit | undefined,
    "intent",
    30,
    60_000
  );
  if (!allowed) {
    return conversionJson(
      { ok: false, error: "Too many requests. Wait a moment and try again." },
      429,
      corsHeaders
    );
  }

  let parsed: unknown;
  try {
    const raw = await readBoundedUtf8Body(request, INTENT_MAX_BYTES);
    if (raw === null) {
      return conversionJson(
        { ok: false, error: "Request body exceeds 4 KB limit." },
        413,
        corsHeaders
      );
    }
    parsed = JSON.parse(raw);
  } catch {
    return conversionJson({ ok: false, error: "Send valid JSON." }, 400, corsHeaders);
  }

  if (!isPlainObject(parsed)) {
    return conversionJson({ ok: false, error: "Send a JSON object payload." }, 422, corsHeaders);
  }

  const allowedKeys = new Set(["action", "tier", "source", "currency"]);
  for (const key of Object.keys(parsed)) {
    if (!allowedKeys.has(key)) {
      return conversionJson(
        { ok: false, error: `Unsupported field: ${key}.` },
        422,
        corsHeaders
      );
    }
  }

  if (parsed.action !== "upgrade_click") {
    return conversionJson(
      { ok: false, error: 'Field "action" must be "upgrade_click".' },
      422,
      corsHeaders
    );
  }

  let tier: string | undefined;
  if (parsed.tier !== undefined) {
    if (typeof parsed.tier !== "string") {
      return conversionJson({ ok: false, error: "Invalid tier." }, 422, corsHeaders);
    }
    const trimmed = parsed.tier.trim();
    if (!trimmed || trimmed.length > 40 || !SLUG_RE.test(trimmed)) {
      return conversionJson({ ok: false, error: "Invalid tier." }, 422, corsHeaders);
    }
    tier = trimmed;
  }

  let source: string | undefined;
  if (parsed.source !== undefined) {
    if (typeof parsed.source !== "string") {
      return conversionJson({ ok: false, error: "Invalid source." }, 422, corsHeaders);
    }
    const trimmed = parsed.source.trim();
    if (!trimmed || trimmed.length > 80 || !SINGLE_LINE_RE.test(trimmed)) {
      return conversionJson({ ok: false, error: "Invalid source." }, 422, corsHeaders);
    }
    source = trimmed;
  }

  let currency: BillingCurrency | undefined;
  if (parsed.currency !== undefined) {
    const parsedCurrency = parseCurrency(parsed.currency);
    if (!parsedCurrency) {
      return conversionJson(
        { ok: false, error: `Currency must be one of: ${BILLING_CURRENCIES.join(", ")}.` },
        422,
        corsHeaders
      );
    }
    currency = parsedCurrency;
  }

  const internal = request.headers.get("X-PiStack-Internal") === "1";
  if (!internal) {
    const context = [tier, source, currency].filter(Boolean).join(":") || "upgrade_click";
    emitOps(ctx, request, {
      app: OPS_APP,
      kind: "funnel",
      stage: "upgrade_click",
      route: "/api/v1/intent",
      context,
    });
  }

  return conversionJson(
    {
      ok: true,
      action: "upgrade_click",
      recorded: !internal,
    },
    200,
    corsHeaders
  );
}

export async function handleLeadRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  corsHeaders: Record<string, string>
): Promise<Response> {
  if (request.method !== "POST") {
    return conversionJson({ ok: false, error: "Use POST to request an invoice." }, 405, corsHeaders);
  }

  const contentType = request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase();
  if (contentType !== "application/json") {
    return conversionJson({ ok: false, error: "Send a JSON request." }, 415, corsHeaders);
  }

  const allowed = await enforcePerIpRateLimit(
    request,
    Reflect.get(env, "INTAKE_LIMIT") as RateLimit | undefined,
    "lead",
    5,
    60_000
  );
  if (!allowed) {
    return conversionJson(
      {
        ok: false,
        error: "Too many requests. Wait one minute or email nitin@pistacks.com.",
      },
      429,
      corsHeaders
    );
  }

  let parsed: unknown;
  try {
    const raw = await readBoundedUtf8Body(request, LEAD_MAX_BYTES);
    if (raw === null) {
      return conversionJson(
        { ok: false, error: "Shorten your request to 16 KB or less." },
        413,
        corsHeaders
      );
    }
    parsed = JSON.parse(raw);
  } catch {
    return conversionJson({ ok: false, error: "Send valid JSON." }, 400, corsHeaders);
  }

  if (!isPlainObject(parsed)) {
    return conversionJson({ ok: false, error: "Send a JSON object payload." }, 422, corsHeaders);
  }

  // Silent honeypot sink: bots filling hidden website/honeypot fields get a 200 with zero side effects.
  const honeypotValue =
    typeof parsed.website === "string" && parsed.website.trim().length > 0
      ? parsed.website.trim()
      : typeof parsed.honeypot === "string" && parsed.honeypot.trim().length > 0
        ? parsed.honeypot.trim()
        : "";
  if (honeypotValue) {
    const fakeRef = "ref_" + crypto.randomUUID().replace(/-/g, "").slice(0, 24);
    return conversionJson(
      {
        ok: true,
        referenceId: fakeRef,
        delivered: false,
        nextSteps: `Invoice request received (${fakeRef}). Expect a reply from ClearRecon within 1 business day.`,
      },
      200,
      corsHeaders
    );
  }

  const allowedKeys = new Set([
    "email",
    "company",
    "plan",
    "tier",
    "currency",
    "notes",
    "website",
    "honeypot",
  ]);
  for (const key of Object.keys(parsed)) {
    if (!allowedKeys.has(key)) {
      return conversionJson(
        { ok: false, error: `Unsupported field: ${key}.` },
        422,
        corsHeaders
      );
    }
  }

  const rawEmail = typeof parsed.email === "string" ? parsed.email.trim() : "";
  if (!rawEmail || rawEmail.length > 254 || !SINGLE_LINE_RE.test(rawEmail) || !EMAIL_RE.test(rawEmail)) {
    return conversionJson(
      { ok: false, error: "Enter a valid work email address." },
      422,
      corsHeaders
    );
  }

  const rawCompany = typeof parsed.company === "string" ? parsed.company.trim() : "";
  if (!rawCompany || rawCompany.length > 120 || !SINGLE_LINE_RE.test(rawCompany)) {
    return conversionJson(
      { ok: false, error: "Enter a company or firm name (up to 120 characters)." },
      422,
      corsHeaders
    );
  }

  let plan: LeadPlan = "pro";
  const hasPlan = parsed.plan !== undefined && parsed.plan !== "";
  const hasTier = parsed.tier !== undefined && parsed.tier !== "";
  if (hasPlan || hasTier) {
    const parsedPlan = hasPlan ? parsePlan(parsed.plan) : null;
    const parsedTier = hasTier ? parsePlan(parsed.tier) : null;
    if ((hasPlan && !parsedPlan) || (hasTier && !parsedTier)) {
      return conversionJson(
        { ok: false, error: `Plan must be one of: ${ALLOWED_PLANS.join(", ")}.` },
        422,
        corsHeaders
      );
    }
    if (parsedPlan && parsedTier && parsedPlan !== parsedTier) {
      return conversionJson(
        { ok: false, error: "Plan and tier must match when both are provided." },
        422,
        corsHeaders
      );
    }
    plan = (parsedPlan ?? parsedTier)!;
  }

  let currency: BillingCurrency = "USD";
  if (parsed.currency !== undefined && parsed.currency !== "") {
    const parsedCurrency = parseCurrency(parsed.currency);
    if (!parsedCurrency) {
      return conversionJson(
        { ok: false, error: `Currency must be one of: ${BILLING_CURRENCIES.join(", ")}.` },
        422,
        corsHeaders
      );
    }
    currency = parsedCurrency;
  }

  let notes = "";
  if (parsed.notes !== undefined) {
    if (typeof parsed.notes !== "string" || parsed.notes.length > 1000 || !NOTES_RE.test(parsed.notes)) {
      return conversionJson(
        { ok: false, error: "Keep notes to 1,000 characters or fewer." },
        422,
        corsHeaders
      );
    }
    notes = parsed.notes.trim();
  }

  const digest = await sha256Hex(
    JSON.stringify([rawEmail.toLowerCase(), rawCompany, plan, currency, notes])
  );
  const referenceId = `ref_${digest.slice(0, 24)}`;
  const planLabel = PLAN_LABELS[plan];
  const subject = `ClearRecon ${planLabel} · Wise B2B invoice (${currency}) · ${referenceId}`;
  const text = [
    subject,
    `Company: ${rawCompany}`,
    `Reply to: ${rawEmail}`,
    `Plan: ${planLabel}`,
    `Preferred billing currency: ${currency}`,
    ...(notes ? ["", `Notes: ${notes}`] : []),
  ]
    .join("\r\n")
    .trimEnd();

  const query = new URLSearchParams({ subject, body: text })
    .toString()
    .replaceAll("+", "%20");
  const mailtoHref = `mailto:nitin@pistacks.com?${query}`;

  const internal = request.headers.get("X-PiStack-Internal") === "1";
  let delivered = false;

  if (!internal) {
    const emailBinding = Reflect.get(env, "INTAKE_EMAIL") as SendEmail | undefined;
    if (emailBinding && typeof emailBinding.send === "function") {
      try {
        await emailBinding.send({
          from: "intake@pistacks.com",
          to: "nitin.sngwn@gmail.com",
          replyTo: rawEmail,
          subject,
          text,
        });
        delivered = true;
      } catch {
        delivered = false;
      }
    }

    if (delivered) {
      emitOps(ctx, request, {
        app: OPS_APP,
        kind: "funnel",
        stage: "lead_intent",
        route: "/api/v1/lead",
        context: `${plan}:${currency}:${referenceId}`,
      });
    } else {
      emitOps(ctx, request, {
        app: OPS_APP,
        kind: "error",
        route: "/api/v1/lead",
        errorName: "LeadEmailDeliveryError",
        message: `Wise invoice lead email delivery failed (${referenceId})`,
      });
    }
  }

  const nextSteps = internal
    ? `Dry run only (${referenceId}). No email was sent.`
    : delivered
      ? `Invoice request sent (${referenceId}). Expect a ${currency} Wise B2B invoice from ClearRecon within 1 business day.`
      : `Delivery wasn’t confirmed (${referenceId}). Send the prepared email to nitin@pistacks.com to finish your ${currency} invoice request.`;

  return conversionJson(
    {
      ok: true,
      referenceId,
      plan,
      currency,
      delivered,
      mailtoHref,
      nextSteps,
    },
    200,
    corsHeaders
  );
}

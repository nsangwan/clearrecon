import { createHmac } from "node:crypto";

export const OPS_INGEST_URL = "https://ops.pistacks.com/v1/ingest";
export const OPS_APP = "clearrecon";
export const SENTRY_DSN =
  "https://a6ece365d66b333fa3150821380f3691@o4511750465650688.ingest.de.sentry.io/4512593906761808";

// Scope the HMAC to checkout analytics. Never send the address to Ops.
export function checkoutIpHash(request: Request, key?: string): string | undefined {
  const ip = request.headers.get("cf-connecting-ip");
  // Cloudflare assigns a shared sentinel to cross-zone Worker subrequests.
  if (!ip || !key || ip === "2a06:98c0:3600::103") return undefined;
  return createHmac("sha256", key).update(OPS_APP + ":checkout:" + ip).digest("hex").slice(0, 16);
}

const clients = new Set([
  "claude", "claude-ai", "claude-desktop", "claude-code", "claude-vscode",
  "chatgpt", "codex", "codex-mcp-client", "cursor", "vscode", "cline", "windsurf",
  "gemini-cli", "mcp-inspector", "inspector", "mcp-remote",
]);

// Stateless MCP calls may omit the initialize payload. Only forward known families.
export function mcpClient(request: Request, params: Record<string, unknown>): string {
  const meta = params._meta as { clientInfo?: { name?: unknown } } | undefined;
  const info = params.clientInfo as { name?: unknown } | undefined;
  const agent = request.headers.get("user-agent")?.split(/[\s/]/, 1)[0];
  for (const raw of [meta?.clientInfo?.name, info?.name, request.headers.get("mcp-client-name"), agent]) {
    if (typeof raw !== "string" || raw.length > 64) continue;
    const label = raw.trim().toLowerCase().replace(/ +/g, "-");
    if (clients.has(label)) return label;
  }
  return "unknown";
}

export type OpsEventPayload =
  | {
      app: string;
      kind: "error";
      route: string;
      errorName: string;
      message: string;
      stack?: string;
    }
  | {
      app: string;
      kind: "funnel";
      stage: "pageview" | "sample_run" | "real_run" | "own_data_success" | "mcp_call" | "upgrade_click" | "lead_intent" | "export";
      route: string;
      context?: string;
      ipHash?: string;
      toolName?: string;
      clientInfo?: { name: string };
    }
  | {
      app: string;
      kind: "friction";
      route: string;
      category: "verifier_fail" | "user_report" | "client_friction";
      rule: string;
      message: string;
      context?: string;
    };

export interface SentryStackFrame {
  filename: string;
  function?: string;
  lineno?: number;
  colno?: number;
  in_app?: boolean;
}

export function sanitizeOpsMessage(raw: string, maxLen = 240): string {
  return String(raw || "")
    .replace(/\b(?:Bearer\s+)[A-Za-z0-9._-]+/gi, "[redacted_key]")
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[email]")
    .replace(/\b[A-Z]{2}\d{2}[A-Z0-9]{11,30}\b/g, "[iban]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

export function parseSentryDsn(dsn: string): { dsn: string; endpoint: string } | null {
  if (!dsn) return null;
  try {
    const u = new URL(dsn);
    const publicKey = u.username;
    const projectId = u.pathname.replace(/^\/+/, "").trim();
    if (!publicKey || !u.host || !projectId) return null;
    return {
      dsn,
      endpoint: `${u.protocol}//${u.host}/api/${projectId}/envelope/?sentry_key=${encodeURIComponent(publicKey)}&sentry_version=7`,
    };
  } catch {
    return null;
  }
}

export function parseStackFrames(stack?: string): SentryStackFrame[] {
  if (!stack) return [];
  const frames: SentryStackFrame[] = [];
  for (const rawLine of stack.split("\n")) {
    const line = rawLine.trim();
    const m1 = /^at\s+(.+?)\s+\((.+):(\d+):(\d+)\)$/.exec(line);
    if (m1) {
      frames.push({
        function: m1[1],
        filename: m1[2],
        lineno: Number(m1[3]),
        colno: Number(m1[4]),
        in_app: !m1[2].includes("node_modules"),
      });
      continue;
    }
    const m2 = /^at\s+(.+):(\d+):(\d+)$/.exec(line);
    if (m2) {
      frames.push({
        function: "<anonymous>",
        filename: m2[1],
        lineno: Number(m2[2]),
        colno: Number(m2[3]),
        in_app: !m2[1].includes("node_modules"),
      });
    }
  }
  return frames.reverse();
}

function sanitizeRequestUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    return `${u.origin}${u.pathname}`;
  } catch {
    return rawUrl.slice(0, 200);
  }
}

export const SENTRY_SKIPPED_FRICTION_RULES = new Set<string>([
  "MISSING_RAW_TEXT",
  "PARSE_EMPTY_LINES",
  "MCP_PARSE_EMPTY_LINES",
  "MCP_PARSE_INVALID_LINES",
  "MCP_INVALID_RECONCILIATION_RESULT",
]);

export function shouldReportToSentry(
  event: OpsEventPayload
): event is Extract<OpsEventPayload, { kind: "error" | "friction" }> {
  if (event.kind === "error") return true;
  if (event.kind === "friction") {
    if (event.category === "client_friction") return false;
    return !SENTRY_SKIPPED_FRICTION_RULES.has(event.rule);
  }
  return false;
}

async function reportSentryEvent(
  event: OpsEventPayload,
  request?: Request,
  dsnOverride?: string
): Promise<void> {
  if (!shouldReportToSentry(event)) return;
  const parsed = parseSentryDsn(dsnOverride ?? SENTRY_DSN);
  if (!parsed) return;

  const eventId = crypto.randomUUID().replace(/-/g, "");
  const nowIso = new Date().toISOString();
  const ua = request?.headers.get("user-agent");

  const basePayload: Record<string, unknown> = {
    event_id: eventId,
    timestamp: nowIso,
    platform: "javascript",
    environment: "production",
    server_name: `${event.app}.pistacks.com`,
    transaction: event.route,
    sdk: { name: "pistack.workers.envelope", version: "1.0.0" },
    ...(request
      ? {
          request: {
            url: sanitizeRequestUrl(request.url),
            method: request.method,
            ...(ua ? { headers: { "User-Agent": ua } } : {}),
          },
        }
      : {}),
  };

  let sentryEvent: Record<string, unknown>;
  if (event.kind === "error") {
    const frames = parseStackFrames(event.stack);
    sentryEvent = {
      ...basePayload,
      level: "error",
      tags: {
        app: event.app,
        route: event.route,
        kind: "error",
      },
      exception: {
        values: [
          {
            type: event.errorName || "Error",
            value: event.message,
            ...(frames.length > 0 ? { stacktrace: { frames } } : {}),
          },
        ],
      },
    };
  } else {
    sentryEvent = {
      ...basePayload,
      level: "warning",
      message: {
        formatted: `[${event.app}] ${event.rule}: ${event.message}`,
      },
      fingerprint: [event.app, event.category, event.rule],
      tags: {
        app: event.app,
        rule: event.rule,
        category: event.category,
        route: event.route,
      },
      ...(event.context ? { extra: { context: event.context } } : {}),
    };
  }

  const envelopeHeader = JSON.stringify({
    event_id: eventId,
    sent_at: nowIso,
    dsn: parsed.dsn,
    sdk: { name: "pistack.workers.envelope", version: "1.0.0" },
  });
  const itemHeader = JSON.stringify({ type: "event" });
  const envelopeBody = `${envelopeHeader}\n${itemHeader}\n${JSON.stringify(sentryEvent)}`;

  await fetch(parsed.endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-sentry-envelope" },
    body: envelopeBody,
  }).catch(() => {});
}

export const internalQueryMarkers = ["internal", "qa", "preview"] as const;

export function synthetic(request: Request): boolean {
  const url = new URL(request.url);
  return request.headers.has("x-vitest") || request.headers.has("x-ops-capture") ||
    ["x-pistack-internal", "x-synthetic", "x-pistack-synthetic", "x-pistack-probe"].some(
      name => /^(1|true)$/i.test(request.headers.get(name) ?? "")
    ) || internalQueryMarkers.some(name => url.searchParams.getAll(name).includes("1")) ||
    /\b(smoke|synthetic|probe|uptimerobot|healthcheck)\b/i.test(request.headers.get("user-agent") ?? "");
}

export function shouldSkipOpsFetch(request?: Request): boolean {
  if (request && synthetic(request)) return true;
  const metaEnv = (import.meta as unknown as { env?: { VITEST?: unknown; MODE?: string } }).env;
  const g = globalThis as Record<string, unknown>;
  if (metaEnv?.VITEST || metaEnv?.MODE === "test" || g.__vitest_worker__ || g.__vitest_environment__ ||
      (typeof process !== "undefined" && (process.env?.VITEST || process.env?.NODE_ENV === "test"))) {
    return request?.headers.get("x-ops-telemetry-test") !== "1";
  }
  if (request) {
    try {
      const host = new URL(request.url).hostname.toLowerCase();
      return !["clearrecon.pistacks.com", "clearrecon.nitin-sngwn.workers.dev", "clearrecon.preps.in"].includes(host);
    } catch {
      return true;
    }
  }
  return false;
}

function excludedPaymentSource(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const fields = value as Record<string, unknown>;
  for (const [name, flag] of Object.entries(fields)) {
    const key = name.replaceAll("_", "").toLowerCase();
    if (/^(is)?(sandbox|test|synthetic|internal|refunded|cancelled|canceled)$/.test(key) &&
        flag !== false && flag !== 0 && flag !== "false" && flag !== "0") return true;
    if (["live", "livemode", "islive", "paid"].includes(key) &&
        flag !== true && flag !== 1 && flag !== "true" && flag !== "1") return true;
    if (["refundedat", "canceledat", "cancelledat"].includes(key) && flag != null) return true;
    if (key === "refundedamount" && flag != null && flag !== 0) return true;
    if (key === "status" && typeof flag === "string" && /refund|cancel/i.test(flag)) return true;
  }
  return [fields.source, fields.environment, fields.mode].some(value =>
    typeof value === "string" && /(?:^|[^a-z0-9])(sandbox|test|testing|qa|synthetic|internal|smoke|mock|staging|local|dev|development|preview)(?:$|[^a-z0-9])/i.test(value));
}

export function polarPaymentEvidence(request: Request, payload: Record<string, unknown>, data: Record<string, unknown>) {
  if (synthetic(request) || !["clearrecon.pistacks.com", "clearrecon.preps.in"].includes(new URL(request.url).hostname)) return;
  if ((payload.type ?? payload.event_type) !== "order.paid" || data.paid !== true ||
      (data.status != null && data.status !== "paid") ||
      [payload, payload.metadata, data, data.metadata, data.subscription].some(excludedPaymentSource)) return;
  const orderId = data.id ?? data.order_id;
  const cents = data.total_amount;
  if (typeof orderId !== "string" || !orderId.trim() ||
      (data.order_id != null && data.order_id !== orderId) ||
      typeof cents !== "number" || !Number.isSafeInteger(cents) || cents <= 0) return;
  return { orderId: orderId.trim(), totalAmountCents: cents };
}

export async function sendPolarPaid(orderDigest: string, totalAmountCents: number): Promise<number> {
  const response = await fetch("https://ops.pistacks.com/v1/event", {
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(5000),
    headers: {
      "Content-Type": "application/json", "User-Agent": "ClearRecon-Billing/1.0",
      "Idempotency-Key": orderDigest,
    },
    body: JSON.stringify({
      app: OPS_APP, kind: "funnel", stage: "checkout_paid", route: "/api/webhooks/polar",
      context: "polar:order.paid", isBot: false, order_id: orderDigest, totalAmountCents,
    }),
  });
  return response.status;
}

export async function reportOps(event: OpsEventPayload, request?: Request): Promise<void> {
  if (shouldSkipOpsFetch(request)) return;
  try {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    const ua = request?.headers.get("user-agent");
    // MCP run and friction events also originate from the Worker.
    if (event.route === "/mcp") {
      headers["User-Agent"] = "ClearRecon-MCP/1.0";
    } else if (ua) headers["User-Agent"] = ua;
    // Workspace, dispute and receipt URLs must never reach Ops.
    const opsTask = fetch(OPS_INGEST_URL, {
      method: "POST",
      headers,
      body: JSON.stringify(event),
    }).catch(() => {});

    const tasks: Promise<unknown>[] = [opsTask];
    if (shouldReportToSentry(event)) {
      tasks.push(reportSentryEvent(event, request).catch(() => {}));
    }
    await Promise.allSettled(tasks);
  } catch {
    // Telemetry must never disrupt request handling
  }
}

export function emitOps(
  ctx: Pick<ExecutionContext, "waitUntil"> | undefined,
  request: Request | undefined,
  event: OpsEventPayload
): void {
  const promise = reportOps(event, request).catch(() => {});
  if (ctx && typeof ctx.waitUntil === "function") {
    try {
      ctx.waitUntil(promise);
    } catch {
      // Ignore synthetic test execution contexts
    }
  }
}

export function emitRun(
  emit: (event: OpsEventPayload) => void,
  request: Request,
  route: string,
  builtInSample: boolean,
  succeeded: boolean
): void {
  const sample = builtInSample || request.headers.get("X-PiStack-Sample") === "1";
  const event = { app: OPS_APP, kind: "funnel", route } as const;
  emit({ ...event, stage: sample ? "sample_run" : "real_run" });
  if (!sample && succeeded) emit({ ...event, stage: "own_data_success" });
}

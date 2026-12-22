import { synthetic } from "./opsTelemetry";

declare global {
  interface Env {
    OPS_EVAL_INGEST_TOKEN?: string;
  }
}

const redacted = "[REDACTED]";
const sensitive = /authorization|apikey|secret|password|passwd|token|cookie|privatekey|licensekey|workspaceid|sessionid|credential|cardnumber|^pan$/i;

function scrubText(text: string): string {
  // A credential column can contain opaque values with no detectable prefix.
  if (/^[^\r\n]*(?:api[ _-]?key|password|private[ _-]?key|secret|access[ _-]?token)["']?\s*[,;\t]/i.test(text)) {
    return redacted;
  }
  return text
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/gi, redacted)
    .replace(/\b(?:Bearer|Basic)\s+[^\s"',;]+/gi, redacted)
    .replace(/(?:api[ _-]?key|passw(?:or)?d|secret|token|cookie|authorization|license[ _-]?key)["']?\s*[:=]\s*[^\r\n,;]*/gi, redacted)
    .replace(/\b(?:sk[-_]|pk_|whsec_|gh[pousr]_|github_pat_|apify_api_|polar_|AKIA|AIza|xox[baprs]-|eyJ)[a-z0-9_.~+/=-]+/gi, redacted)
    .replace(/(?:\d[\s-]*){11,}\d/g, redacted);
}

// Normalization retains aliases and arbitrary extra caller fields. Send only the
// canonical reconciliation inputs, excluding workspace and billing metadata.
function reconciliationInput(args: Record<string, unknown>) {
  const fields = [
    "vendorName", "currency", "statementCutoffDate", "forceLedgerFormat",
    "statementCsv", "ledgerCsv", "statementRawText", "statementLines", "ledgerLines",
    "statementOpeningCents", "ledgerOpeningCents", "maxWriteOffCents", "cutoffIgnoreDays",
    "writeOffAccount", "exportFormat",
  ];
  return Object.fromEntries(fields.filter(key => args[key] !== undefined).map(key => [key, args[key]]));
}

const encoder = new TextEncoder();
function bounded(value: unknown, maxBytes: number): unknown {
  let remaining = maxBytes;
  function scrub(item: unknown, depth: number): unknown {
    if (depth > 10 || remaining <= 0) return "[truncated]";
    remaining -= 4;
    if (typeof item === "number" && Math.abs(item) >= 1e11) return redacted;
    if (typeof item === "string") {
      const clean = scrubText(item);
      remaining -= clean.length;
      return clean.slice(0, maxBytes);
    }
    if (Array.isArray(item)) {
      const rows = [];
      for (const row of item) {
        if (remaining <= 0) { rows.push("[truncated]"); break; }
        rows.push(scrub(row, depth + 1));
      }
      return rows;
    }
    if (item && typeof item === "object") {
      const out: Record<string, unknown> = Object.create(null);
      for (const [key, field] of Object.entries(item)) {
        if (remaining <= 0) { out.truncated = true; break; }
        remaining -= key.length;
        out[scrubText(key)] = sensitive.test(key.replace(/[^a-z0-9]/gi, "")) ? redacted : scrub(field, depth + 1);
      }
      return out;
    }
    return item;
  }
  const clean = scrub(value, 0);
  const bytes = encoder.encode(JSON.stringify(clean));
  if (bytes.length <= maxBytes) return clean;
  // Leave space to escape the preview as a JSON string a second time.
  const preview = new TextDecoder().decode(bytes.subarray(0, maxBytes / 2 - 64));
  const summary = { truncated: true, preview };
  return Array.isArray(value) ? [summary] : summary;
}

export type CaptureRun = (input: unknown, output: unknown, warnings?: string[], errors?: string[]) => void;

export function runCapture(request: Request, env: Env, ctx: ExecutionContext, route: string): CaptureRun {
  const start = Date.now();
  return (input, output, warnings = [], errors = []) => {
    const token = env.OPS_EVAL_INGEST_TOKEN?.trim();
    if (!token || synthetic(request) || request.headers.get("X-PiStack-Sample") === "1") return;
    const end = Date.now();
    const send = async () => {
      // Yield before scrubbing so the response can leave the Worker first.
      await new Promise(resolve => setTimeout(resolve, 0));
      let payload = input;
      if (route === "/api/v1/reconcile") payload = reconciliationInput(input as Record<string, unknown>);
      if (route === "/mcp") {
        const tool = input as { name: string; arguments: Record<string, unknown> };
        payload = { name: tool.name, arguments: reconciliationInput(tool.arguments) };
      }
      const body = JSON.stringify({
        app: "clearrecon", route, runId: crypto.randomUUID(),
        inputPayload: bounded(payload, 27000), outputPayload: bounded(output, 27000),
        warnings: bounded(warnings, 4000), errors: bounded(errors, 4000),
        durationMs: Math.max(0, end - start), ts: new Date(end).toISOString(),
      });
      if (encoder.encode(body).length >= 65536) return;
      await fetch("https://ops.pistacks.com/v1/evals/real-runs", {
        method: "POST", redirect: "manual", signal: AbortSignal.timeout(5000),
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
        body,
      });
    };
    try {
      ctx.waitUntil(send().catch(() => {}));
    } catch {
      // Capture is optional even when the execution context has expired.
    }
  };
}

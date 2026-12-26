import { synthetic } from "./opsTelemetry";

declare global {
  interface Env {
    OPS_EVAL_INGEST_TOKEN?: string;
  }
}

const redacted = "[REDACTED]";
const encoder = new TextEncoder();
const credentialColumn = /(?:api[ _-]?key|passw(?:or)?d|private[ _-]?key|secret|(?:access[ _-]?)?token|authorization|cookie|license[ _-]?key|credential)["']? *(?:,|;|\t|\r|\n|$)/i;

type Fields = Record<string, unknown>;
function fields(value: unknown): Fields {
  return value && typeof value === "object" ? value as Fields : {};
}

// Never copy caller keys, row values, generated prose or formatted amounts.
// Even references and warning messages can contain names and contact details.
function inputSummary(input: Fields) {
  const summary: Fields = {};
  for (const key of ["rawText", "statementCsv", "ledgerCsv", "statementRawText", "ledgerRawText"]) {
    const text = input[key];
    if (typeof text !== "string") continue;
    if (credentialColumn.test(text.trimStart().split(/[\r\n]/, 1)[0])) return { credentialColumn: true };
    summary[key] = redacted;
    const bytes = encoder.encode(text).length;
    summary[key + "Bytes"] = bytes;
    if (bytes > 27000) summary.truncated = true;
  }
  for (const key of ["statementLines", "ledgerLines"]) {
    const rows = input[key];
    if (Array.isArray(rows)) summary[key + "Count"] = rows.length;
  }
  return summary;
}

function metrics(value: unknown, keys: string[]) {
  const source = fields(value);
  const result: Fields = {};
  for (const key of keys) {
    const n = source[key];
    if (typeof n === "number" && Number.isSafeInteger(n) && Math.abs(n) < 1e11) result[key] = n;
  }
  return result;
}

function outputSummary(output: Fields) {
  const proof = fields(output.balanceProof ?? output);
  return {
    ...metrics(output, ["openingBalanceCents", "extractedClosingBalanceCents",
      "computedClosingBalanceCents", "balanceDiscrepancyCents"]),
    lineCount: Array.isArray(output.lines) ? output.lines.length : undefined,
    balanceEquationVerified: typeof output.balanceEquationVerified === "boolean" ? output.balanceEquationVerified : undefined,
    summary: metrics(output.summary, ["totalStatementLines", "totalLedgerLines", "matchedGroupsCount",
      "exactMatchesCount", "discrepancyMatchesCount", "fuzzyMatchesCount", "splitPaymentMatchesCount",
      "autoWrittenOffCount", "autoWrittenOffCents", "missingInLedgerCount", "unappliedCreditsCount",
      "paymentsInTransitCount", "ledgerOnlyInvoicesCount", "ledgerOnlyCreditsCount", "duplicateChargesCount", "cutoffExplainedPaymentsCount"]),
    balanceProof: {
      ...metrics(proof, ["statementClosingCents", "ledgerClosingCents", "targetGapCents",
        "unexplainedDiffCents", "explainedGapCents", "missingInvoicesCents", "duplicateChargesCents",
        "unappliedCreditsCents", "paymentsInTransitCents", "amountVariancesCents", "otherAdjustmentsCents"]),
      isPennyExact: typeof proof.isPennyExact === "boolean" ? proof.isPennyExact : undefined,
    },
  };
}

function diagnosticCodes(messages: string[]) {
  return messages.slice(0, 100).map(message =>
    message === "EXTRACT_ZERO_LINES" || message === "EXTRACT_BALANCE_MISMATCH" ? message : redacted);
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
      const tool = route === "/mcp" ? fields(input) : undefined;
      const args = inputSummary(fields(tool ? tool.arguments : input));
      const name = tool?.name;
      const inputPayload = tool ? {
        name: name === "reconcile_vendor_statement" || name === "summarize_discrepancies" ? name : redacted,
        arguments: args,
      } : args;
      const body = JSON.stringify({
        app: "clearrecon", route, runId: crypto.randomUUID(),
        inputPayload, outputPayload: args.credentialColumn ? { redacted: true } : outputSummary(fields(output)),
        warnings: diagnosticCodes(warnings), errors: diagnosticCodes(errors),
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

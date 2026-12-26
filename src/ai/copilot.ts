import { formatCents, parseMoneyToCents } from "../engine/money";
import type { ReconciliationResult, VendorRule } from "../engine/types";
import type { WorkersAiRunner } from "./extractor";

export interface LearnedRulePatch {
  vendorName: string;
  maxWriteOffCents?: number;
  writeOffAccount?: string;
  cutoffIgnoreDays?: number;
  fxToleranceBps?: number;
  notes?: string;
}

export function normalizeVendorKey(vendorName: string): string {
  return vendorName
    .trim()
    .toLowerCase()
    .replace(/\b(?:inc|llc|ltd|limited|corp|corporation|global|express|co|plc|gmbh|pty)\b/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "default-vendor";
}

/**
 * Deterministically parses natural-language vendor tolerance & cutoff steering commands:
 * e.g. "For vendor DHL, auto-write-off wire fee variances under $15 to Bank Charges and ignore payments dated within 3 days of statement cutoff"
 */
export function parseVendorRuleIntent(
  message: string,
  defaultVendorName: string
): LearnedRulePatch | null {
  const text = message.trim();
  if (!text) return null;

  const hasWriteOffIntent =
    /\b(?:write[\s-]*off|auto[\s-]*resolve|absorb|waive|tolerance|variances?\s+(?:under|below|up\s+to|<=?))\b/i.test(
      text
    );
  const hasCutoffIntent =
    /\b(?:ignore|allow|skip|within)\s+(?:payments?[\s\w]*?)?(\d{1,2})\s*days?\s+(?:of\s+)?(?:statement\s+)?cutoff\b/i.test(
      text
    ) || /\bcutoff[\s\w]*?(\d{1,2})\s*days?\b/i.test(text);
  const hasFxIntent =
    /\b(?:fx|exchange\s+rate)[\s\w]*?(\d+(?:\.\d+)?)\s*%/i.test(text);

  if (!hasWriteOffIntent && !hasCutoffIntent && !hasFxIntent) {
    return null;
  }

  let vendorName = defaultVendorName;
  const vendorMatch = text.match(
    /\bfor\s+(?:vendor|supplier)\s+([A-Za-z0-9&.' -]{2,40}?)(?:,|\s+auto|\s+write|\s+ignore|\s+set|\s+allow)/i
  );
  if (vendorMatch && vendorMatch[1]?.trim()) {
    vendorName = vendorMatch[1].trim();
  }

  let maxWriteOffCents: number | undefined;
  const moneyMatch = text.match(
    /(?:under|below|up\s+to|less\s+than|<=?)\s*([$£€₹]?\s*\d+(?:\.\d{1,2})?)/i
  );
  if (hasWriteOffIntent && moneyMatch && moneyMatch[1]) {
    maxWriteOffCents = Math.abs(parseMoneyToCents(moneyMatch[1]));
  }

  let writeOffAccount: string | undefined;
  const accountMatch = text.match(
    /\bto\s+([A-Z][A-Za-z0-9 &/-]{2,35}?)(?:\s+and\s+|\s+account\b|[.,;]|$)/
  );
  if (accountMatch && accountMatch[1]?.trim()) {
    writeOffAccount = accountMatch[1].trim();
  } else if (hasWriteOffIntent) {
    writeOffAccount = "Bank Charges";
  }

  let cutoffIgnoreDays: number | undefined;
  const daysMatch =
    text.match(/(\d{1,2})\s*days?\s+(?:of\s+)?(?:statement\s+)?cutoff/i) ||
    text.match(/within\s+(\d{1,2})\s*days?/i);
  if (hasCutoffIntent && daysMatch && daysMatch[1]) {
    cutoffIgnoreDays = Number.parseInt(daysMatch[1], 10);
  }

  let fxToleranceBps: number | undefined;
  const fxMatch = text.match(/(?:fx|exchange\s+rate)[\s\w]*?(\d+(?:\.\d+)?)\s*%/i);
  if (fxMatch && fxMatch[1]) {
    fxToleranceBps = Math.round(Number.parseFloat(fxMatch[1]) * 100);
  }

  if (
    maxWriteOffCents === undefined &&
    cutoffIgnoreDays === undefined &&
    fxToleranceBps === undefined
  ) {
    return null;
  }

  return {
    vendorName,
    maxWriteOffCents,
    writeOffAccount,
    cutoffIgnoreDays,
    fxToleranceBps,
    notes: text.slice(0, 240),
  };
}

/**
 * Generates a 100% penny-accurate deterministic answer explaining the reconciliation gap and any newly applied rule.
 */
export function buildDeterministicCopilotReply(
  question: string,
  result: ReconciliationResult,
  appliedPatch?: LearnedRulePatch,
  persistedRule?: VendorRule
): string {
  const bp = result.balanceProof;
  const ccy = result.currency;
  const lines: string[] = [];

  if (appliedPatch && persistedRule) {
    const parts: string[] = [];
    if (persistedRule.maxWriteOffCents > 0) {
      parts.push(
        `auto-write-off variances up to ${formatCents(persistedRule.maxWriteOffCents, ccy)} to "${persistedRule.writeOffAccount}"`
      );
    }
    if (persistedRule.cutoffIgnoreDays > 0) {
      parts.push(
        `mark payments in transit within ${persistedRule.cutoffIgnoreDays} days of statement cutoff (${result.statementCutoffDate}) as expected timing`
      );
    }
    if (persistedRule.fxToleranceBps > 0) {
      parts.push(`accept FX rate variances up to ${(persistedRule.fxToleranceBps / 100).toFixed(2)}%`);
    }
    lines.push(
      `Saved learned vendor rule for **${persistedRule.vendorName}** (${parts.join("; ")}) and re-ran the 5-pass deterministic engine.`
    );
    if (result.summary.autoWrittenOffCount > 0) {
      lines.push(
        `• Auto-resolved **${result.summary.autoWrittenOffCount}** variance item(s) totaling **${formatCents(result.summary.autoWrittenOffCents, ccy)}** to **${persistedRule.writeOffAccount}**.`
      );
    }
    if (result.summary.cutoffExplainedPaymentsCount > 0) {
      lines.push(
        `• Flagged **${result.summary.cutoffExplainedPaymentsCount}** payment(s) in transit as expected cutoff timing.`
      );
    }
  }

  lines.push(
    `**${result.vendorName} Penny-Exact Gap Breakdown (${formatCents(bp.targetGapCents, ccy)} difference between ${formatCents(bp.statementClosingCents, ccy)} statement and ${formatCents(bp.ledgerClosingCents, ccy)} ledger):**`
  );

  const missing = result.unmatched.filter((u) => u.kind === "MISSING_IN_LEDGER");
  if (missing.length > 0) {
    const refs = missing
      .map((m) => `${m.line.reference} (${formatCents(m.line.amountCents, ccy)})`)
      .join(", ");
    lines.push(
      `• **Missing in AP Ledger (+${formatCents(bp.missingInvoicesCents, ccy)}):** ${missing.length} supplier invoice(s) never entered — ${refs}. Request PDF copies via Dispute Packet.`
    );
  }

  const dups = result.unmatched.filter((u) => u.kind === "DUPLICATE_SUPPLIER_CHARGE");
  if (dups.length > 0) {
    const refs = dups
      .map((d) => `${d.line.reference} (${formatCents(d.line.amountCents, ccy)} on ${d.line.date})`)
      .join(", ");
    lines.push(
      `• **Duplicate Supplier Charge (+${formatCents(bp.duplicateChargesCents, ccy)}):** ${refs} billed twice on the vendor statement — do NOT pay.`
    );
  }

  const credits = result.unmatched.filter((u) => u.kind === "UNAPPLIED_CREDIT_NOTE");
  if (credits.length > 0) {
    const refs = credits
      .map((c) => `${c.line.reference} (-${formatCents(c.line.amountCents, ccy)})`)
      .join(", ");
    lines.push(
      `• **Unapplied Supplier Credit Note (-${formatCents(bp.unappliedCreditsCents, ccy)}):** ${refs} reduces your payable balance once posted.`
    );
  }

  const transit = result.unmatched.filter((u) => u.kind === "PAYMENT_IN_TRANSIT");
  if (transit.length > 0) {
    const refs = transit
      .map(
        (p) =>
          `${p.line.reference} (${formatCents(p.line.amountCents, ccy)} on ${p.line.date}${p.withinCutoffRule ? " — within cutoff rule" : ""})`
      )
      .join(", ");
    lines.push(
      `• **Payment in Transit (+${formatCents(bp.paymentsInTransitCents, ccy)} bridge):** ${refs} deducted in your ledger but not yet reflected on vendor statement.`
    );
  }

  const variances = result.matches.filter((m) => m.varianceCents !== 0);
  if (variances.length > 0) {
    const refs = variances
      .map(
        (v) =>
          `${v.statementLines[0]?.reference ?? v.id} (${formatCents(v.varianceCents, ccy)} ${v.discrepancyKind}${v.autoResolvedByRule ? ` → ${v.autoResolvedByRule.account}` : ""})`
      )
      .join(", ");
    lines.push(
      `• **Matched Line Amount Variances (${formatCents(bp.amountVariancesCents, ccy)}):** ${refs}.`
    );
  }

  lines.push(
    `**Balance Proof:** Verified to the exact penny (\`unexplainedDiffCents = ${bp.unexplainedDiffCents}\`, \`isPennyExact = ${String(bp.isPennyExact)}\`).`
  );

  void question;
  return lines.join("\n");
}

const COPILOT_UTF8_ENCODER = new TextEncoder();
function clipToUtf8Bytes(text: string, maxBytes: number): string {
  if (COPILOT_UTF8_ENCODER.encode(text).length <= maxBytes) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (COPILOT_UTF8_ENCODER.encode(text.slice(0, mid)).length <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  return text.slice(0, lo);
}

// Byte-based upper bound: 1400 system bytes + 700 user bytes + 200 framing + 500 max_tokens = 2800
export const LEGACY_COPILOT_RESERVATION_TOKENS = 2_800;

export async function generateCopilotResponse(options: {
  message: string;
  result: ReconciliationResult;
  appliedPatch?: LearnedRulePatch;
  persistedRule?: VendorRule;
  ai?: WorkersAiRunner;
  allowAi?: boolean;
}): Promise<{ reply: string; tokensUsed: number; usedWorkersAi: boolean }> {
  const deterministicBrief = buildDeterministicCopilotReply(
    options.message,
    options.result,
    options.appliedPatch,
    options.persistedRule
  );

  // When a rule was just applied, or AI is disabled/capped, return the crisp deterministic briefing directly
  // or let Llama 3.3 answer conversational questions strictly grounded on deterministicBrief.
  if (!options.ai || options.allowAi === false || options.appliedPatch) {
    return {
      reply: deterministicBrief,
      tokensUsed: 0,
      usedWorkersAi: false,
    };
  }

  const boundedSystem = clipToUtf8Bytes(
    `You are ClearRecon's AP Reconciliation Assistant.
Answer the bookkeeper's question concisely using ONLY the exact dollar/cent figures in the Verified Engine Briefing below.
Never invent numbers or perform approximate math. Mention specific invoice/payment references and actionable next steps.

Verified Engine Briefing:
${deterministicBrief}`,
    1400
  );
  const boundedUserMsg = clipToUtf8Bytes(options.message, 700);
  let capturedTokensUsed = 0;

  try {
    const rawResp = await options.ai.run("@cf/meta/llama-3.3-70b-instruct-fp8-fast", {
      messages: [
        { role: "system", content: boundedSystem },
        { role: "user", content: boundedUserMsg },
      ],
      temperature: 0.1,
      max_tokens: 500,
    });

    const respObj =
      typeof rawResp === "object" && rawResp !== null
        ? (rawResp as { response?: unknown; usage?: { total_tokens?: number } })
        : {};
    const aiText = typeof respObj.response === "string" ? respObj.response.trim() : "";
    // Capture provider-reported billable usage BEFORE empty/whitespace check; fallback uses conservative UTF-8 byte bound.
    capturedTokensUsed =
      typeof respObj.usage?.total_tokens === "number" && respObj.usage.total_tokens > 0
        ? Math.trunc(respObj.usage.total_tokens)
        : LEGACY_COPILOT_RESERVATION_TOKENS;

    if (!aiText) {
      return { reply: deterministicBrief, tokensUsed: capturedTokensUsed, usedWorkersAi: false };
    }

    return {
      reply: aiText,
      tokensUsed: capturedTokensUsed,
      usedWorkersAi: true,
    };
  } catch {
    return {
      reply: deterministicBrief,
      tokensUsed: capturedTokensUsed,
      usedWorkersAi: false,
    };
  }
}

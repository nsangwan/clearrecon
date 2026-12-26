import { formatCents } from "./money";
import type { ReconciliationResult } from "./types";

export interface InquiryEmailDraft {
  subject: string;
  plainText: string;
  emlContent: string;
  filename: string;
}

/**
 * Strips CR, LF, and control characters from header values to prevent RFC-5322 header injection.
 */
function sanitizeHeaderValue(raw: string): string {
  return raw.replace(/[\r\n\x00-\x1F\x7F]+/g, " ").replace(/\s+/g, " ").trim();
}

/**
 * Encodes a UTF-8 header value with RFC-2047 Base64 chunked to <= 75 chars per encoded-word.
 */
function encodeRfc2047Subject(subject: string): string {
  const clean = sanitizeHeaderValue(subject);
  if (/^[\x20-\x7E]*$/.test(clean)) return clean;
  const bytes = new TextEncoder().encode(clean);
  const words: string[] = [];
  // 36 UTF-8 bytes -> 48 Base64 chars + 12 chars overhead = 60 chars (<= 75 RFC-2047 limit)
  for (let offset = 0; offset < bytes.length; ) {
    let end = Math.min(offset + 36, bytes.length);
    // Avoid splitting in the middle of a multi-byte UTF-8 sequence (continuation bytes 0x80..0xBF)
    while (end < bytes.length && (bytes[end] & 0xc0) === 0x80 && end > offset + 1) {
      end--;
    }
    let binary = "";
    for (let i = offset; i < end; i++) binary += String.fromCharCode(bytes[i]);
    words.push(`=?UTF-8?B?${btoa(binary)}?=`);
    offset = end;
  }
  return words.join("\r\n ");
}

function toBase64Body(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  const b64 = btoa(binary);
  // Fold at 76 chars per RFC-2045
  return b64.replace(/.{1,76}/g, "$&\r\n").replace(/\r\n$/, "");
}

/**
 * Generates a neutral, factual, supplier-ready AP reconciliation inquiry draft (.eml + plain text).
 * Excludes private GL accounts, internal notes, and fabricated sender/recipient headers.
 */
export function buildSupplierInquiryEmail(
  result: ReconciliationResult,
  options: { companyName?: string; shareUrl?: string } = {}
): InquiryEmailDraft {
  const vendor = sanitizeHeaderValue(result.vendorName || "Supplier");
  const company = sanitizeHeaderValue(options.companyName || "Accounts Payable Team");
  const ccy = result.currency;
  const bp = result.balanceProof;

  const subject = `Statement Reconciliation Inquiry — ${vendor} (Cutoff ${result.statementCutoffDate})`;

  const activeUnmatched = result.unmatched.filter((u) => !u.excludedByOverride);
  const disputedDuplicates = result.unmatched.filter(
    (u) =>
      u.kind === "DUPLICATE_SUPPLIER_CHARGE" ||
      u.excludedByOverride?.reason === "DISPUTED_DUPLICATE"
  );
  const missingBills = activeUnmatched.filter((u) => u.kind === "MISSING_IN_LEDGER");
  const unappliedCredits = activeUnmatched.filter((u) => u.kind === "UNAPPLIED_CREDIT_NOTE");
  const paymentsInTransit = activeUnmatched.filter((u) => u.kind === "PAYMENT_IN_TRANSIT");
  const paymentReversals = activeUnmatched.filter((u) => u.kind === "PAYMENT_REVERSAL");

  const lines: string[] = [
    `Hello ${vendor} Accounts Receivable Team,`,
    "",
    `We have completed our reconciliation of your statement as of ${result.statementCutoffDate}.`,
    `Statement Balance: ${formatCents(bp.statementClosingCents, ccy)}`,
    `Our AP Ledger Balance: ${formatCents(bp.ledgerClosingCents, ccy)}`,
    `Net Reconciling Difference: ${formatCents(bp.targetGapCents, ccy)}`,
    "",
    "To finalize our month-end close, could you please assist with the following specific items?",
  ];

  if (missingBills.length > 0) {
    lines.push("", "1. Invoice Copies Requested (not currently matched in our AP ledger):");
    for (const item of missingBills) {
      lines.push(`   - ${item.line.reference} | Date: ${item.line.date} | Amount: ${formatCents(item.line.amountCents, ccy)}`);
    }
  }

  if (disputedDuplicates.length > 0) {
    lines.push("", "2. Potential Duplicate Statement Charges (please confirm and issue credit/removal if duplicated):");
    for (const item of disputedDuplicates) {
      lines.push(`   - ${item.line.reference} | Date: ${item.line.date} | Amount: ${formatCents(item.line.amountCents, ccy)}`);
    }
  }

  if (unappliedCredits.length > 0) {
    lines.push("", "3. Credit Notes on Statement (please confirm credit memo PDF for our records):");
    for (const item of unappliedCredits) {
      lines.push(`   - ${item.line.reference} | Date: ${item.line.date} | Amount: -${formatCents(item.line.amountCents, ccy)}`);
    }
  }

  if (paymentsInTransit.length > 0) {
    lines.push("", "4. Payments Recorded in Our AP Ledger Not Yet Reflected on Statement (please confirm allocation):");
    for (const item of paymentsInTransit) {
      lines.push(`   - ${item.line.reference} | Recorded Date: ${item.line.date} | Amount: ${formatCents(item.line.amountCents, ccy)}`);
    }
  }

  if (paymentReversals.length > 0) {
    lines.push("", "5. Payment Reversals Requiring Confirmation:");
    for (const item of paymentReversals) {
      lines.push(`   - ${item.line.reference} | Date: ${item.line.date} | Amount: +${formatCents(item.line.amountCents, ccy)}`);
    }
  }

  if (options.shareUrl) {
    const safeUrl = sanitizeHeaderValue(options.shareUrl);
    lines.push(
      "",
      "You can also review the full itemized reconciliation packet and confirm status directly online:",
      safeUrl
    );
  }

  lines.push("", "Thank you for your assistance,", company);

  const plainText = lines.join("\n");
  const crlfBody = plainText.replace(/\r?\n/g, "\r\n");

  const emlHeaders = [
    "X-Unsent: 1",
    `Subject: ${encodeRfc2047Subject(subject)}`,
    "MIME-Version: 1.0",
    'Content-Type: text/plain; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
  ];
  const emlContent = `${emlHeaders.join("\r\n")}\r\n\r\n${toBase64Body(crlfBody)}\r\n`;

  const slug = vendor.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "supplier";
  const filename = `clearrecon-inquiry-${slug}-${result.statementCutoffDate}.eml`;

  return { subject, plainText, emlContent, filename };
}

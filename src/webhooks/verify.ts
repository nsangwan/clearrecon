/**
 * Constant-time Web Crypto HMAC-SHA256 verification for Polar.sh & Dodo Payments webhooks.
 * Supports both Standard Webhooks (`webhook-id`, `webhook-timestamp`, `webhook-signature: v1,<base64>`)
 * and legacy hex-encoded HMAC-SHA256 headers for Dodo only.
 */

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim().replace(/^sha256=/i, "");
  if (clean.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(clean)) {
    return new Uint8Array(0);
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function decodeStandardWebhookSecret(secret: string): Uint8Array {
  const trimmed = secret.trim();
  if (trimmed.startsWith("whsec_")) {
    const b64 = trimmed.slice("whsec_".length);
    try {
      const bin = atob(b64);
      const arr = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      return arr;
    } catch {
      return new TextEncoder().encode(trimmed);
    }
  }
  return new TextEncoder().encode(trimmed);
}

/**
 * Constant-time string comparison using fixed-size SHA-256 digests + crypto.subtle.timingSafeEqual
 */
export async function constantTimeStringEqual(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  const subtleWithTiming = crypto.subtle as SubtleCrypto & {
    timingSafeEqual?: (left: ArrayBuffer, right: ArrayBuffer) => boolean;
  };
  if (typeof subtleWithTiming.timingSafeEqual === "function") {
    return subtleWithTiming.timingSafeEqual(hashA, hashB);
  }
  // Fallback constant-time XOR loop over fixed 32-byte SHA-256 digests (for environments lacking subtle.timingSafeEqual)
  const viewA = new Uint8Array(hashA);
  const viewB = new Uint8Array(hashB);
  let diff = 0;
  for (let i = 0; i < 32; i++) {
    diff |= viewA[i] ^ viewB[i];
  }
  return diff === 0;
}

export async function computeHmacSha256(
  secretBytes: Uint8Array,
  message: string
): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    secretBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return new Uint8Array(sig);
}

export interface WebhookVerificationResult {
  valid: boolean;
  eventId: string;
  reason?: string;
}

export async function verifyWebhookHmac(options: {
  provider: "polar" | "dodo";
  headers: Headers;
  rawBody: string;
  secret: string;
  nowEpochSeconds?: number;
}): Promise<WebhookVerificationResult> {
  const { headers, rawBody, secret } = options;
  if (!secret || !secret.trim()) {
    return { valid: false, eventId: "", reason: "Webhook secret is not configured." };
  }

  const webhookId =
    headers.get("webhook-id") ||
    headers.get("svix-id") ||
    headers.get(`x-${options.provider}-delivery-id`) ||
    "";
  const webhookTimestamp =
    headers.get("webhook-timestamp") || headers.get("svix-timestamp") || "";
  const stdSigHeader =
    headers.get("webhook-signature") || headers.get("svix-signature") || "";

  // Path 1: Standard Webhooks (used by Polar.sh and Dodo Payments)
  if (webhookId && webhookTimestamp && stdSigHeader) {
    const tsNum = Number(webhookTimestamp);
    const nowSec = options.nowEpochSeconds ?? Math.floor(Date.now() / 1000);
    if (!/^\d+$/.test(webhookTimestamp) || !Number.isSafeInteger(tsNum) || Math.abs(nowSec - tsNum) > 300) {
      return {
        valid: false,
        eventId: webhookId,
        reason: "Webhook timestamp is outside the 5-minute replay tolerance window.",
      };
    }

    const signedContent = `${webhookId}.${webhookTimestamp}.${rawBody}`;
    const secretBytes = decodeStandardWebhookSecret(secret);
    if (!secretBytes.length) return { valid: false, eventId: webhookId, reason: "Empty webhook key." };
    const expectedBytes = await computeHmacSha256(secretBytes, signedContent);
    const expectedB64 = bytesToBase64(expectedBytes);

    // Also try UTF-8 raw secret bytes in case a non-base64 whsec_ string was provided
    const rawUtf8Bytes = await computeHmacSha256(
      new TextEncoder().encode(secret),
      signedContent
    );
    const expectedRawB64 = bytesToBase64(rawUtf8Bytes);

    const candidates = stdSigHeader
      .split(/,(?=\s*v\d+,)|\s+/)
      .map((part) => part.trim())
      .filter((part) => /^v1,[A-Za-z0-9+/]{43}=$/.test(part))
      .map((part) => part.slice(3));

    for (const candidate of candidates) {
      const okDecoded = await constantTimeStringEqual(candidate, expectedB64);
      const okRaw = await constantTimeStringEqual(candidate, expectedRawB64);
      if (okDecoded || okRaw) {
        return { valid: true, eventId: webhookId };
      }
    }

    return { valid: false, eventId: webhookId, reason: "Invalid Standard Webhooks HMAC signature." };
  }

  // Body-only signatures cannot enforce Polar's replay window.
  if (options.provider === "polar") {
    return { valid: false, eventId: "", reason: "Missing Standard Webhooks headers." };
  }
  const directHexHeader =
    headers.get(`x-${options.provider}-signature`) || headers.get("x-webhook-signature") || "";
  if (directHexHeader) {
    const expectedBytes = await computeHmacSha256(
      new TextEncoder().encode(secret.trim()),
      rawBody
    );
    const expectedHex = bytesToHex(expectedBytes);
    const providedClean = bytesToHex(hexToBytes(directHexHeader));
    if (providedClean && (await constantTimeStringEqual(providedClean, expectedHex))) {
      const fallbackId = webhookId || `evt_${expectedHex.slice(0, 24)}`;
      return { valid: true, eventId: fallbackId };
    }
    return { valid: false, eventId: webhookId, reason: "Invalid HMAC hex signature." };
  }

  return { valid: false, eventId: "", reason: "Missing webhook signature headers." };
}

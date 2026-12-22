export const MAX_BODY_BYTES = 1_500_000;

export async function readBoundedBody(
  request: Request,
  maxBytes = MAX_BODY_BYTES
): Promise<{ ok: true; text: string } | { ok: false }> {
  const contentLength = Number.parseInt(request.headers.get("content-length") || "0", 10);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    return { ok: false };
  }
  if (!request.body) {
    const text = await request.text();
    return new TextEncoder().encode(text).byteLength > maxBytes ? { ok: false } : { ok: true, text };
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const type = request.headers.get("content-type") || "";
  const legacy = /^\/api\/v1\/(?:extract-statement|reconcile)$/.test(new URL(request.url).pathname) &&
    /^text\/(?:csv|plain|tab-separated-values)\s*;/i.test(type) &&
    /;\s*charset=["']?(?:windows-1252|cp1252)["']?(?:;|$)/i.test(type);
  return { ok: true, text: new TextDecoder(legacy ? "windows-1252" : "utf-8").decode(merged) };
}

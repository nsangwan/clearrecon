import { readBoundedBody } from "./requestBody";

const emailPattern = /^[a-z0-9!#$%&'*+/=?^_`{|}~.-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i;

function suggestedPrice(note: string): string {
  const amount = /(?:[$€£₹]|\b(?:USD|EUR|GBP|INR))\s*\d{1,7}(?:\.\d{1,2})?\b/i;
  const suffix = /\b\d{1,7}(?:\.\d{1,2})?\s*(?:USD|EUR|GBP|INR|dollars?|\/mo(?:nth)?)\b/i;
  const plain = /(?:^|\bpay\s+)(\d{1,7}(?:\.\d{1,2})?)(?:$|\s+(?:per |a )?month\b)/i;
  return note.match(amount)?.[0] ?? note.match(suffix)?.[0] ?? note.match(plain)?.[1] ?? "";
}

export async function priceFeedback(request: Request): Promise<Response> {
  const fail = (status: number, error: string) => Response.json({ ok: false, error }, { status });
  const origin = request.headers.get("Origin");
  if (origin && origin !== new URL(request.url).origin) return fail(403, "Use the pricing page to submit feedback.");
  if (request.method !== "POST") return fail(405, "Use POST.");
  if (!/^application\/json(?:;|$)/i.test(request.headers.get("Content-Type") ?? "")) {
    return fail(415, "Send JSON.");
  }
  let data;
  try {
    const body = await readBoundedBody(request, 8192);
    if (!body.ok) return fail(413, "Feedback is too long.");
    data = JSON.parse(body.text);
  } catch {
    return fail(400, "Invalid JSON.");
  }
  const email = typeof data?.email === "string" ? data.email.trim() : "";
  if (email.length > 254 || !emailPattern.test(email) || /^\.|\.\.|\.@/.test(email)
      || /(?:^|\.)-|-(?:\.|$)/.test(email.split("@")[1])) {
    return fail(400, "Enter a valid email address.");
  }
  const note = data.note ?? "";
  if (typeof note !== "string" || note.length > 1000) return fail(400, "Use up to 1,000 characters.");
  const plan = data?.plan === "pack19" ? "pack19" : "pro";
  const targetPrice = suggestedPrice(note.trim());
  try {
    const response = await fetch("https://ops.pistacks.com/v1/evals/price-feedback", {
      method: "POST", redirect: "manual", signal: AbortSignal.timeout(5000),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        app: "clearrecon", plan, email, targetPrice, note: note.trim(), timestamp: new Date().toISOString(),
      }),
    });
    if (response.ok) return Response.json({ ok: true });
    if (response.status === 429) return fail(429, "Please wait a little before trying again.");
  } catch {
    // Keep timeouts and upstream details out of the public response.
  }
  return fail(502, "We couldn’t send your feedback. Please try again.");
}

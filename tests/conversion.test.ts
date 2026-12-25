import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { resetFallbackRateLimitsForTests } from "../src/conversion";
import { BILLING_CURRENCIES, validatePolarCheckoutUrl } from "../src/pro";
import { OPS_INGEST_URL } from "../src/opsTelemetry";

function createConversionEnv(overrides?: Partial<Record<string, unknown>>) {
  const waitUntilPromises: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(p: Promise<unknown>) {
      waitUntilPromises.push(p);
    },
    passThroughOnException() {},
  } as unknown as ExecutionContext;

  const env = {
    APP_NAME: "ClearRecon",
    PUBLIC_BASE_URL: "https://clearrecon.pistacks.com",
    PRO_PRICE_MONTHLY_USD: "49",
    DEFAULT_MONTHLY_AI_TOKEN_CAP: "75000",
    POLAR_CHECKOUT_URL: "https://buy.polar.sh/polar_cl_0eh5MwZZx9fTGsSoGMgkKQVzDTNADz4HV7czv0lcTgz",
    AI: { async run() { return { response: "", usage: { total_tokens: 0 } }; } },
    RECON_WORKSPACE: {
      getByName() {
        throw new Error("DO should not be called in conversion endpoint tests");
      },
    },
    ...(overrides ?? {}),
  } as unknown as Env;

  return {
    env,
    ctx,
    async flush() {
      await Promise.allSettled(waitUntilPromises);
    },
  };
}

function captureOpsFetch() {
  const opsEvents: Array<Record<string, unknown>> = [];
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === OPS_INGEST_URL && typeof init?.body === "string") {
      opsEvents.push(JSON.parse(init.body));
    }
    return new Response("ok", { status: 200 });
  });
  return { opsEvents, spy };
}

describe("ClearRecon conversion endpoints (/api/v1/config, /api/v1/intent, /api/v1/lead)", () => {
  beforeEach(() => {
    resetFallbackRateLimitsForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("GET /api/v1/config", () => {
    it("returns tracked checkout URL and supported billing currencies", async () => {
      const { env, ctx } = createConversionEnv();
      const res = await worker.fetch(
        new Request("https://clearrecon.pistacks.com/api/v1/config"),
        env,
        ctx
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      const data = await res.json<{
        ok: boolean;
        checkout: { pack19: string | null; pro: string | null };
        currencies: string[];
        billing: { pack19Usd: number; monthlyUsd: number; currencies: string[]; wiseInvoiceAvailable: boolean };
      }>();
      expect(data).toEqual({
        ok: true,
        checkout: {
          default: "https://clearrecon.pistacks.com/checkout/pack19",
          pack19: "https://clearrecon.pistacks.com/checkout/pack19",
          pro: "https://clearrecon.pistacks.com/checkout/pro",
        },
        currencies: [...BILLING_CURRENCIES],
        billing: {
          pack19Usd: 19,
          monthlyUsd: 49,
          currencies: [...BILLING_CURRENCIES],
          wiseInvoiceAvailable: true,
        },
      });
    });

    it.each([
      "http://buy.polar.sh/polar_cl_insecure",
      "https://evil.example.com/polar_cl_phish",
      "https://polar.sh/not-buy-host",
      "https://buy.polar.sh/",
      "https://user:pass@buy.polar.sh/polar_cl_creds",
      "https://buy.polar.sh:8443/polar_cl_port",
      "not-a-url",
      "",
    ])("rejects invalid POLAR_CHECKOUT_URL %j and serves the Wise fallback", async (badUrl) => {
      expect(validatePolarCheckoutUrl(badUrl)).toBeNull();
      const { env, ctx } = createConversionEnv({ POLAR_CHECKOUT_URL: badUrl });
      const res = await worker.fetch(
        new Request("https://clearrecon.pistacks.com/api/v1/config"),
        env,
        ctx
      );
      expect(res.status).toBe(200);
      const data = await res.json<{ checkout: { pro: string | null } }>();
      expect(data.checkout.pro).toBe("https://clearrecon.pistacks.com/checkout/pro");
      const html = await worker.fetch(new Request(data.checkout.pro!), env, ctx);
      expect(html.status).toBe(200);
      expect(await html.text()).toContain("Request a Wise B2B invoice");
      const json = await worker.fetch(new Request(data.checkout.pro!, { headers: { Accept: "application/json" } }), env, ctx);
      expect(json.status).toBe(503);
      expect(await json.json()).toMatchObject({ upgrade: { wiseB2bInvoiceUrl: expect.stringContaining("/pricing#upgrade-pro") } });
    });

    it("rejects non-GET methods with 405", async () => {
      const { env, ctx } = createConversionEnv();
      const res = await worker.fetch(
        new Request("https://clearrecon.pistacks.com/api/v1/config", { method: "POST" }),
        env,
        ctx
      );
      expect(res.status).toBe(405);
    });
  });

  describe("POST /api/v1/intent", () => {
    it("accepts legacy intent without duplicating checkout telemetry", async () => {
      const { opsEvents } = captureOpsFetch();
      const { env, ctx, flush } = createConversionEnv();
      const res = await worker.fetch(
        new Request("https://clearrecon.pistacks.com/api/v1/intent", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "CF-Connecting-IP": "198.51.100.10",
            "x-ops-telemetry-test": "1",
          },
          body: JSON.stringify({
            action: "upgrade_click",
            tier: "pro",
            source: "post-recon-result",
            currency: "EUR",
          }),
        }),
        env,
        ctx
      );
      await flush();

      expect(res.status).toBe(200);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(await res.json()).toEqual({
        ok: true,
        action: "upgrade_click",
        recorded: false,
      });
      expect(opsEvents).toHaveLength(0);
    });

    it("validates payload fields and rejects unsupported action, currency, or extra keys", async () => {
      const { env, ctx } = createConversionEnv();
      for (const badBody of [
        { action: "other_event" },
        { action: "upgrade_click", currency: "JPY" },
        { action: "upgrade_click", tier: "pro", extra: "nope" },
        { action: "upgrade_click", tier: "bad tier!" },
      ]) {
        const res = await worker.fetch(
          new Request("https://clearrecon.pistacks.com/api/v1/intent", {
            method: "POST",
            headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.11" },
            body: JSON.stringify(badBody),
          }),
          env,
          ctx
        );
        expect(res.status).toBe(422);
      }
    });

    it("enforces per-IP rate limiting via INTENT_LIMIT binding", async () => {
      const limit = vi.fn().mockResolvedValueOnce({ success: true }).mockResolvedValueOnce({ success: false });
      const { env, ctx } = createConversionEnv({ INTENT_LIMIT: { limit } });
      const req = () =>
        new Request("https://clearrecon.pistacks.com/api/v1/intent", {
          method: "POST",
          headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.12" },
          body: JSON.stringify({ action: "upgrade_click", tier: "pro" }),
        });

      expect((await worker.fetch(req(), env, ctx)).status).toBe(200);
      expect((await worker.fetch(req(), env, ctx)).status).toBe(429);
      expect(limit).toHaveBeenCalledWith({ key: "198.51.100.12" });
    });
  });

  describe("POST /api/v1/lead", () => {
    it("sends Wise B2B invoice email and emits lead_intent ONLY after confirmed delivery", async () => {
      const { opsEvents } = captureOpsFetch();
      const send = vi.fn().mockResolvedValue(undefined);
      const { env, ctx, flush } = createConversionEnv({
        INTAKE_EMAIL: { send },
      });

      const res = await worker.fetch(
        new Request("https://clearrecon.pistacks.com/api/v1/lead", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "CF-Connecting-IP": "203.0.113.10",
            "x-ops-telemetry-test": "1",
          },
          body: JSON.stringify({
            email: "controller@acme-ap.example",
            company: "Acme Distribution Ltd",
            plan: "team",
            currency: "GBP",
            notes: "85 supplier statements per month on Xero",
            website: "",
          }),
        }),
        env,
        ctx
      );
      await flush();

      expect(res.status).toBe(200);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      const data = await res.json<{
        ok: boolean;
        referenceId: string;
        plan: string;
        currency: string;
        delivered: boolean;
        mailtoHref: string;
        nextSteps: string;
      }>();
      expect(data.ok).toBe(true);
      expect(data.delivered).toBe(true);
      expect(data.plan).toBe("team");
      expect(data.currency).toBe("GBP");
      expect(data.referenceId).toMatch(/^ref_[a-f0-9]{24}$/);
      expect(data.mailtoHref).toContain("mailto:nitin@pistacks.com?");

      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0][0]).toMatchObject({
        from: "intake@pistacks.com",
        to: "nitin.sngwn@gmail.com",
        replyTo: "controller@acme-ap.example",
      });
      expect(send.mock.calls[0][0].subject).toContain("GBP");
      expect(send.mock.calls[0][0].text).toContain("Acme Distribution Ltd");

      expect(opsEvents).toHaveLength(1);
      expect(opsEvents[0]).toMatchObject({
        app: "clearrecon",
        kind: "funnel",
        stage: "lead_intent",
        route: "/api/v1/lead",
      });
    });

    it("does NOT emit lead_intent and alerts ops when email delivery fails", async () => {
      const { opsEvents } = captureOpsFetch();
      const send = vi.fn().mockRejectedValue(new Error("SMTP quota exceeded"));
      const { env, ctx, flush } = createConversionEnv({
        INTAKE_EMAIL: { send },
      });

      const res = await worker.fetch(
        new Request("https://clearrecon.pistacks.com/api/v1/lead", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "CF-Connecting-IP": "203.0.113.11",
            "x-ops-telemetry-test": "1",
          },
          body: JSON.stringify({
            email: "finance@nordic.example",
            company: "Nordic Freight AB",
            tier: "pro",
            currency: "EUR",
          }),
        }),
        env,
        ctx
      );
      await flush();

      expect(res.status).toBe(200);
      const data = await res.json<{ ok: boolean; delivered: boolean; mailtoHref: string }>();
      expect(data.ok).toBe(true);
      expect(data.delivered).toBe(false);
      expect(data.mailtoHref).toContain("mailto:nitin@pistacks.com?");

      expect(opsEvents.some((e) => e.stage === "lead_intent")).toBe(false);
      expect(opsEvents).toHaveLength(1);
      expect(opsEvents[0]).toMatchObject({
        app: "clearrecon",
        kind: "error",
        route: "/api/v1/lead",
        errorName: "LeadEmailDeliveryError",
      });
    });

    it("silently returns 200 without sending email or emitting telemetry when honeypot is filled", async () => {
      const { opsEvents } = captureOpsFetch();
      const send = vi.fn().mockResolvedValue(undefined);
      const { env, ctx, flush } = createConversionEnv({
        INTAKE_EMAIL: { send },
      });

      const res = await worker.fetch(
        new Request("https://clearrecon.pistacks.com/api/v1/lead", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "CF-Connecting-IP": "203.0.113.12",
            "x-ops-telemetry-test": "1",
          },
          body: JSON.stringify({
            email: "bot@spam.example",
            company: "Spam LLC",
            currency: "USD",
            website: "https://spam.example",
          }),
        }),
        env,
        ctx
      );
      await flush();

      expect(res.status).toBe(200);
      const data = await res.json<{ ok: boolean; delivered: boolean }>();
      expect(data.ok).toBe(true);
      expect(data.delivered).toBe(false);
      expect(send).not.toHaveBeenCalled();
      expect(opsEvents).toHaveLength(0);
    });

    it("enforces per-IP rate limiting (fallback 5/min and INTAKE_LIMIT binding)", async () => {
      const send = vi.fn().mockResolvedValue(undefined);
      const { env, ctx } = createConversionEnv({ INTAKE_EMAIL: { send } });

      const makeReq = (ip: string) =>
        new Request("https://clearrecon.pistacks.com/api/v1/lead", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "CF-Connecting-IP": ip,
          },
          body: JSON.stringify({
            email: "ap@company.example",
            company: "Company Inc",
            currency: "CAD",
          }),
        });

      for (let i = 0; i < 5; i++) {
        const res = await worker.fetch(makeReq("203.0.113.20"), env, ctx);
        expect(res.status).toBe(200);
      }
      const blocked = await worker.fetch(makeReq("203.0.113.20"), env, ctx);
      expect(blocked.status).toBe(429);
      expect((await blocked.json<{ error: string }>()).error).toContain("nitin@pistacks.com");

      // Separate IP is not blocked.
      const otherIp = await worker.fetch(makeReq("203.0.113.21"), env, ctx);
      expect(otherIp.status).toBe(200);
    });

    it("rejects non-JSON Content-Type (415) and invalid fields (422)", async () => {
      const { env, ctx } = createConversionEnv();

      const wrongCt = await worker.fetch(
        new Request("https://clearrecon.pistacks.com/api/v1/lead", {
          method: "POST",
          headers: { "Content-Type": "text/plain", "CF-Connecting-IP": "203.0.113.30" },
          body: "hello",
        }),
        env,
        ctx
      );
      expect(wrongCt.status).toBe(415);

      const badCurrency = await worker.fetch(
        new Request("https://clearrecon.pistacks.com/api/v1/lead", {
          method: "POST",
          headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.31" },
          body: JSON.stringify({
            email: "ap@company.example",
            company: "Company Inc",
            currency: "INR",
          }),
        }),
        env,
        ctx
      );
      expect(badCurrency.status).toBe(422);
    });
  });

  describe("Conversion UI markup", () => {
    it("renders checkout=success banner, post-reconcile/post-export CTA, and Wise multi-currency form on /", async () => {
      const { env, ctx } = createConversionEnv();
      const res = await worker.fetch(new Request("https://clearrecon.pistacks.com/"), env, ctx);
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain('id="checkout-success-banner"');
      expect(html).toContain("Verify your ClearRecon purchase");
      expect(html).toContain('id="wise-invoice-form"');
      expect(html).toContain('name="website"');
      expect(html).toContain('value="USD"');
      expect(html).toContain('value="EUR"');
      expect(html).toContain('value="GBP"');
      expect(html).toContain('value="CAD"');
      expect(html).toContain("showExportUpgrade(");
      expect(html).not.toContain("/api/v1/intent");
      expect(html).toContain("/api/v1/lead");
      expect(html).toContain("/api/v1/config");
    });

    it("uses tracked pricing links without a second intent", async () => {
      const { env, ctx } = createConversionEnv();
      const res = await worker.fetch(new Request("https://clearrecon.pistacks.com/pricing"), env, ctx);
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).not.toContain("/api/v1/intent");
      expect(html).toContain('data-upgrade-cta="pricing-pro"');
      expect(html).not.toContain('data-upgrade-cta="seo-pro-banner"');
    });
  });
});

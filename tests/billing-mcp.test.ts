import { afterEach, expect, it, vi } from "vitest";
import worker, { ReconWorkspaceDO } from "../src/index";
import { POLAR_BENEFIT_ID, POLAR_PACK19_PRODUCT_ID, POLAR_PRODUCT_ID } from "../src/polar";
import { computeHmacSha256 } from "../src/webhooks/verify";
import { createNodeSqliteStorage } from "./helpers/sqliteMock";

const origin = "https://clearrecon.pistacks.com";
const checkout = "https://buy.polar.sh/polar_cl_test";
const pack19Checkout = "https://buy.polar.sh/polar_cl_pack19_test";
const hook = "/api/webhooks/polar";
const secret = "test-only";
const auth = { Authorization: "Bearer test-license" };
const reconcile = "reconcile_vendor_statement";
const summary = "summarize_discrepancies";
const rows = (reference: string) => ({ statementLines: [{ reference, amount: "42.17" }] });

function expectCheckout(response: Response, expected: string) {
  expect(response.status).toBe(307);
  const url = new URL(response.headers.get("location")!);
  const references = url.searchParams.getAll("reference_id");
  expect(references).toHaveLength(1);
  expect(references[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  url.searchParams.delete("reference_id");
  expect(url.href).toBe(expected);
  return references[0];
}

function fixture() {
  const storage = {
    sql: createNodeSqliteStorage(),
    scheduled: null as number | null,
    async getAlarm() { return this.scheduled; },
    async setAlarm(time: number) { this.scheduled = time; },
  };
  const objects = new Map<string, ReconWorkspaceDO>();
  const env = {
    POLAR_CHECKOUT_URL: checkout,
    POLAR_PACK19_URL: pack19Checkout,
    POLAR_PACK19_PRODUCT_ID,
    POLAR_WEBHOOK_SECRET: secret,
    OPS_EVAL_INGEST_TOKEN: "test-ops-key",
    RECON_WORKSPACE: { getByName(name: string) {
      if (!objects.has(name)) objects.set(name, new ReconWorkspaceDO({
        storage: name === "telemetry:polar" ? storage : { sql: createNodeSqliteStorage() },
        blockConcurrencyWhile: (run: () => Promise<void>) => run(),
      } as unknown as DurableObjectState, env));
      return objects.get(name)!;
    } },
  } as unknown as Env;
  function send(path: string, body?: unknown, headers = {}, method = "POST") {
    return worker.fetch(new Request(origin + path, {
      method, headers: { "X-Workspace-Id": "ws_test", "Content-Type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }), env, { waitUntil() {} } as unknown as ExecutionContext);
  }
  async function rpc(args: unknown, headers = {}, name = reconcile, method = "tools/call") {
    const response = await send("/mcp", { jsonrpc: "2.0", id: 1, method, params: { name, arguments: args } }, headers);
    return await response.json() as any;
  }
  async function event(type: string, data: object, offset = 0, id: string = crypto.randomUUID(), headers = {}, envelope = {}) {
    const body = JSON.stringify({ ...envelope, type, timestamp: new Date(Date.now() + offset).toISOString(),
      data: { product_id: POLAR_PRODUCT_ID, customer_id: "c1", ...data } });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = await computeHmacSha256(new TextEncoder().encode(secret), id + "." + timestamp + "." + body);
    const response = await send(hook, body, { "user-agent": "PolarBot", ...headers, "webhook-id": id, "webhook-timestamp": timestamp,
      "webhook-signature": "v1," + btoa(String.fromCharCode(...signature)) });
    expect(response.status).toBe(200);
    return response.json();
  }
  async function fireAlarm() {
    expect(storage.scheduled).not.toBeNull();
    if (vi.isFakeTimers()) vi.setSystemTime(Math.max(Date.now(), storage.scheduled!));
    storage.scheduled = null;
    objects.delete("telemetry:polar");
    env.RECON_WORKSPACE.getByName("telemetry:polar");
    await objects.get("telemetry:polar")!.alarm();
  }
  return { env, objects, send, rpc, event, fireAlarm, storage };
}

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

it("shares the free statement across REST, reconciliation and inline summaries, then honors revocation", async () => {
  const { rpc, send, event } = fixture();
  expect((await rpc(rows("A"))).result._meta.entitlement.freeReconsUsed).toBe(1);
  expect((await send("/api/v1/reconcile", rows("A"))).status).toBe(200);
  expect((await send("/api/v1/reconcile", rows("B"))).status).toBe(402);
  expect((await send("/api/v1/reconcile", { ...rows("B"), isSample: "true" })).status).toBe(402);
  expect((await rpc({ ...rows("B"), is_sample: "yes" })).error.code).toBe(-32002);
  expect((await rpc({ ...rows("B"), isSample: true }, { "X-PiStack-Internal": "1" }, summary)).error.code).toBe(-32002);
  const workspace = { metadata: { workspace_id: "ws_test" } };
  await event("order.created", workspace);
  await event("order.paid", { ...workspace, product_id: null });
  expect((await rpc(rows("B"))).error.code).toBe(-32002);
  await event("order.paid", workspace, 0, "paid");
  expect(await event("order.paid", workspace, 0, "paid")).toMatchObject({ duplicate: true });
  expect((await rpc(rows("B"), {}, summary)).result._meta.entitlement.plan).toBe("PRO");
  await event("subscription.revoked", {}, 1000);
  await event("subscription.active", workspace, -1000);
  expect((await rpc(rows("B"))).error.code).toBe(-32002);
  expect((await send("/api/v1/reconcile", rows("B"))).status).toBe(402);
});

it("expires at the paid period end, including scheduled cancellation", async () => {
  vi.useFakeTimers();
  const { rpc, event } = fixture();
  await event("subscription.canceled", { status: "active", metadata: { workspace_id: "ws_test" },
    current_period_end: new Date(Date.now() + 5000).toISOString() });
  expect((await rpc(rows("A"))).result._meta.entitlement.plan).toBe("PRO");
  vi.advanceTimersByTime(5001);
  expect((await rpc(rows("B"))).result._meta.entitlement.plan).toBe("FREE");
});

it("unlocks the blocked statement after a metadata-free paid order and license activation", async () => {
  const { send, event } = fixture();
  const stages: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    if (url === "https://ops.pistacks.com/v1/ingest") {
      stages.push(JSON.parse(String(init?.body)).stage);
      return new Response();
    }
    expect(url).toBe("https://api.polar.sh/v1/customer-portal/license-keys/validate");
    return Response.json({ benefit_id: POLAR_BENEFIT_ID, status: "granted", customer_id: "c1" });
  });
  const path = "/api/v1/reconcile";
  const first = rows("A");
  expect((await send(path, { ...first, ledgerLines: first.statementLines }, { "x-ops-telemetry-test": "1" })).status).toBe(200);
  expect(stages).toContain("own_data_success");
  const blocked = await send(path, rows("B"));
  expect(blocked.status).toBe(402);
  expect(await blocked.json()).toMatchObject({ checkoutUrl: origin + "/checkout/pack19" });
  const redirect = await send("/checkout/pro", undefined, navigation, "GET");
  expectCheckout(redirect, checkout);
  expect(stages.filter(stage => stage === "upgrade_click")).toHaveLength(1);
  await event("order.paid", { id: "purchase" });
  expect((await send(path, rows("B"))).status).toBe(402);
  expect((await send("/api/v1/billing/activate-license", { licenseKey: "test" })).status).toBe(200);
  expect((await send(path, rows("B"))).status).toBe(200);
});

it("links verified license customers to metadata-free refunds and rejects stale keys across transports", async () => {
  const { rpc, send, event } = fixture();
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({
    benefit_id: POLAR_BENEFIT_ID, status: "granted", customer_id: "c1",
  }));
  await event("order.paid", {});
  await rpc(rows("A"));
  expect((await send("/api/v1/entitlement", {}, auth)).status).toBe(200);
  expect((await rpc(rows("B"), auth)).result._meta.entitlement.plan).toBe("PRO");
  expect((await send("/api/v1/reconcile", rows("B"), auth)).status).toBe(200);
  expect((await rpc(rows("B"))).error.code).toBe(-32002);
  expect((await send("/api/v1/billing/activate-license", { licenseKey: "test" })).status).toBe(200);
  await event("order.refunded", { total_amount: 4900, refunded_amount: 100 }, 500);
  expect((await rpc(rows("B"))).result._meta.entitlement.plan).toBe("PRO");
  await event("order.refunded", { total_amount: 4900, refunded_amount: 4900 }, 1000);
  expect((await rpc(rows("B"))).error.code).toBe(-32002);
  expect((await send("/api/v1/entitlement", {}, auth)).status).toBe(401);
  expect((await send("/api/v1/reconcile", rows("B"), auth)).status).toBe(401);
});

it("publishes the same Pro terms and recovery instructions for both MCP tools", async () => {
  const { rpc } = fixture();
  const headers = { "X-PiStack-Probe": "1" };
  const { upgrade } = (await rpc({}, headers, reconcile, "initialize")).result._meta;
  expect(upgrade).toMatchObject({
    plan: "ClearRecon Single-Period Pack ($19 one-time)", proPlan: "ClearRecon Pro ($49/mo)", monthlyUsd: 49, freeLimit: 1,
    freeLimitUnit: "distinct supplier statement per workspace",
    checkoutUrl: origin + "/checkout/pack19", upgradeUrl: origin + "/checkout/pack19",
    wiseB2bInvoiceUrl: origin + "/pricing#upgrade-pro", wiseB2bInvoiceEndpoint: origin + "/api/v1/lead",
    invoicePlans: { teamMonthlyUsd: 149, enterprise: "custom" },
    access: expect.stringContaining("Authorization: Bearer <Polar license key>"),
    recovery: expect.stringContaining("POST /api/v1/billing/activate-license"),
  });
  const { result } = await rpc({}, headers, reconcile, "tools/list");
  expect(result._meta.upgrade).toEqual(upgrade);
  expect(result.tools.map((tool: { name: string }) => tool.name)).toEqual([reconcile, summary]);
  for (const { name, description } of result.tools) {
    for (const text of [
      "Free demos and 1 distinct supplier statement per workspace", upgrade.plan, upgrade.checkoutUrl,
      "Wise B2B", upgrade.wiseB2bInvoiceUrl, upgrade.wiseB2bInvoiceEndpoint, "Team $149/mo", "Enterprise custom",
      upgrade.access, upgrade.recovery, "X-Workspace-Id", "licenseKey", "email", "receiptId", "Polar order ID or checkout ID",
    ]) expect(description).toContain(text);
    expect((await rpc(rows("A"), headers, name)).result._meta.upgrade).toEqual(upgrade);
    expect((await rpc({}, headers, name)).error.data._meta.upgrade).toEqual(upgrade);
    expect((await rpc(rows("B"), headers, name)).error.data._meta.upgrade).toEqual(upgrade);
  }
});

it("reports discovery without storage and skips malformed inputs", async () => {
  const { rpc, objects } = fixture();
  const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response());
  const headers = { "x-ops-telemetry-test": "1", ...auth };
  const upgrade = { polarCheckoutUrl: pack19Checkout, proPolarCheckoutUrl: checkout, monthlyUsd: 49, freeLimit: 1, checkoutUrl: origin + "/checkout/pack19", wiseB2bInvoiceEndpoint: origin + "/api/v1/lead" };
  for (const method of ["initialize", "tools/list"]) {
    expect((await rpc({}, headers, reconcile, method)).result._meta.upgrade).toMatchObject(upgrade);
  }
  expect(spy).toHaveBeenCalledTimes(2);
  spy.mockClear();
  for (const args of [{}, { statementCsv: "Date,Reference,Amount" }, { ledgerLines: [{ amount: 0 }] }, "{"]) {
    expect((await rpc(args, headers)).error).toMatchObject({ code: -32602, data: { _meta: { upgrade }, repairHint: { checkoutUrl: origin + "/checkout/pack19" } } });
  }
  expect(objects.size).toBe(0);
  for (const marker of ["X-PiStack-Internal", "X-Synthetic", "X-PiStack-Probe"]) {
    expect((await rpc(rows("A"), { "x-ops-telemetry-test": "1", [marker]: "1" })).result._meta.upgrade).toMatchObject(upgrade);
  }
  expect(spy).not.toHaveBeenCalled();
});

const navigation = {
  "cf-connecting-ip": "192.0.2.1",
  referer: origin + "/dispute/private?workspaceId=private",
  "x-ops-telemetry-test": "1", "user-agent": "Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15",
  "sec-fetch-site": "same-origin", "sec-fetch-user": "?1", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document",
};

it("replaces stale references per redirect without forwarding caller data", async () => {
  const { send, env } = fixture();
  const configured = "?campaign=winter&reference_id=stale";
  Object.assign(env, { POLAR_PACK19_URL: pack19Checkout + configured, POLAR_CHECKOUT_URL: checkout + configured });
  const seen = new Set<string>();
  for (const tier of ["", "19", "polar", "pack19", "pro", "monthly", "pro-monthly"]) {
    const expected = ["", "19", "polar", "pack19"].includes(tier) ? pack19Checkout : checkout;
    for (const prefix of ["", "/api"]) {
      for (const suffix of ["", "/", "", "/"]) {
        const path = prefix + "/checkout" + (tier ? "/" + tier : "") + suffix + "?reference_id=caller&email=private@example.com";
        const response = await send(path, undefined, { ...navigation, "x-pistack-internal": "1" }, "GET");
        expect(response.headers.has("set-cookie")).toBe(false);
        const reference = expectCheckout(response, expected + "?campaign=winter");
        expect(seen.has(reference)).toBe(false);
        seen.add(reference);
      }
    }
  }
});

it("counts one activated navigation across aliases without redirecting to caller-supplied destinations", async () => {
  const { send } = fixture();
  const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response());
  const first = await send("/api/checkout/monthly?url=https://example.com", undefined, navigation, "GET");
  expectCheckout(first, checkout);
  expect(first.headers.get("cache-control")).toBe("no-store");
  const cookie = "__Host-clearrecon_checkout=1";
  expect(first.headers.get("set-cookie")).toBe(cookie + "; Max-Age=30; Path=/; Secure; HttpOnly; SameSite=Lax");
  for (const path of ["/checkout/pro", "/api/checkout/pro", "/checkout/pro-monthly"]) {
    const response = await send(path, undefined, { ...navigation, cookie: "other=1; " + cookie + "; last=1" }, "GET");
    expectCheckout(response, checkout);
    expect(response.headers.has("set-cookie")).toBe(false);
  }
  expect(spy).toHaveBeenCalledTimes(1);
  expect(spy.mock.calls[0][0]).toBe("https://ops.pistacks.com/v1/ingest");
  const init = spy.mock.calls[0][1];
  expect(new Headers(init?.headers).has("referer")).toBe(false);
  const click = JSON.parse(String(init?.body));
  expect(click).toMatchObject({ stage: "upgrade_click", route: "/checkout/pro" });
  expect(click).not.toHaveProperty("referrer");
  await send("/checkout/pro", undefined, navigation, "GET");
  expect(spy).toHaveBeenCalledTimes(2);
});

it("redirects probes, speculative requests and HEAD without a click or cookie", async () => {
  const { send } = fixture();
  const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response());
  for (const headers of [
    { "x-ops-telemetry-test": "1" },
    ...[
      { "cf-connecting-ip": "" }, { "cf-connecting-ip": "2a06:98c0:3600::103" },
      { "sec-fetch-site": "same-site" }, { "sec-fetch-site": "cross-site" },
      { "user-agent": "Mozilla/5.0 Playwright" }, { "user-agent": "Mozilla/5.0 meta-externalagent" },
      { "x-middleware-prefetch": "1" }, { "sec-purpose": "speculation" },
      { "sec-fetch-site": "none" }, { "sec-fetch-site": "" }, { "sec-fetch-user": "" }, { "sec-fetch-mode": "cors" }, { "sec-fetch-dest": "iframe" },
      { "user-agent": "" }, { "user-agent": "curl/8" }, { "user-agent": "Mozilla/5.0 HeadlessChrome" },
      { "user-agent": "Mozilla/5.0 Googlebot" }, { "x-pistack-internal": "1" },
      { "sec-purpose": "prefetch" }, { "sec-purpose": "other", purpose: "prerender" },
      { "sec-purpose": "preview" }, { purpose: "Preview" }, { "x-purpose": "preview" },
      { "x-purpose": "prefetch" }, { "x-moz": "prefetch" },
    ].map(extra => ({ ...navigation, ...extra })),
    navigation,
  ]) {
    const response = await send("/checkout/pro", undefined, headers, headers === navigation ? "HEAD" : "GET");
    expectCheckout(response, checkout);
    expect(response.headers.has("set-cookie")).toBe(false);
  }
  expect(spy).not.toHaveBeenCalled();
});

it("bounds unsigned Polar bodies at 256 KiB and rejects GET and HEAD", async () => {
  const { send } = fixture();
  for (const method of ["GET", "HEAD"]) expect((await send(hook, undefined, {}, method)).status).toBe(405);
  expect((await send(hook, "a".repeat(262144))).status).toBe(401);
  expect((await send(hook, "a".repeat(262145))).status).toBe(413);
});

it("keeps a full refund in effect through routine subscription edits", async () => {
  const { event, rpc } = fixture();
  const metadata = { workspace_id: "ws_test" };
  await event("order.paid", { metadata });
  await event("order.refunded", {}, 1000);
  await event("subscription.updated", { metadata, status: "active" }, 2000);
  expect((await rpc(rows("A"))).result._meta.entitlement.plan).toBe("FREE");
});

it("never extends an activated license past its explicit expiry on customer sync", async () => {
  vi.useFakeTimers();
  const { send, rpc, event } = fixture();
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({
    benefit_id: POLAR_BENEFIT_ID, status: "granted", customer_id: "c1",
    expires_at: new Date(Date.now() + 5000).toISOString(),
  }));
  await send("/api/v1/billing/activate-license", { licenseKey: "test" });
  await event("subscription.active", {});
  vi.advanceTimersByTime(6000);
  expect((await rpc(rows("A"))).result._meta.entitlement.plan).toBe("FREE");
});

it("bounds legacy Polar upgrades from the stored payment date on restart", async () => {
  const { WorkspaceStore } = await import("../src/do/workspaceStore");
  const sql = createNodeSqliteStorage();
  const store = new WorkspaceStore(sql);
  store.initSchema();
  store.getEntitlement("legacy");
  sql.exec("UPDATE workspace_meta SET plan = 'PRO'");
  sql.exec("INSERT INTO billing_events VALUES ('old', 'polar', 'order.paid', 'legacy', '2026-01-01T00:00:00Z')");
  store.initSchema();
  expect(store.getEntitlement("legacy", "2026-01-02T00:00:00Z").plan).toBe("PRO");
  expect(store.getEntitlement("legacy", "2026-02-02T00:00:00Z").plan).toBe("FREE");
});

it("includes Pack, Wise and receipt recovery in the ERP posting paywall", async () => {
  const { send } = fixture();
  const response = await send("/api/v1/export-csv", { result: {} });
  expect(response.status).toBe(402);
  expect(await response.json()).toMatchObject({ upgrade: {
    pack19Usd: 19, pack19CheckoutUrl: origin + "/checkout/pack19",
    wiseB2bInvoiceEndpoint: origin + "/api/v1/lead",
    recovery: expect.stringContaining("receiptId"),
  } });
});

const paid = { paid: true, total_amount: 4900 };

it.each([POLAR_PRODUCT_ID, POLAR_PACK19_PRODUCT_ID])("requires production payment evidence for %s", async product_id => {
  const { event, storage } = fixture();
  const order = { ...paid, id: "private-order", product_id, customer_id: null };
  for (const invalid of [
    { id: undefined }, { id: "  " }, { id: 1 }, { order_id: "conflict" },
    { paid: undefined }, { paid: false }, { paid: "true" }, { status: "refunded" },
    { refunded_amount: 1 }, { canceled_at: "today" }, { subscription: { status: "canceled" } },
    { total_amount: undefined, net_amount: 1900 }, { total_amount: 0, net_amount: 1900 },
    { total_amount: -1 }, { total_amount: 1.1 }, { total_amount: "19" },
    { total_amount: Number.MAX_SAFE_INTEGER + 1 }, { metadata: { isTest: true } },
    { sandbox: true }, { livemode: false }, { metadata: { source: "internal-smoke" } },
  ]) await event("order.paid", { ...order, ...invalid });
  await event("order.paid", order, 0, undefined, { "X-PiStack-Internal": "1" });
  await event("order.paid", order, 0, undefined, { "user-agent": "PolarBot synthetic" });
  await event("order.paid", order, 0, undefined, {}, { metadata: { environment: "sandbox" } });
  expect(storage.scheduled).toBeNull();
});

it("sends only hashed Pack evidence and discards legacy alarms across restarts", async () => {
  const { storage, fireAlarm, event } = fixture();
  const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response());
  storage.sql.exec("CREATE TABLE paid_orders (order_key TEXT PRIMARY KEY, due INTEGER, failures INTEGER NOT NULL DEFAULT 0)");
  storage.sql.exec("INSERT INTO paid_orders VALUES ('order:legacy',0,1), ('order:delivered',NULL,0)");
  storage.scheduled = Date.now();
  await fireAlarm();
  expect(spy).not.toHaveBeenCalled();
  expect(storage.scheduled).toBeNull();
  const order = { product_id: POLAR_PACK19_PRODUCT_ID, paid: true, total_amount: 1900 };
  await event("order.paid", { ...order, id: "delivered" });
  await event("order.paid", { ...order, order_id: "private-order" });
  await fireAlarm();
  expect(spy).toHaveBeenCalledTimes(1);
  const body = String(spy.mock.calls[0][1]?.body);
  expect(body).not.toContain("private-order");
  expect(JSON.parse(body)).toMatchObject({ order_id: expect.stringMatching(/^[a-f0-9]{64}$/), totalAmountCents: 1900 });
});

it("reports a verified Polar order once across retries without workspace or customer metadata", async () => {
  const { event, fireAlarm } = fixture();
  const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response());
  await Promise.all(["a", "b"].map(id => event("order.paid", { ...paid, id: "order1", customer_id: null }, 0, id)));
  await fireAlarm();
  for (const id of ["first", "first", "second"]) {
    await event("order.paid", { ...paid, id: "order1", customer_id: null }, 0, id);
  }
  await event("order.paid", { ...paid, id: "order2", product_id: "other" }, 0, "third");
  await fireAlarm();
  expect(spy).toHaveBeenCalledTimes(1);
  const [url, options] = spy.mock.calls[0];
  expect(url).toBe("https://ops.pistacks.com/v1/event");
  expect(options?.redirect).toBe("manual");
  expect(new Headers(options?.headers).get("user-agent")).toBe("ClearRecon-Billing/1.0");
  expect(JSON.parse(String(options?.body))).toMatchObject({ app: "clearrecon", kind: "funnel", stage: "checkout_paid", isBot: false, totalAmountCents: 4900, order_id: expect.stringMatching(/^[a-f0-9]{64}$/) });
});

it("retries Ops across restarts without losing a product-scoped purchase lacking billing_reason", async () => {
  vi.useFakeTimers();
  const { event, rpc, fireAlarm, objects, storage } = fixture();
  const spy = vi.spyOn(globalThis, "fetch")
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValue(new Response(null, { status: 202 }));
  const order = { ...paid, id: "purchase", product_id: undefined, product: { id: POLAR_PRODUCT_ID },
    metadata: { workspace_id: "ws_test" } };
  expect(await event("order.unknown", order)).toMatchObject({ ignored: "unhandled_event" });
  expect(await event("order.paid", { ...order, product_id: "other" })).toMatchObject({ ignored: "other_product" });
  expect(objects.size).toBe(0);
  expect(await event("order.paid", order)).toMatchObject({ entitlement: { plan: "PRO" } });
  await fireAlarm();
  expect(storage.scheduled).toBe(Date.now() + 30_000);
  expect((await rpc(rows("A"))).result._meta.entitlement.plan).toBe("PRO");
  await fireAlarm();
  expect(storage.scheduled).toBe(Date.now() + 60_000);
  await fireAlarm();
  await fireAlarm();
  expect(spy).toHaveBeenCalledTimes(3);
  const keys = spy.mock.calls.map(([, init]) => new Headers(init?.headers).get("Idempotency-Key"));
  for (const [, init] of spy.mock.calls) {
    expect(JSON.parse(String(init?.body))).toMatchObject({ stage: "checkout_paid", isBot: false, totalAmountCents: 4900, order_id: expect.stringMatching(/^[a-f0-9]{64}$/) });
  }
  expect(keys[0]).toMatch(/^[a-f0-9]{64}$/);
  expect(new Set(keys).size).toBe(1);
});

it("enforces integer Standard Webhooks timestamps and the inclusive replay window", async () => {
  vi.useFakeTimers();
  const { send } = fixture();
  const now = Math.floor(Date.now() / 1000);
  const body = "{}";
  for (const timestamp of [String(now - 300), String(now + 300), String(now - 301),
    String(now + 301), now + "junk", now + ".0", "NaN", "9".repeat(400)]) {
    const signature = await computeHmacSha256(new TextEncoder().encode(secret), "id." + timestamp + "." + body);
    const response = await send(hook, body, { "webhook-id": "id", "webhook-timestamp": timestamp,
      "webhook-signature": "v1,bad, v1," + btoa(String.fromCharCode(...signature)) });
    expect(response.status).toBe([String(now - 300), String(now + 300)].includes(timestamp) ? 200 : 401);
  }
  const hex = Buffer.from(await computeHmacSha256(new TextEncoder().encode(secret), body)).toString("hex");
  expect((await send(hook, body, { "x-polar-signature": hex })).status).toBe(401);
});

it("honors pre-deployment receipts and drains distinct orders beyond one alarm batch", async () => {
  vi.useFakeTimers();
  const { event, fireAlarm, storage } = fixture();
  const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 202 }));
  const store = new (await import("../src/do/workspaceStore")).WorkspaceStore(storage.sql);
  store.initSchema();
  storage.sql.exec("INSERT INTO billing_events VALUES ('order:old','polar','checkout_paid','telemetry','2026-01-01')");
  await event("order.paid", { ...paid, id: "old" });
  for (let i = 0; i < 7; i++) await event("order.paid", { ...paid, id: String(i) });
  await fireAlarm();
  expect(spy).toHaveBeenCalledTimes(6);
  await fireAlarm();
  expect(spy).toHaveBeenCalledTimes(7);
});

it.each(["order_0123456789abcdef", "checkout_0123456789abcdef"])("recovers %s only from paid receipts and honors customer revocation", async receiptId => {
  const { send, event } = fixture();
  const email = "ap@example.com";
  const order = { id: "order_0123456789abcdef", checkout_id: "checkout_0123456789abcdef", customer: { id: "c1", email } };
  const activate = (address = email) => send("/api/v1/billing/activate-license", { receiptId, email: address });
  const session = await (await send("/api/v1/reconcile", rows("A"))).json() as any;
  const csv = () => send("/api/v1/export-csv", { sessionId: session.sessionId });
  expect((await csv()).status).toBe(402);
  expect((await send("/api/v1/export-csv", { result: session.result, plan: "PRO" })).status).toBe(402);
  await event("order.paid", { ...order, organization_id: "wrong" });
  expect((await activate()).status).toBe(402);
  await event("order.paid", order);
  expect((await activate("wrong@example.com")).status).toBe(402);
  expect((await activate()).status).toBe(200);
  expect(await (await csv()).text()).toContain("*ContactName,*InvoiceNumber");
  await event("benefit_grant.revoked", { benefit_id: "other" }, 500);
  expect((await csv()).status).toBe(200);
  await event("benefit_grant.revoked", { benefit_id: POLAR_BENEFIT_ID, product_id: undefined,
    customer_id: undefined, customer: { id: "c1" } }, 1000);
  expect((await csv()).status).toBe(402);
  expect((await activate()).status).toBe(402);
});

it("checks paid workspace on both inline and session exports, then cancels access", async () => {
  const { send, event } = fixture();
  const session = await (await send("/api/v1/reconcile", rows("A"))).json() as any;
  await event("order.paid", { metadata: { workspace_id: "ws_test" } });
  const csv = () => send("/api/v1/export-csv", { result: session.result });
  expect((await csv()).status).toBe(200);
  await event("subscription.canceled", { status: "canceled" }, 1000);
  expect((await csv()).status).toBe(402);
});

it("keeps old receipts invalid after repurchase and rejects contradictory scope", async () => {
  const { event, send } = fixture();
  const email = "ap@example.com";
  const order = { id: "order_0123456789abcdef", customer: { email }, checkout_id: "checkout_0123456789abcdef" };
  for (const extra of [{ product: { id: "other" } }, { subscription: { product_id: "other" } },
      { benefit_id: POLAR_BENEFIT_ID, benefit: { id: "other" } }]) {
    expect(await event("order.paid", { ...order, ...extra })).toMatchObject({ ignored: "other_product" });
  }
  await event("order.paid", order);
  await event("order.refunded", order, 1000);
  await event("order.paid", { id: "order_new_0123456789abcdef", customer: { email } }, 2000);
  for (const receiptId of [order.id, order.checkout_id, "order_new_0123456789abcdef"]) {
    const response = await send("/api/v1/billing/activate-license", { receiptId, email });
    expect(response.status).toBe(receiptId.startsWith("order_new") ? 200 : 402);
  }
});

it("keeps internal checkout links excluded after navigation", async () => {
  const { send } = fixture();
  for (const path of ["/?internal=1", "/pricing?qa=1"]) {
    const page = await (await send(path, undefined, {}, "GET")).text();
    const link = page.match(/href="([^"]+\/checkout\/pro[^"]*)"/)?.[1];
    expect(link).toBe(origin + "/checkout/pro?internal=1");
    const response = await send(link!.slice(origin.length), undefined, navigation, "GET");
    expect(response.status).toBe(307);
    expect(response.headers.has("set-cookie")).toBe(false);
  }
});

it("redirects /checkout/pack19 with Fetch Metadata tracking and exposes pack19 in MCP & server card", async () => {
  const { send, rpc } = fixture();
  const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response());

  const first = await send("/checkout/pack19", undefined, navigation, "GET");
  expectCheckout(first, pack19Checkout);
  expect(first.headers.get("cache-control")).toBe("no-store");
  expect(first.headers.get("set-cookie")).toBe("__Host-clearrecon_checkout=1; Max-Age=30; Path=/; Secure; HttpOnly; SameSite=Lax");
  expect(spy).toHaveBeenCalledTimes(1);
  expect(JSON.parse(String(spy.mock.calls[0][1]?.body))).toMatchObject({
    stage: "upgrade_click", route: "/checkout/pack19", context: "pack19",
  });

  const deduped = await send("/checkout/pack19", undefined, {
    ...navigation, cookie: "__Host-clearrecon_checkout=1",
  }, "GET");
  expect(deduped.status).toBe(307);
  expect(deduped.headers.has("set-cookie")).toBe(false);
  expect(spy).toHaveBeenCalledTimes(1);

  const cardRes = await send("/.well-known/mcp/server-card.json", undefined, {}, "GET");
  expect(cardRes.status).toBe(200);
  expect(cardRes.headers.has("set-cookie")).toBe(false);
  const card = await cardRes.json() as any;
  expect(card.pricing.pack19CheckoutUrl).toBe(origin + "/checkout/pack19");

  const list = await rpc({}, { "X-PiStack-Probe": "1" }, reconcile, "tools/list");
  expect(list.result._meta.upgrade.pack19CheckoutUrl).toBe(origin + "/checkout/pack19");
  for (const tool of list.result.tools) {
    expect(tool.description).toContain("$19");
    expect(tool.description).toContain("/checkout/pack19");
  }
});

it("handles $19 pack credit grant, idempotency, atomic single export redemption, receipt recovery, and refund revocation", async () => {
  const { send, event } = fixture();
  const email = "buyer@example.com";
  const orderId = "order_pack19_0123456789";
  const checkoutId = "chk_pack19_0123456789";
  const order = {
    id: orderId,
    checkout_id: checkoutId,
    product_id: POLAR_PACK19_PRODUCT_ID,
    customer_id: "c_pack",
    customer: { id: "c_pack", email },
    metadata: { workspace_id: "ws_test" },
  };

  // Run 1st free statement and a 2nd session via REST after grant
  const s1 = await (await send("/api/v1/reconcile", rows("A"))).json() as any;
  expect((await send("/api/v1/export-csv", { sessionId: s1.sessionId })).status).toBe(402);

  // Grant $19 pack credit (duplicate delivery must be idempotent)
  const g1 = await event("order.paid", order, 0, "evt_pack_1");
  expect(g1).toMatchObject({ ok: true, product: "pack19", duplicate: false, entitlement: { plan: "FREE", packCreditsRemaining: 1 } });
  const g2 = await event("order.paid", order, 0, "evt_pack_1");
  expect(g2).toMatchObject({ ok: true, product: "pack19", duplicate: true, entitlement: { plan: "FREE", packCreditsRemaining: 1 } });

  // Running 2nd distinct statement works using the pack credit
  const s2 = await (await send("/api/v1/reconcile", rows("B"))).json() as any;
  expect(s2.ok).toBe(true);
  // 3rd distinct statement without a second credit is blocked
  expect((await send("/api/v1/reconcile", rows("C"))).status).toBe(402);

  // Concurrent exports for two DIFFERENT sessions: ONLY bound statement B (s2) may redeem the credit!
  const [e1, e2] = await Promise.all([
    send("/api/v1/export-csv", { sessionId: s1.sessionId }),
    send("/api/v1/export-csv", { sessionId: s2.sessionId }),
  ]);
  expect(e1.status).toBe(402);
  expect(e2.status).toBe(200);
  const winnerRes = e2;
  const winnerSessionId = s2.sessionId;
  expect(winnerRes.headers.get("X-ClearRecon-Credit-Redeemed")).toBe("1");

  // Idempotent re-export of the SAME winning session succeeds without extra credits
  expect((await send("/api/v1/export-csv", { sessionId: winnerSessionId })).status).toBe(200);

  // Receipt recovery on a fresh workspace works for unrevoked pack order
  const recOk = await send("/api/v1/billing/activate-license", { receiptId: checkoutId, email }, { "X-Workspace-Id": "ws_other" });
  expect(recOk.status).toBe(200);
  expect(await recOk.json()).toMatchObject({ ok: true, plan: "pack19" });

  // Partial refund keeps credit valid; full refund revokes everywhere
  await event("order.refunded", { ...order, total_amount: 1900, refunded_amount: 500 }, 500, "evt_pack_part");
  expect((await send("/api/v1/export-csv", { sessionId: winnerSessionId })).status).toBe(200);

  await event("order.refunded", { ...order, total_amount: 1900, refunded_amount: 1900 }, 1000, "evt_pack_ref");
  expect((await send("/api/v1/export-csv", { sessionId: winnerSessionId })).status).toBe(402);
  expect((await send("/api/v1/billing/activate-license", { receiptId: orderId, email }, { "X-Workspace-Id": "ws_third" })).status).toBe(402);
});

it("defaults checkout aliases and public offers to the one-time pack", async () => {
  const { send, rpc } = fixture();
  for (const path of ["/checkout", "/api/checkout/", "/checkout/polar", "/api/checkout/polar/"]) {
    expectCheckout(await send(path, undefined, {}, "GET"), pack19Checkout);
  }
  const banned = /workbench|deterministic|non-summing|socrata|strictly unbundled|evidence graph|discrepancy sheet|co-pilot/i;
  const pack = origin + "/checkout/pack19";
  const pro = origin + "/checkout/pro";
  for (const path of ["/", "/pricing", "/llms.txt", "/.well-known/mcp/server-card.json",
    "/.well-known/mcp.json", "/tally-vendor-reconciliation", "/xero-supplier-statement-reconciliation",
    "/quickbooks-ap-reconciliation", "/google-sheets-addon", "/sheets-addon", "/privacy", "/terms", "/support"]) {
    const response = await send(path, undefined, {}, "GET");
    expect(response.status, path).toBe(200);
    if (path.endsWith("server-card.json")) expect(response.headers.has("set-cookie")).toBe(false);
    const text = await response.text();
    expect(text, path).not.toMatch(banned);
    if (text.includes(pro)) {
      expect(text, path).toContain(pack);
      expect(text.indexOf(pack), path).toBeLessThan(text.indexOf(pro));
    }
    if (["/", "/pricing"].includes(path)) {
      expect(text.match(/href="[^"]+\/checkout\/\w+"/)?.[0]).toBe('href="' + pack + '"');
      expect(text).toMatch(/data-upgrade-tier="pack19"[^>]*>[^]*?<\/a>\s*(?:<\/div>\s*)?<details class="price-feedback"[^>]*>\s*<summary[^>]*>Need a lower price\? Tell us what's fair\.<\/summary>/);
      expect(text).not.toMatch(/<details[^>]*class="price-feedback"[^>]*\bopen\b/);
    }
  }
  for (const input of ["{", ...[reconcile, summary].map(name => ({
    jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} },
  }))]) {
    const { error } = await (await send("/mcp", input)).json() as any;
    const hint = error.data.repairHint;
    expect(hint).toMatchObject({
      checkoutUrl: pack, proCheckoutUrl: pro, wiseB2bInvoiceEndpoint: origin + "/api/v1/lead",
      wiseB2bInvoiceUrl: origin + "/pricing#upgrade-pro",
    });
    const text = JSON.stringify(hint);
    expect(text).not.toMatch(banned);
    expect(text.indexOf(pack)).toBeLessThan(text.indexOf(pro));
  }
  const list = (await rpc({}, {}, reconcile, "tools/list")).result;
  for (const { description } of list.tools) {
    expect(description).not.toMatch(banned);
    expect(description).toContain(pro);
    expect(description.indexOf(pack)).toBeLessThan(description.indexOf(pro));
  }
});

it("labels discovery once per request and excludes notifications, probes and invalid calls", async () => {
  const { send } = fixture();
  const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response());
  const headers = { "x-ops-telemetry-test": "1", "user-agent": "curl/8.0" };
  const rpc = { jsonrpc: "2.0", id: 0, method: "tools/list" };
  for (const method of ["initialize", "tools/list", "resources/list", "prompts/list", "ping"]) {
    const name = method === "ping" ? "private@example.com" : "codex-mcp-client";
    const response = await send("/mcp", { ...rpc, method, params: { clientInfo: { name } } }, headers);
    const body = await response.json() as any;
    expect(body.result).toBeDefined();
    if (method === "resources/list") expect(body.result.resources).toEqual([]);
    if (method === "prompts/list") expect(body.result.prompts).toEqual([]);
    expect(spy).toHaveBeenCalledTimes(1);
    const init = spy.mock.calls[0][1];
    expect(new Headers(init?.headers).get("user-agent")).toBe("ClearRecon-MCP/1.0");
    expect(JSON.parse(String(init?.body))).toMatchObject({
      stage: "mcp_call", toolName: method, clientInfo: { name: method === "ping" ? "unknown" : name },
    });
    spy.mockClear();
  }
  for (const request of ["{", { ...rpc, jsonrpc: "1.0" }, { ...rpc, id: false }, { ...rpc, id: 1.5 }, { ...rpc, params: [] },
    { ...rpc, id: undefined }, { ...rpc, id: null }, { ...rpc, id: "probe-1" },
    { ...rpc, method: "notifications/initialized" }, { ...rpc, method: "private" },
    { ...rpc, method: "tools/call", params: { name: "private" } },
    { ...rpc, method: "tools/call", id: undefined, params: { name: reconcile, arguments: rows("A") } },
  ]) await send("/mcp", request, headers);
  await send("/mcp", rpc, { ...headers, "X-PiStack-Internal": "1" });
  expect(spy).not.toHaveBeenCalled();
});

it("attributes successful MCP calls to exact tools and only allowlisted client families", async () => {
  const { send } = fixture();
  const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response());
  for (const [name, client, agent, expected] of [
    [summary, "Claude Desktop", "private@example.com", "claude-desktop"],
    [reconcile, " Cursor ", "private@example.com", "cursor"],
    [summary, "private@example.com", "codex-mcp-client/1.0", "codex-mcp-client"],
    [summary, "claude-code private@example.com", "private@example.com", "unknown"],
  ]) {
    spy.mockClear();
    await send("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name, arguments: rows("A"), _meta: { clientInfo: { name: client } } } },
      { "x-ops-telemetry-test": "1", "user-agent": agent });
    const calls = spy.mock.calls.filter(([url, init]) => url === "https://ops.pistacks.com/v1/ingest" && JSON.parse(String(init?.body)).stage === "mcp_call");
    expect(calls).toHaveLength(1);
    for (const [url, init] of spy.mock.calls) {
      if (url === "https://ops.pistacks.com/v1/ingest")
        expect(new Headers(init?.headers).get("user-agent")).toBe("ClearRecon-MCP/1.0");
    }
    expect(JSON.parse(String(calls[0][1]?.body))).toMatchObject({ toolName: name, clientInfo: { name: expected } });
    expect(JSON.stringify(calls)).not.toContain("private@example.com");
  }
});

it("keys checkout actors by address without forwarding raw IPs", async () => {
  const { send, env } = fixture();
  const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response());
  for (const path of ["/checkout/pack19", "/checkout/pro", "/checkout/pack19"]) {
    if (spy.mock.calls.length === 2) Object.assign(env, { OPS_EVAL_INGEST_TOKEN: "rotated-test-key" });
    await send(path, undefined, { ...navigation, "cf-connecting-ip": "192.0.2.1" }, "GET");
  }
  await send("/checkout/pack19", undefined, { ...navigation, "sec-fetch-site": "none" }, "GET");
  const hashes = spy.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).ipHash);
  expect(hashes).toHaveLength(3);
  expect(hashes[0]).toMatch(/^[a-f0-9]{16}$/);
  expect(hashes[1]).toBe(hashes[0]);
  expect(hashes[2]).not.toBe(hashes[0]);
  Object.assign(env, { OPS_EVAL_INGEST_TOKEN: undefined });
  const redirect = await send("/checkout/pack19", undefined, navigation, "GET");
  expect(redirect.status).toBe(307);
  expect(redirect.headers.has("set-cookie")).toBe(false);
  expect(spy).toHaveBeenCalledTimes(3);
  expect(JSON.stringify(spy.mock.calls)).not.toContain("192.0.2.1");
});

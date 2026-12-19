import { describe, expect, it, vi } from "vitest";
import { reconcileStatementVsLedger, type ReconcileInput } from "../src/engine/reconcile";
import worker from "../src/index";
import { OPS_INGEST_URL, type OpsEventPayload } from "../src/opsTelemetry";

function createMinimalEnv(): Env {
  return {
    RECON_WORKSPACE: {
      getByName: () => ({
        checkAiBudget: async () => ({
          allowed: false,
          entitlement: { plan: "free", monthlyTokensUsed: 0, monthlyTokenCap: 75000 },
        }),
        recordAiUsage: async () => ({ plan: "free", monthlyTokensUsed: 0, monthlyTokenCap: 75000 }),
        runReconciliation: async (input: ReconcileInput) => ({
          ok: true,
          sessionId: "sess_parity_test",
          result: reconcileStatementVsLedger(input),
          entitlement: { plan: "free" },
          vendorRules: [],
        }),
      }),
    },
  } as unknown as Env;
}

const noopCtx = { waitUntil() {} } as unknown as ExecutionContext;

async function postRest(
  path: "/api/v1/reconcile" | "/api/v1/extract-statement",
  body: string,
  headers: Record<string, string> = { "Content-Type": "application/json" }
) {
  const req = new Request(`https://clearrecon.pistacks.com${path}`, {
    method: "POST",
    headers,
    body,
  });
  const res = await worker.fetch(req, createMinimalEnv(), noopCtx);
  const json = (await res.json()) as any;
  return { status: res.status, json };
}

describe("REST /api/v1/reconcile parity with hardened /mcp path", () => {
  const sampleCsv = "Date,Reference,Amount\n2026-03-31,INV-2001,450.00";
  const sampleTsv = "Date\tReference\tAmount\n2026-03-31\tINV-2001\t450.00";
  const sampleText = "2026-03-31 INV-2001 450.00";

  it.each([
    {
      label: "double-stringified JSON body",
      body: JSON.stringify(
        JSON.stringify({
          statementLines: [{ reference: "INV-2001", amount: "450.00" }],
          ledgerLines: [{ reference: "INV-2001", amount: "450.00" }],
        })
      ),
    },
    {
      label: "stringified JSON inside payload wrapper",
      body: JSON.stringify({
        payload: JSON.stringify({
          statementCsv: sampleCsv,
          ledgerCsv: sampleTsv,
        }),
      }),
    },
    {
      label: "side objects wrapping csv/text/content keys",
      body: JSON.stringify({
        statement: { csv: sampleCsv },
        ledger: { text: sampleText },
      }),
    },
    {
      label: "case/hyphen-variant top-level keys and supplier/ap CSV aliases",
      body: JSON.stringify({
        "Supplier-Statement-Csv": sampleCsv,
        "AP-Ledger-Csv": sampleTsv,
      }),
    },
    {
      label: "nested body/params wrappers with stringified data",
      body: JSON.stringify({
        body: {
          data: JSON.stringify({
            statementRows: [{ "Invoice Number": "INV-2001", "Total Amount": "$450.00" }],
            ap_entries: [{ docRef: "INV-2001", amount: "450.00 Cr" }],
          }),
        },
      }),
    },
    {
      label: "non-string currency and vendorName fall back cleanly without 500",
      body: JSON.stringify({
        currency: 123,
        vendorName: { bad: true },
        statementCsv: sampleCsv,
        ledgerCsv: sampleCsv,
      }),
    },
  ])("accepts $label", async ({ body }) => {
    const { status, json } = await postRest("/api/v1/reconcile", body);
    expect(status).toBe(200);
    expect(json).toMatchObject({
      ok: true,
      result: {
        unmatched: [],
        balanceProof: {
          isPennyExact: true,
          statementClosingCents: 45000,
          ledgerClosingCents: 45000,
        },
      },
    });
  });

  it("accepts form-urlencoded and text/csv payloads on /api/v1/reconcile", async () => {
    const form = new URLSearchParams({
      statementCsv: sampleCsv,
      ledgerCsv: sampleTsv,
    }).toString();
    const formRes = await postRest("/api/v1/reconcile", form, {
      "Content-Type": "application/x-www-form-urlencoded",
    });
    expect(formRes.status).toBe(200);
    expect(formRes.json.result.unmatched).toEqual([]);

    const csvRes = await postRest("/api/v1/reconcile", sampleTsv, {
      "Content-Type": "text/tab-separated-values",
    });
    expect(csvRes.status).toBe(200);
    expect(csvRes.json.result.balanceProof.statementClosingCents).toBe(45000);
  });

  it("preserves explicit statementOpening when falling back to unstructured text extraction", async () => {
    const { status, json } = await postRest(
      "/api/v1/reconcile",
      JSON.stringify({
        statementRawText: sampleText,
        ledgerRawText: sampleText,
        statementOpening: "100.00",
        ledgerOpening: "100.00",
      })
    );
    expect(status).toBe(200);
    expect(json.result.balanceProof).toMatchObject({
      isPennyExact: true,
      statementOpeningCents: 10000,
      ledgerOpeningCents: 10000,
      statementClosingCents: 55000,
      ledgerClosingCents: 55000,
    });
  });

  it("returns 400 (never 500) on malformed JSON, non-object JSON, and invalid row amounts", async () => {
    const cases = [
      "{broken-json",
      "12345",
      "null",
      JSON.stringify([{ reference: "INV-1", amount: "100.00" }]),
      JSON.stringify({ statementLines: [{ reference: "INV-1", amount: "not-a-number" }] }),
      JSON.stringify({ ledgerLines: [{ reference: "INV-1", amountCents: 12.34 }] }),
    ];
    for (const body of cases) {
      const { status, json } = await postRest("/api/v1/reconcile", body);
      expect(status).toBe(400);
      expect(json.ok).toBe(false);
      expect(json.example).toMatchObject({
        statementLines: [expect.any(Object)],
        ledgerLines: [expect.any(Object)],
      });
    }
  });

  it("is prototype-safe and bounds deep wrapper nesting", async () => {
    const protoPayload =
      '{"__proto__":{"ledger_rows":[{"reference":"INV-POLLUTE","amount":"999.00"}]},"constructor":{"prototype":{"polluted":true}},"statementLines":[{"reference":"INV-2001","amount":"450.00"}]}';
    const { status, json } = await postRest("/api/v1/reconcile", protoPayload);
    expect(status).toBe(200);
    expect(({} as any).polluted).toBeUndefined();
    expect(json.result.balanceProof.statementClosingCents).toBe(45000);
    expect(json.result.balanceProof.ledgerClosingCents).toBe(0);

    // 20-level deep wrapper exceeds MAX_UNWRAP_DEPTH (8) and safely rejects with 400
    let deep: any = { statementLines: [{ reference: "INV-1", amount: "10.00" }] };
    for (let i = 0; i < 20; i++) deep = { data: deep };
    const deepRes = await postRest("/api/v1/reconcile", JSON.stringify(deep));
    expect(deepRes.status).toBe(400);
    expect(deepRes.json.ok).toBe(false);
  });

  it("strictly rejects genuinely empty and unparseable payloads with PARSE_EMPTY_LINES telemetry", async () => {
    const events: OpsEventPayload[] = [];
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil(p: Promise<unknown>) { pending.push(p); } } as ExecutionContext;
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      if (url === OPS_INGEST_URL) events.push(JSON.parse(String(init?.body)));
      return new Response();
    });
    try {
      for (const body of ["{}", JSON.stringify({ statementCsv: "bad,header\nfoo,bar" })]) {
        const res = await worker.fetch(
          new Request("https://clearrecon.pistacks.com/api/v1/reconcile", {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-ops-telemetry-test": "1" },
            body,
          }),
          createMinimalEnv(),
          ctx
        );
        expect(res.status).toBe(400);
        const json = (await res.json()) as any;
        expect(json.ok).toBe(false);
        expect(json.example).toBeDefined();
      }
      await Promise.all(pending);
      expect(events.filter((e) => e.kind === "friction" && e.rule === "PARSE_EMPTY_LINES")).toHaveLength(2);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("REST /api/v1/extract-statement parity and edge cases", () => {
  const sampleLine = "2026-03-31 INV-3001 750.00";

  it.each([
    {
      label: "double-stringified JSON object",
      body: JSON.stringify(JSON.stringify({ rawText: sampleLine, currency: "GBP" })),
      headers: { "Content-Type": "application/json" },
      expectedCcy: "GBP",
    },
    {
      label: "raw JSON string body",
      body: JSON.stringify(sampleLine),
      headers: { "Content-Type": "application/json" },
      expectedCcy: "USD",
    },
    {
      label: "stringified JSON inside payload wrapper",
      body: JSON.stringify({ payload: JSON.stringify({ content: sampleLine, default_currency: "EUR" }) }),
      headers: { "Content-Type": "application/json" },
      expectedCcy: "EUR",
    },
    {
      label: "plain text directly in data wrapper",
      body: JSON.stringify({ data: sampleLine }),
      headers: { "Content-Type": "application/json" },
      expectedCcy: "USD",
    },
    {
      label: "plain text directly in body alias",
      body: JSON.stringify({ body: sampleLine }),
      headers: { "Content-Type": "application/json" },
      expectedCcy: "USD",
    },
    {
      label: "nested statement object with text key",
      body: JSON.stringify({ statement: { text: sampleLine } }),
      headers: { "Content-Type": "application/json" },
      expectedCcy: "USD",
    },
    {
      label: "string array in lines alias",
      body: JSON.stringify({ lines: [sampleLine] }),
      headers: { "Content-Type": "application/json" },
      expectedCcy: "USD",
    },
    {
      label: "case/hyphen-variant keys",
      body: JSON.stringify({ "Raw-Text": sampleLine, "Currency-Code": "CAD" }),
      headers: { "Content-Type": "application/json" },
      expectedCcy: "CAD",
    },
    {
      label: "application/x-www-form-urlencoded body",
      body: new URLSearchParams({ text: sampleLine, currency: "AUD" }).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      expectedCcy: "AUD",
    },
    {
      label: "text/plain containing JSON object",
      body: JSON.stringify({ rawText: sampleLine, currency: "EUR" }),
      headers: { "Content-Type": "text/plain" },
      expectedCcy: "EUR",
    },
  ])("extracts statement for $label", async ({ body, headers, expectedCcy }) => {
    const { status, json } = await postRest("/api/v1/extract-statement", body, headers);
    expect(status).toBe(200);
    expect(json.ok).toBe(true);
    expect(json.extracted.currency).toBe(expectedCcy);
    expect(json.extracted.lines).toMatchObject([{ reference: "INV-3001", amountCents: 75000 }]);
  });

  it("ignores prototype-pollution keys and strictly rejects genuinely empty payloads with 400", async () => {
    const protoOnly = '{"__proto__":{"rawText":"2026-03-31 INV-9999 100.00"},"constructor":{"prototype":{"polluted":true}}}';
    const { status, json } = await postRest("/api/v1/extract-statement", protoOnly);
    expect(status).toBe(400);
    expect(json.ok).toBe(false);
    expect(({} as any).polluted).toBeUndefined();

    for (const emptyBody of ["", "{}", JSON.stringify({ rawText: "   " }), JSON.stringify({ data: {} }), "null"]) {
      const res = await postRest("/api/v1/extract-statement", emptyBody);
      expect(res.status).toBe(400);
      expect(res.json.ok).toBe(false);
      expect(res.json.example).toMatchObject({ rawText: expect.any(String) });
    }
  });
});

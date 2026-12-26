import { runInNewContext } from "node:vm";
import { DEMO_CUTOFF_DATE, DEMO_INR_STATEMENT_CSV, DEMO_LEDGERS } from "../src/engine/demo";
import { renderWorkbenchHtml } from "../src/ui/workbenchPage";
import { describe, expect, it, vi } from "vitest";
import { parseExtractStatementBody } from "../src/engine/inputs";
import { reconcileStatementVsLedger, type ReconcileInput } from "../src/engine/reconcile";
import worker from "../src/index";
import { OPS_INGEST_URL, type OpsEventPayload } from "../src/opsTelemetry";

function createMinimalEnv(overrides?: Partial<Env>): Env {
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
    ...(overrides ?? {}),
  } as unknown as Env;
}

const noopCtx = { waitUntil() {} } as unknown as ExecutionContext;

async function postRest(
  path: "/api/v1/reconcile" | "/api/v1/extract-statement" | "/api/v1/disputes",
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

it("renders readable TallyPrime results while retaining REST enum values", async () => {
  const { json } = await postRest("/api/v1/reconcile", JSON.stringify({
    statementCsv: DEMO_INR_STATEMENT_CSV,
    ledgerCsv: DEMO_LEDGERS.tally.csv,
    currency: "INR",
    statementCutoffDate: DEMO_CUTOFF_DATE,
    forceLedgerFormat: DEMO_LEDGERS.tally.format,
    isDemo: true,
  }));
  expect(json.result.unmatched).toContainEqual(expect.objectContaining({ kind: "MISSING_IN_LEDGER" }));

  // Run the shipped inline renderer against the sample response, excluding scripts and telemetry attributes.
  const html = renderWorkbenchHtml(createMinimalEnv(), "https://clearrecon.pistacks.com");
  const elements: Record<string, { textContent?: string; innerHTML?: string; setAttribute(): void }> = {};
  const document = {
    getElementById: (id: string) => elements[id] ??= { setAttribute() {} },
    querySelectorAll: () => [],
    createElement: () => ({ textContent: "", get innerHTML() { return this.textContent; } }),
  };
  const labels = html.match(/const resultLabels = [\s\S]*?function resultLabel\(value\) [\s\S]*?\n      }/)![0];
  const helpers = html.match(/function fmtMoney\([\s\S]*?function esc\([\s\S]*?\n      }/)![0];
  const render = html.match(/function renderReconciliation\(result\) [\s\S]*?\n      }/)![0];
  const fallback = runInNewContext([labels, helpers, render, "renderReconciliation(result); resultLabel('FOO_BAR')"].join("\n"), {
    document, result: json.result, btnDispute: {}, btnExport: {}, showResultUpgrade() {},
    elFormatBadge: document.getElementById("format"),
  });
  expect(fallback).toBe("Foo bar");
  expect(elements["proof-badge"].textContent).toContain("Source closing not provided");
  const rows = elements["exceptions-tbody"].innerHTML!;
  for (const label of ["Duplicate supplier charge", "Unapplied credit note", "Payment in transit"]) {
    expect(rows).toContain(label);
  }
  expect(rows.match(/Missing in ledger/g)).toHaveLength(2);
  expect(elements["matches-tbody"].innerHTML).toContain("Exact match");
  expect(Object.values(elements).map(el => el.innerHTML || el.textContent).join(" "))
    .not.toMatch(/\b[A-Z][A-Z0-9]*(_[A-Z0-9]+)+\b/);
});

describe("REST /api/v1/reconcile parity with hardened /mcp path", () => {
  const sampleCsv = "Date,Reference,Amount\n2026-03-31,INV-2001,450.00";
  const sampleTsv = "Date\tReference\tAmount\n2026-03-31\tINV-2001\t450.00";
  const sampleText = "2026-03-31 INV-2001 450.00";

  const rows = [{ reference: "INV-2001", amount: "450.00" }];
  it.each([
    { statement: JSON.stringify({ csv: sampleCsv }) }, { lines: rows }, { csv: sampleCsv }, { input: rows }, { data: sampleCsv },
    { payload: rows }, { body: sampleCsv }, { input: { data: { lines: sampleCsv.split("\n") } } },
    { statementCsv: { content: sampleCsv } }, { statementCsv: rows },
    { statement: { data: { csv: sampleCsv } } },
    { statementLines: rows, csv: sampleCsv },
  ].map(payload => ({ payload })))("preserves statement cents for $payload", async ({ payload }) => {
    const { status, json } = await postRest("/api/v1/reconcile", JSON.stringify(payload));
    expect(status).toBe(200);
    expect(json.result.balanceProof).toMatchObject({ statementClosingCents: 45000, ledgerClosingCents: 0 });
  });

  it.each(["{}", "{", '{"rows":[{"amountCents":1.5}]}'])("includes upgrade links on invalid input %s", async body => {
    const { status, json } = await postRest("/api/v1/reconcile", body);
    expect(status).toBe(400);
    expect(json.repairHint).toMatchObject({
      checkoutUrl: "https://clearrecon.pistacks.com/checkout/pack19",
      wiseB2bInvoiceUrl: "https://clearrecon.pistacks.com/pricing#upgrade-pro",
      wiseB2bInvoiceEndpoint: "https://clearrecon.pistacks.com/api/v1/lead",
    });
  });

  it("rejects wrapped rows without amounts", async () => {
    const { status } = await postRest("/api/v1/reconcile", JSON.stringify({ input: [{ reference: "INV-1" }] }));
    expect(status).toBe(400);
  });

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
      label: "side objects wrapping csvText/csv_text keys",
      body: JSON.stringify({
        statement: { csvText: sampleCsv },
        ledger: { csv_text: sampleTsv },
      }),
    },
    {
      label: "top-level rawText and apText aliases",
      body: JSON.stringify({
        rawText: sampleText,
        apText: sampleText,
      }),
    },
    {
      label: "double-stringified JSON inside payload wrapper",
      body: JSON.stringify({
        payload: JSON.stringify(
          JSON.stringify({
            statementCsv: sampleCsv,
            ledgerCsv: sampleTsv,
          })
        ),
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

    // curl -d '{"statementLines":...}' without -H 'Content-Type: application/json'
    const curlJsonRes = await postRest(
      "/api/v1/reconcile",
      JSON.stringify({ statementCsv: sampleCsv, ledgerCsv: sampleTsv }),
      { "Content-Type": "application/x-www-form-urlencoded" }
    );
    expect(curlJsonRes.status).toBe(200);
    expect(curlJsonRes.json.result.unmatched).toEqual([]);

    // curl -d '<raw csv>' without '=' or Content-Type: text/csv
    const curlCsvRes = await postRest("/api/v1/reconcile", sampleCsv, {
      "Content-Type": "application/x-www-form-urlencoded",
    });
    expect(curlCsvRes.status).toBe(200);
    expect(curlCsvRes.json.result.balanceProof.statementClosingCents).toBe(45000);
  });

  it("returns tracked checkoutUrl and upgrade info on 402 paywall responses", async () => {
    const polarUrl = "https://buy.polar.sh/polar_cl_0eh5MwZZx9fTGsSoGMgkKQVzDTNADz4HV7czv0lcTgz";
    const paywallEnv = createMinimalEnv({
      POLAR_CHECKOUT_URL: polarUrl,
      RECON_WORKSPACE: {
        getByName: () => ({
          runReconciliation: async () => ({
            ok: false,
            code: "PAYWALL_UPGRADE_REQUIRED",
            message: "Upgrade to ClearRecon Pro ($49/mo) for unlimited statements.",
            entitlement: { plan: "free" },
          }),
        }),
      } as unknown as Env["RECON_WORKSPACE"],
    });
    const req = new Request("https://clearrecon.pistacks.com/api/v1/reconcile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ statementCsv: sampleCsv, ledgerCsv: sampleCsv }),
    });
    const res = await worker.fetch(req, paywallEnv, noopCtx);
    expect(res.status).toBe(402);
    const json = (await res.json()) as any;
    expect(json).toMatchObject({
      ok: false,
      code: "PAYWALL_UPGRADE_REQUIRED",
      checkoutUrl: "https://clearrecon.pistacks.com/checkout/pack19",
      upgrade: { checkoutUrl: "https://clearrecon.pistacks.com/checkout/pack19" },
    });

    // When POLAR_CHECKOUT_URL is unset on a non-canonical host, checkoutUrl and upgrade.checkoutUrl match
    const fallbackEnv = createMinimalEnv({
      RECON_WORKSPACE: paywallEnv.RECON_WORKSPACE,
    });
    const fallbackRes = await worker.fetch(
      new Request("https://staging.example.com/api/v1/reconcile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ statementCsv: sampleCsv, ledgerCsv: sampleCsv }),
      }),
      fallbackEnv,
      noopCtx
    );
    expect(fallbackRes.status).toBe(402);
    const fallbackJson = (await fallbackRes.json()) as any;
    expect(fallbackJson.checkoutUrl).toBe("https://clearrecon.pistacks.com/checkout/pack19");
    expect(fallbackJson.upgrade.checkoutUrl).toBe(fallbackJson.checkoutUrl);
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

  it("reports PARSE_EMPTY_LINES only for supplied unparseable data", async () => {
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
      expect(events.filter((e) => e.kind === "friction" && e.rule === "PARSE_EMPTY_LINES")).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("REST /api/v1/extract-statement parity and edge cases", () => {
  const sampleLine = "2026-03-31 INV-3001 750.00";

  it.each(["rawText", "raw_text", "text", "statementText", "statement", "content", "body", "csv", "lines", "rows", "transactions", "input", "data", "params", "args", "arguments"])(
    "reads nested %s with outer currency and empty sibling", key => {
      const body = { rawText: "", currency: "EUR", input: { data: { [key]: JSON.stringify([sampleLine]) } } };
      expect(parseExtractStatementBody(JSON.stringify(body), "application/json"))
        .toEqual({ ok: true, rawText: sampleLine, defaultCurrency: "EUR" });
    }
  );

  it.each(["text/plain", "application/x-www-form-urlencoded", "application/octet-stream", "application/json"])(
    "recovers encoded text rows under %s", async type => {
      const body = JSON.stringify({ payload: JSON.stringify({ transactions: [sampleLine] }) });
      const res = await postRest("/api/v1/extract-statement", body, { "Content-Type": type });
      expect(res.json.extracted.lines).toMatchObject([{ payableDeltaCents: 75000 }]);
    }
  );

  it("repairs invalid imports with a runnable example and canonical links", async () => {
    const { status, json } = await postRest("/api/v1/extract-statement", JSON.stringify({ csv: "Reference,Amount\nINV,unknown" }));
    expect(status).toBe(400);
    expect(json.repairHint).toMatchObject({
      rule: "INVALID_STATEMENT", checkoutUrl: "https://clearrecon.pistacks.com/checkout/pack19",
      wiseB2bInvoiceUrl: "https://clearrecon.pistacks.com/pricing#upgrade-pro",
      wiseB2bInvoiceEndpoint: "https://clearrecon.pistacks.com/api/v1/lead",
    });
    expect((await postRest("/api/v1/extract-statement", JSON.stringify(json.repairHint.minimalExample))).status).toBe(200);
  });

  it.each(['{"rows":[{"reference":"INV"}]}', '{"transactions":[]}', "{}", "[]", '""', "null", '{"lines":"[]"}', '{"data":{"constructor":{"text":"x"}}}'])(
    "rejects text/plain probe %s before workspace access", async body => {
      const getByName = vi.fn();
      const res = await worker.fetch(new Request("https://clearrecon.pistacks.com/api/v1/extract-statement", {
        method: "POST", body, headers: { "Content-Type": "text/plain" },
      }), createMinimalEnv({ RECON_WORKSPACE: { getByName } as any }), noopCtx);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({
        repairHint: { rule: "MISSING_RAW_TEXT", minimalExample: { rawText: expect.any(String) },
          wiseB2bInvoiceEndpoint: "https://clearrecon.pistacks.com/api/v1/lead" },
      });
      expect(getByName).not.toHaveBeenCalled();
    }
  );

  it("bounds UTF-8 bytes without Content-Length", async () => {
    const { status } = await postRest("/api/v1/extract-statement", JSON.stringify({ text: "€".repeat(500000) }));
    expect(status).toBe(413);
  });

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
      label: "csvText alias",
      body: JSON.stringify({ csvText: sampleLine, currency: "GBP" }),
      headers: { "Content-Type": "application/json" },
      expectedCcy: "GBP",
    },
    {
      label: "nested statement object with csvText and currency",
      body: JSON.stringify({ statement: { csvText: sampleLine, currency: "EUR" } }),
      headers: { "Content-Type": "application/json" },
      expectedCcy: "EUR",
    },
    {
      label: "JSON-stringified object inside statement key",
      body: JSON.stringify({ statement: JSON.stringify({ raw_text: sampleLine, currency: "CAD" }) }),
      headers: { "Content-Type": "application/json" },
      expectedCcy: "CAD",
    },
    {
      label: "curl -d JSON body sent with default form-urlencoded Content-Type",
      body: JSON.stringify({ rawText: sampleLine, defaultCurrency: "GBP" }),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      expectedCcy: "GBP",
    },
    {
      label: "curl -d raw plain text sent with default form-urlencoded Content-Type",
      body: sampleLine,
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      expectedCcy: "USD",
    },
    {
      label: "text/plain containing double-stringified JSON object",
      body: JSON.stringify(JSON.stringify({ rawText: sampleLine, currency: "EUR" })),
      headers: { "Content-Type": "text/plain" },
      expectedCcy: "EUR",
    },
    {
      label: "headerless raw statement text without Content-Type",
      body: sampleLine,
      headers: {} as Record<string, string>,
      expectedCcy: "USD",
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

    // Explicit empty form key must still be rejected as 400
    const emptyFormRes = await postRest("/api/v1/extract-statement", "rawText=", {
      "Content-Type": "application/x-www-form-urlencoded",
    });
    expect(emptyFormRes.status).toBe(400);
    expect(emptyFormRes.json.ok).toBe(false);

    // Deeply nested statement object exceeds MAX_UNWRAP_DEPTH and safely returns 400
    let deepStmt: any = { rawText: sampleLine };
    for (let i = 0; i < 20; i++) deepStmt = { statement: deepStmt };
    const deepStmtRes = await postRest("/api/v1/extract-statement", JSON.stringify(deepStmt));
    expect(deepStmtRes.status).toBe(400);
    expect(deepStmtRes.json.ok).toBe(false);

    // Stringified empty JSON objects inside extract keys must not fall through as literal rawText
    for (const emptyNestedJson of [
      JSON.stringify({ statement: "{}" }),
      JSON.stringify({ statement: JSON.stringify({ rawText: "" }) }),
      JSON.stringify({ document: JSON.stringify({ text: "   " }) }),
    ]) {
      const nestedEmptyRes = await postRest("/api/v1/extract-statement", emptyNestedJson);
      expect(nestedEmptyRes.status).toBe(400);
      expect(nestedEmptyRes.json.ok).toBe(false);
    }

    // Nested empty exact-key tree does not cause exponential re-traversal (visits each key once per level)
    let nestedEmptyTree: Record<string, unknown> = { rawText: "" };
    for (let i = 0; i < 6; i++) {
      nestedEmptyTree = { statement: nestedEmptyTree, document: nestedEmptyTree };
    }
    const nestedTreeRes = await postRest("/api/v1/extract-statement", JSON.stringify(nestedEmptyTree));
    expect(nestedTreeRes.status).toBe(400);
    expect(nestedTreeRes.json.ok).toBe(false);

    // Direct parseExtractStatementBody verification: empty exact-key + case-variant sibling extracts cleanly
    const siblingParsed = parseExtractStatementBody(
      JSON.stringify({ statement: { rawText: "", "Csv-Text": sampleLine } }),
      "application/json"
    );
    expect(siblingParsed).toEqual({ ok: true, rawText: sampleLine, defaultCurrency: "USD" });

    // Prototype pollution via form-urlencoded JSON body is ignored
    const formProtoRes = await postRest("/api/v1/extract-statement", protoOnly, {
      "Content-Type": "application/x-www-form-urlencoded",
    });
    expect(formProtoRes.status).toBe(400);
    expect(({} as any).polluted).toBeUndefined();
  });
});

describe("Reconciliation accuracy (#258)", () => {
  const statementCsv = "Date,Reference,Amount\n2026-12-01,INV-1001,1000.00\n2026-12-01,INV-1002,500.00\n2026-12-01,CN-01,-150.00";
  const ledgerCsv = "Date,Reference,Type,Amount\n2026-12-01,PMT-1001,PAYMENT,-1000.00\n2026-12-01,INV-9999,INVOICE,2.69";
  const run = (body: unknown) => postRest("/api/v1/reconcile", JSON.stringify(body));

  it.each([false, true])("adds the displayed terms in cents (extra credit, match and opening gap: %s)", async mixed => {
    const { status, json } = await run({
      statementCsv: statementCsv + (mixed ? "\n2026-12-01,INV-777,80.00" : ""),
      ledgerCsv: ledgerCsv + (mixed ? "\n2026-12-01,CN-999,CREDIT,-10.00\n2026-12-01,INV-777,INVOICE,80.00" : ""),
      ledgerOpeningCents: mixed ? 120 : 0,
    });
    expect(status).toBe(200);
    const { summary, balanceProof: proof } = json.result;
    expect(summary).toMatchObject({ ledgerOnlyInvoicesCount: 1, ledgerOnlyCreditsCount: Number(mixed),
      paymentsInTransitCount: 1, matchedGroupsCount: Number(mixed) });
    expect(proof).toMatchObject({ explainedGapCents: mixed ? 235611 : 234731,
      otherAdjustmentsCents: mixed ? 611 : -269, isPennyExact: true });
    const lhs = proof.equationText.split(" → ")[0];
    const amounts = [...lhs.matchAll(/([+-]?) ?[A-Za-z][A-Za-z -]*? \(\$([\d,]+)\.(\d\d)\)/g)]
      .map(([, sign, dollars, cents]) => (sign === "-" ? -1 : 1) * Number(dollars.replaceAll(",", "") + cents));
    expect(amounts).toEqual([...(mixed ? [-120] : []), 150000, -15000, 100000, -269, ...(mixed ? [1000] : [])]);
    expect(amounts.reduce((sum, n) => sum + n, 0)).toBe(proof.explainedGapCents);
  });

  it.each(["Date,Reference,Amount", "unreadable ledger", 'Date,Reference,Amount\n"unfinished'])(
    "rejects a supplied ledger without transactions [%#]", async bad => {
      const { status, json } = await run({ statementCsv, ledgerCsv: bad });
      expect(status).toBe(422);
      expect(json.result).toBeUndefined();
      expect(json.repairHint).toMatchObject({ rule: "INVALID_LEDGER", recommendedAction: expect.stringMatching(/Date.*Amount/),
        checkoutUrl: expect.stringContaining("/checkout/pack19"), wiseB2bInvoiceUrl: expect.any(String) });
    });

  it("identifies an all-zero ledger array as a ledger error", async () => {
    const { status, json } = await run({ statementCsv, ledgerLines: [{ reference: "ZERO", amount: "0.00" }] });
    expect(status).toBe(422);
    expect(json.repairHint.rule).toBe("INVALID_LEDGER");
  });

  it("stops direct dispute creation on malformed ledger CSV", async () => {
    const { status, json } = await postRest("/api/v1/disputes", JSON.stringify({
      statementCsv, ledgerCsv: 'Date,Reference,Amount\n"unfinished',
    }), { "Content-Type": "application/json", "X-Workspace-Id": "ws_disp_1" });
    expect(status).toBe(422);
    expect(json.repairHint.rule).toBe("INVALID_LEDGER");
  });

  it.each([[-61816.23, false, true], [-100, false, false], [61816.23, false, false], [-61816.23, true, false]] as const)(
    "checks closing signs for %s with match=%s", async (amount, matched, warn) => {
      const common = matched ? [{ reference: "SAME", amount: "10.00" }] : [];
      const { json } = await run({
        statementLines: [{ reference: "INV-A", amount: "62104.16" }, ...common],
        ledgerLines: [{ reference: "PMT-B", amount: String(amount) }, ...common],
      });
      expect(json.result.summary.matchedGroupsCount).toBe(Number(matched));
      expect(json.result.warnings.some((w: string) => /opposite signs.*debit and credit/.test(w))).toBe(warn);
    });
});

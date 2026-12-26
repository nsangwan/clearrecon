import { describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { extractStatementDeterministic as extract } from "../src/ai/extractor";
import { parseLedgerCsv, parseStatementCsv } from "../src/engine/parsers";
import { ImportError } from "../src/engine/imports";
import { handleClearReconMcpPost } from "../src/mcp/server";
import { readBoundedBody } from "../src/requestBody";

// Minimal redacted excerpts. Source documents and hashes are in the #182 report.
const sia = 'Department,Date,Expense Type,Transaction Number,  Spend  \r\nHome Office,13/07/2020,"Office Services\n",CGOV08,"668,944.50"';
const hmrc = 'Department family,Date,Expense type,Transaction number,Amount\nHMRC,02/07/2018,Conferences,1900143058,"34,557.36"';
const bank = "Date,Details,Debit,Credit,Balance\n07/12/2012,LODGMENT,,10.0,131.21\n07/12/2012,PAYMENT,5,,126";
const sns = `:20:REDACTED
:25:REDACTED
:28C:160/1
:60F:C120608EUR1234,56
:61:1206070608D20,00NIOBREDACTED
:86:REDACTED
:61:1206080608D5,00NIOBREDACTED
:62F:C120608EUR1209,56`;
const postfinance = `:25:REDACTED
:60F:C131130CHF0,
:61:1312091209C79,7FMSC01916//NONREF
:61:1312091209C149,5FMSC01916//NONREF
:62M:C140407CHF229,2
:25:REDACTED
:60M:C140407CHF229,2
:61:1312161216D79,9FMSC01916//NONREF
:61:1312181218C10,1FMSC01651//NONREF
:62F:C140407CHF159,6`;

describe("public ledger exports", () => {
  it.each([
    [sia, "2020-07-13", "CGOV08", 66894450],
    [hmrc, "2018-07-02", "1900143058", 3455736],
  ] as const)("preserves day-first dates, transaction numbers and quoted amounts in %s", (csv, date, reference, payableDeltaCents) => {
    for (const parsed of [parseStatementCsv(csv), parseLedgerCsv(csv)]) {
      expect(parsed.lines).toMatchObject([{ date, reference, payableDeltaCents, currency: "GBP" }]);
    }
  });
  it("uses Stripe net, transaction ID and UTC date", () => {
    const csv = "balance_transaction_id,created_utc,currency,gross,fee,net,description\ntxn_REDACTED,2020-01-23 08:26:31,usd,-0.77,0.00,-0.77,REFUND FOR PAYMENT";
    expect(extract(csv).lines).toMatchObject([{ date: "2020-01-23", reference: "txn_REDACTED", payableDeltaCents: -77 }]);
  });
  it("handles a Hungarian BOM export", () => {
    expect(extract('\uFEFF"Könyvelés dátuma","Összeg","Devizanem"\n"2025.12.04","100","HUF"'))
      .toMatchObject({ currency: "HUF", lines: [{ date: "2025-12-04", payableDeltaCents: 10000 }] });
  });
  it("decodes declared Windows-1252 payees without inferring currency from a name", async () => {
    const body = await readBoundedBody(new Request("https://clearrecon.test/api/v1/extract-statement", {
      method: "POST", headers: { "content-type": "text/csv; charset=windows-1252" },
      body: Buffer.from("Date,Payee,Amount\n2025.12.04,Caf\xe9 \x80,100.25", "latin1"),
    }));
    expect(body.ok && extract(body.text)).toMatchObject({ currency: "USD", lines: [{ description: "Café €", amountCents: 10025 }] });
  });
  it("checks cash flow against every running balance", () => {
    expect(extract(bank.split("\n").slice(0, 2).join("\n"))).toMatchObject({
      openingBalanceCents: 12121, computedClosingBalanceCents: 13121, extractedClosingBalanceCents: 13121,
    });
    expect(() => extract(bank)).toThrow(/running balances/);
  });
  it("verifies MT940 debit signs, credit funds codes and comma decimals", () => {
    expect(extract(sns)).toMatchObject({
      currency: "EUR", openingBalanceCents: 123456, extractedClosingBalanceCents: 120956,
      computedClosingBalanceCents: 120956, lines: [{ payableDeltaCents: -2000 }, { payableDeltaCents: -500 }],
    });
    const mbank = ":25:REDACTED\n:60F:C170119PLN0,40\n" +
      ":61:1701190119CN0,01NTRFNONREF//REDACTED\n".repeat(3) + ":62F:C170119PLN0,43";
    expect(parseLedgerCsv(mbank).lines.map(l => l.payableDeltaCents)).toEqual([1, 1, 1]);
    expect(extract(mbank).computedClosingBalanceCents).toBe(43);
  });
});

describe("atomic rejection", () => {
  const invalid = [
    bank, postfinance, sns.split(":62F:")[0], "OFXHEADER:100", "<OFX>", "%PDF-1.4", "PK\x03\x04",
    "Minutes\nCash book balance carried forward (A+B-C-D) 5687.46",
    "Timestamp,Amount,Currency,Transfer Total Currency\n2017-09-29,0.00314664,BTC,GBP",
    sia + '\nHome Office,24/07/2020,ICT Solutions,CVER06,"310,642.23',
    sia + "\nHome Office,24/07/2020,ICT Solutions,CVER06,310x642.23",
    sia + "\nHome Office,24/07/2020,ICT Solutions,CVER06,",
  ];
  it.each(invalid)("rejects unsupported or incomplete data before AI or matching [%#]", async rawText => {
    expect(() => extract(rawText)).toThrow(ImportError);
    const ai = vi.fn();
    const env = { AI: { run: ai }, RECON_WORKSPACE: { getByName: () => ({
      checkAiBudget: async () => ({ allowed: true }),
    }) } } as unknown as Env;
    for (const [route, data] of [["extract-statement", { rawText }], ["reconcile", { statementCsv: sia, ledgerCsv: rawText }]]) {
      const res = await worker.fetch(new Request("https://clearrecon.test/api/v1/" + route + "?internal=1", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data),
      }), env, { waitUntil() {} } as unknown as ExecutionContext);
      expect(res.status).toBe(route === "reconcile" ? 422 : 400);
      expect(await res.json()).toMatchObject({ repairHint: { recommendedAction: expect.any(String) } });
    }
    expect(ai).not.toHaveBeenCalled();
    const res = await handleClearReconMcpPost(new Request("https://clearrecon.test/mcp", {
      method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "reconcile_vendor_statement", arguments: { statementCsv: rawText, ledgerCsv: sia } } }),
    }), env, () => {});
    expect(res.body).toMatchObject({ error: { code: -32602, data: { repairHint: { recommendedAction: expect.any(String) } } } });
  });
});

describe("import review safeguards", () => {
  it("does not change webhook body decoding for a caller-selected charset", async () => {
    const body = await readBoundedBody(new Request("https://clearrecon.test/api/webhooks/polar", {
      method: "POST", headers: { "content-type": "text/plain; charset=windows-1252" },
      body: Buffer.from("Caf\xe9", "latin1"),
    }));
    expect(body.ok && body.text).toBe("Caf\uFFFD");
  });
  it("rejects missing MT940 references, broken carry-forward and truncated pages", () => {
    expect(() => extract(sns.replace("NIOBREDACTED", "NIOBNONREF"))).toThrow(/reference/);
    expect(() => extract(postfinance.replace("60M:C140407CHF229,2", "60M:C140407CHF159,6"))).toThrow(ImportError);
    expect(() => extract(sns + "\n:20:REDACTED")).toThrow(ImportError);
  });
  it("rejects duplicate headers, invalid dates and malformed grouping", () => {
    expect(() => extract(sia.replace("Date,", "Date,Date,"))).toThrow(/duplicate/);
    expect(() => extract(sia.replace("13/07", "13/13"))).toThrow(/date/);
    expect(() => extract(sia.replace("668,944.50", "668,94.50"))).toThrow(ImportError);
  });
  it("bounds CSV records, columns, references and amounts", () => {
    expect(() => extract(hmrc + ("\n" + hmrc.split("\n")[1]).repeat(10010))).toThrow(/10,000/);
    expect(() => parseStatementCsv(hmrc + ",".repeat(512))).toThrow(/columns/);
    expect(() => extract(sia.replace("CGOV08", "CGOV08".repeat(86)))).toThrow(/references/);
    expect(() => extract(hmrc.replace("34,557.36", "3455736".repeat(3)))).toThrow(ImportError);
  });
  it("does not use a valid statement to mask a failed ledger", async () => {
    const res = await handleClearReconMcpPost(new Request("https://clearrecon.test/mcp", {
      method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "reconcile_vendor_statement", arguments: { statementCsv: sia, ledgerCsv: hmrc.split("\n")[0] } } }),
    }), {} as Env, () => {});
    expect(res.body).toMatchObject({ error: { code: -32602, data: { repairHint: { recommendedAction: expect.any(String) } } } });
  });
});

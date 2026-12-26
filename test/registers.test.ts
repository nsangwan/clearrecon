import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { parseLedgerCsv, parseStatementCsv } from "../src/engine/parsers";

const fixture = (name: string) => readFileSync(new URL(`./fixtures/registers/${name}`, import.meta.url), "utf8");

it.each([
  ["estates", 8, -26420838, "1737952", "2016-12-28"],
  ["home", 10, -500000, "2012379", "2022-03-17"],
  ["chicago", 15, -1326029, "Multiple", "2022-03-02"],
  ["ca", 2, -829601, "417548", "2022-06-23"],
] as const)("imports %s as signed disbursements", (name, count, total, reference, date) => {
  const csv = fixture(name + ".csv");
  for (const { lines } of [parseLedgerCsv(csv), parseStatementCsv(csv)]) {
    expect(lines).toHaveLength(count);
    expect(lines[0]).toMatchObject({ date, reference, currency: "USD", type: "PAYMENT" });
    expect(lines.reduce((sum, line) => sum + line.payableDeltaCents, 0)).toBe(total);
    if (name === "ca") expect(lines[1]).toMatchObject({ reference, payableDeltaCents: 43 });
    if (name === "chicago") expect(lines[6].reference).toBe("PV01210100210");
  }
});

it("finds no ledger transactions in unrelated HTML", () => {
  expect(parseLedgerCsv(fixture("negative.txt")).lines).toHaveLength(0);
});

it("imports West Hollywood check register rows with single-digit M/D/YYYY and MM-DD-YYYY dates", () => {
  const csv = [
    '"demand","check","check_date","check_status","vendor_code","vendor_name","invoice_date","invoice_number","invoice_description","category","invoice_amount","discount","retainage","use_tax","amount_paid","po_num","credit_card_vendor_num","credit_card_vendor_name"',
    '"894","412428","9/16/2021","Issued","302024","AMERICAN FAMILY LIFE INSURANCE","9/1/2021","242038","SEP21/AFLAC ACCT B8206","Payroll Liabilities","-0.38","0","0","0","-0.38",,,',
    '"899","413966","12/2/2021","Issued","302024","AMERICAN FAMILY LIFE INSURANCE","11/1/2021","26572","NOV21/AFLAC ACCT B8206","Payroll Liabilities","287.81","0","0","0","287.81",,,',
    '"910","417548","06-23-2022","Issued","302024","AMERICAN FAMILY LIFE INSURANCE","06-01-2022","710737","JUN22/AFLAC ACCT B8206","Payroll Liabilities","8296.44","0","0","0","8296.44",,,',
  ].join("\n");
  const parsed = parseLedgerCsv(csv);
  expect(parsed.lines).toHaveLength(3);
  expect(parsed.lines[0]).toMatchObject({ date: "2021-09-16", reference: "412428", payableDeltaCents: 38, type: "PAYMENT" });
  expect(parsed.lines[1]).toMatchObject({ date: "2021-12-02", reference: "413966", payableDeltaCents: -28781, type: "PAYMENT" });
  expect(parsed.lines[2]).toMatchObject({ date: "2022-06-23", reference: "417548", payableDeltaCents: -829644, type: "PAYMENT" });
});

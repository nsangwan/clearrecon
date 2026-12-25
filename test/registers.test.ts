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

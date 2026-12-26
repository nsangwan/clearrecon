import { strToU8, zipSync } from "fflate";
import { formatPlainDecimal } from "./money";
import type { AuditEvent, ReconciliationResult } from "./types";

function stripInvalidXmlChars(input: string): string {
  // Remove XML 1.0 illegal control chars except \t (0x09), \n (0x0A), \r (0x0D)
  return input.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "");
}

function escapeXml(input: string): string {
  return stripInvalidXmlChars(input)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function quoteSheetName(name: string): string {
  return `'${name.replace(/'/g, "''")}'`;
}

function colLetter(colIndexZeroBased: number): string {
  let n = colIndexZeroBased + 1;
  let s = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    s = String.fromCharCode(65 + rem) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

type CellSpec =
  | { kind: "str"; value: string; style?: number }
  | { kind: "num"; value: number; style?: number }
  | { kind: "formula"; formula: string; cached: number; style?: number };

function centsToDecimal(cents: number): number {
  return Number.parseFloat(formatPlainDecimal(cents));
}

function renderCellXml(rowNum: number, colIdx: number, cell: CellSpec): string {
  const ref = `${colLetter(colIdx)}${rowNum}`;
  const styleAttr = cell.style !== undefined ? ` s="${cell.style}"` : "";
  if (cell.kind === "str") {
    const text = escapeXml(cell.value);
    const spaceAttr = /^\s|\s$/.test(cell.value) ? ' xml:space="preserve"' : "";
    return `<c r="${ref}" t="inlineStr"${styleAttr}><is><t${spaceAttr}>${text}</t></is></c>`;
  }
  if (cell.kind === "num") {
    return `<c r="${ref}"${styleAttr}><v>${cell.value}</v></c>`;
  }
  const cleanFormula = cell.formula.replace(/^=/, "");
  return `<c r="${ref}"${styleAttr}><f>${escapeXml(cleanFormula)}</f><v>${cell.cached}</v></c>`;
}

function buildWorksheetXml(rows: CellSpec[][], colWidths: number[]): string {
  const colsXml = colWidths
    .map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`)
    .join("");
  const rowsXml = rows
    .map((cells, rIdx) => {
      const rowNum = rIdx + 1;
      const cellsXml = cells.map((c, cIdx) => renderCellXml(rowNum, cIdx, c)).join("");
      return `<row r="${rowNum}">${cellsXml}</row>`;
    })
    .join("");

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
    `<cols>${colsXml}</cols>` +
    `<sheetData>${rowsXml}</sheetData>` +
    `</worksheet>`;
}

// Style indices:
// 0 = normal
// 1 = bold title
// 2 = table header (bold + light fill)
// 3 = currency / 2-decimal number (#,##0.00;(#,##0.00);"0.00")
// 4 = bold currency total
const STYLES_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <numFmts count="1">
    <numFmt numFmtId="164" formatCode="#,##0.00;(#,##0.00);&quot;0.00&quot;"/>
  </numFmts>
  <fonts count="2">
    <font><sz val="11"/><name val="Calibri"/></font>
    <font><b/><sz val="11"/><name val="Calibri"/></font>
  </fonts>
  <fills count="3">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFEFE9DC"/></patternFill></fill>
  </fills>
  <borders count="1">
    <border><left/><right/><top/><bottom/><diagonal/></border>
  </borders>
  <cellStyleXfs count="1">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>
  </cellStyleXfs>
  <cellXfs count="5">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0"/>
    <xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
    <xf numFmtId="164" fontId="1" fillId="2" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1"/>
  </cellXfs>
</styleSheet>`;

export interface WorkpaperOptions {
  revision?: number;
  auditEvents?: AuditEvent[];
}

/**
 * Builds a formula-live, 4-tab OOXML .xlsx Month-End AP Reconciliation Tie-Out Workpaper:
 * 1. Tie-Out Summary (cross-sheet formulas referencing Exceptions & Matched + Sign-Off block)
 * 2. Exceptions (active & excluded unmatched items with SUM footer)
 * 3. Matched (matched groups with per-row ROUND(D-E,2) variance formulas & SUM totals)
 * 4. Audit Trail (append-only audit events & applied vendor rule)
 */
export function buildReconciliationWorkpaperXlsx(
  result: ReconciliationResult,
  options: WorkpaperOptions = {}
): Uint8Array {
  const revision = options.revision ?? 1;
  const auditEvents = options.auditEvents ?? [];
  const bp = result.balanceProof;

  // Sheet names (canonical constants shared across workbook & formulas)
  const S_SUMMARY = "Tie-Out Summary";
  const S_EXCEPTIONS = "Exceptions";
  const S_MATCHED = "Matched";
  const S_AUDIT = "Audit Trail";

  // =========================================================================
  // SHEET 2: Exceptions (Row 1 = header, Rows 2..excLastDataRow = items, Row excLastDataRow+1 = Total)
  // =========================================================================
  const excRows: CellSpec[][] = [
    [
      { kind: "str", value: "Line ID", style: 2 },
      { kind: "str", value: "Reference", style: 2 },
      { kind: "str", value: "Status", style: 2 },
      { kind: "str", value: "Category", style: 2 },
      { kind: "str", value: "Date", style: 2 },
      { kind: "str", value: "Side", style: 2 },
      { kind: "str", value: "Line Amount", style: 2 },
      { kind: "str", value: "Signed Gap Contribution", style: 2 },
      { kind: "str", value: "Recommended Action", style: 2 },
    ],
  ];

  for (const item of result.unmatched) {
    const status = item.excludedByOverride
      ? "Excluded"
      : item.withinCutoffRule
        ? "Active"
        : "Active";
    excRows.push([
      { kind: "str", value: item.line.id },
      { kind: "str", value: item.line.reference },
      { kind: "str", value: status },
      { kind: "str", value: item.kind },
      { kind: "str", value: item.line.date },
      { kind: "str", value: item.side },
      { kind: "num", value: centsToDecimal(item.line.amountCents), style: 3 },
      { kind: "num", value: centsToDecimal(item.gapContributionCents), style: 3 },
      { kind: "str", value: item.excludedByOverride ? `[${item.excludedByOverride.reason}] ${item.excludedByOverride.note}` : item.recommendedAction },
    ]);
  }

  const excDataCount = result.unmatched.length;
  const excLastDataRow = excDataCount > 0 ? 1 + excDataCount : 1;
  const totalExcGapCents = result.unmatched.reduce((acc, u) => acc + u.gapContributionCents, 0);

  if (excDataCount > 0) {
    excRows.push([
      { kind: "str", value: "TOTAL", style: 2 },
      { kind: "str", value: `${excDataCount} item(s)`, style: 2 },
      { kind: "str", value: "", style: 2 },
      { kind: "str", value: "", style: 2 },
      { kind: "str", value: "", style: 2 },
      { kind: "str", value: "", style: 2 },
      { kind: "str", value: "", style: 2 },
      {
        kind: "formula",
        formula: `ROUND(SUM(H2:H${excLastDataRow}),2)`,
        cached: centsToDecimal(totalExcGapCents),
        style: 4,
      },
      { kind: "str", value: "", style: 2 },
    ]);
  } else {
    excRows.push([
      { kind: "str", value: "NONE", style: 0 },
      { kind: "str", value: "Zero unmatched items", style: 0 },
      { kind: "str", value: "Active", style: 0 },
      { kind: "str", value: "", style: 0 },
      { kind: "str", value: "", style: 0 },
      { kind: "str", value: "", style: 0 },
      { kind: "num", value: 0, style: 3 },
      { kind: "num", value: 0, style: 3 },
      { kind: "str", value: "All statement and ledger lines matched cleanly.", style: 0 },
    ]);
  }

  // =========================================================================
  // SHEET 3: Matched (Row 1 = header, Rows 2..matLastDataRow = groups, next row = Total)
  // =========================================================================
  const matRows: CellSpec[][] = [
    [
      { kind: "str", value: "Match Key", style: 2 },
      { kind: "str", value: "Statement Ref(s)", style: 2 },
      { kind: "str", value: "Ledger Ref(s)", style: 2 },
      { kind: "str", value: "Statement Net", style: 2 },
      { kind: "str", value: "Ledger Net", style: 2 },
      { kind: "str", value: "Variance", style: 2 },
      { kind: "str", value: "Pass / Status", style: 2 },
      { kind: "str", value: "Approved GL Account", style: 2 },
      { kind: "str", value: "Audit Explanation", style: 2 },
    ],
  ];

  result.matches.forEach((m, idx) => {
    const rowNum = idx + 2;
    const sRefs = m.statementLines.map((s) => s.reference).join(", ") || "—";
    const lRefs = m.ledgerLines.map((l) => l.reference).join(", ") || "—";
    const acct = m.approvedByOverride?.account || m.autoResolvedByRule?.account || "";
    const status = m.approvedByOverride
      ? `${m.pass} (Approved)`
      : m.autoResolvedByRule
        ? `${m.pass} (${m.autoResolvedByRule.action})`
        : m.pass;
    matRows.push([
      { kind: "str", value: m.matchKey },
      { kind: "str", value: sRefs },
      { kind: "str", value: lRefs },
      { kind: "num", value: centsToDecimal(m.statementNetCents), style: 3 },
      { kind: "num", value: centsToDecimal(m.ledgerNetCents), style: 3 },
      {
        kind: "formula",
        formula: `ROUND(D${rowNum}-E${rowNum},2)`,
        cached: centsToDecimal(m.varianceCents),
        style: 3,
      },
      { kind: "str", value: status },
      { kind: "str", value: acct },
      { kind: "str", value: m.explanation },
    ]);
  });

  const matDataCount = result.matches.length;
  const matLastDataRow = matDataCount > 0 ? 1 + matDataCount : 1;
  const totalStmtNetCents = result.matches.reduce((acc, m) => acc + m.statementNetCents, 0);
  const totalLedNetCents = result.matches.reduce((acc, m) => acc + m.ledgerNetCents, 0);

  if (matDataCount > 0) {
    matRows.push([
      { kind: "str", value: "TOTAL", style: 2 },
      { kind: "str", value: `${matDataCount} match group(s)`, style: 2 },
      { kind: "str", value: "", style: 2 },
      {
        kind: "formula",
        formula: `ROUND(SUM(D2:D${matLastDataRow}),2)`,
        cached: centsToDecimal(totalStmtNetCents),
        style: 4,
      },
      {
        kind: "formula",
        formula: `ROUND(SUM(E2:E${matLastDataRow}),2)`,
        cached: centsToDecimal(totalLedNetCents),
        style: 4,
      },
      {
        kind: "formula",
        formula: `ROUND(SUM(F2:F${matLastDataRow}),2)`,
        cached: centsToDecimal(bp.amountVariancesCents),
        style: 4,
      },
      { kind: "str", value: "", style: 2 },
      { kind: "str", value: "", style: 2 },
      { kind: "str", value: "", style: 2 },
    ]);
  }

  // =========================================================================
  // SHEET 1: Tie-Out Summary (Exact row contract for cross-sheet formulas)
  // Row 1: Title
  // Row 2: Supplier
  // Row 3: Cutoff Date & Provenance
  // Row 4: Currency & Revision
  // Row 5: Source Verification Status
  // Row 6: Statement Closing Balance (B6)
  // Row 7: AP Ledger Closing Balance (B7)
  // Row 8: Net Balance Gap = ROUND(B6-B7,2) (B8)
  // Row 9: Opening Balance Difference (B9)
  // Row 10: Matched Line Variances = SUM('Matched'!$F$2:$F$<N>) (B10)
  // Row 11: Active Unmatched Exceptions = SUMIF('Exceptions'!$C$2:$C$<M>,"Active",'Exceptions'!$H$2:$H$<M>) (B11)
  // Row 12: Excluded / Disputed Items = SUMIF('Exceptions'!$C$2:$C$<M>,"Excluded",'Exceptions'!$H$2:$H$<M>) (B12)
  // Row 13: Total Explained Gap = ROUND(SUM(B9:B12),2) (B13)
  // Row 14: Unexplained Difference = ROUND(B8-B13,2) (B14)
  // Row 15: Blank
  // Row 16-20: Reviewer Sign-Off Block (blank for human completion)
  // =========================================================================
  const openingGapCents = bp.statementOpeningCents - bp.ledgerOpeningCents;
  const activeUnmatchedGapCents = result.unmatched
    .filter((u) => !u.excludedByOverride)
    .reduce((acc, u) => acc + u.gapContributionCents, 0);
  const excludedGapCents = bp.excludedItemsCents;

  const matchedVarFormula =
    matDataCount > 0 ? `ROUND(SUM(${quoteSheetName(S_MATCHED)}!$F$2:$F$${matLastDataRow}),2)` : "0";
  const activeExcFormula =
    excDataCount > 0
      ? `ROUND(SUMIF(${quoteSheetName(S_EXCEPTIONS)}!$C$2:$C$${excLastDataRow},"Active",${quoteSheetName(S_EXCEPTIONS)}!$H$2:$H$${excLastDataRow}),2)`
      : "0";
  const excludedExcFormula =
    excDataCount > 0
      ? `ROUND(SUMIF(${quoteSheetName(S_EXCEPTIONS)}!$C$2:$C$${excLastDataRow},"Excluded",${quoteSheetName(S_EXCEPTIONS)}!$H$2:$H$${excLastDataRow}),2)`
      : "0";

  const srcStatus = result.sourceVerification?.status ?? "NO_SOURCE_CLOSING";
  const summaryRows: CellSpec[][] = [
    [
      { kind: "str", value: "ClearRecon Month-End AP Reconciliation Tie-Out Workpaper", style: 1 },
      { kind: "str", value: "", style: 1 },
      { kind: "str", value: "", style: 1 },
    ],
    [
      { kind: "str", value: "Supplier", style: 2 },
      { kind: "str", value: result.vendorName },
      { kind: "str", value: `ERP Format: ${result.detectedLedgerFormat}` },
    ],
    [
      { kind: "str", value: "Statement Cutoff Date", style: 2 },
      { kind: "str", value: result.statementCutoffDate },
      { kind: "str", value: `Cutoff Provenance: ${result.cutoffProvenance}` },
    ],
    [
      { kind: "str", value: "Currency / Revision", style: 2 },
      { kind: "str", value: `${result.currency} (Rev ${revision})` },
      { kind: "str", value: `Post-Cutoff Items Separated: ${result.postCutoffItems.length}` },
    ],
    [
      { kind: "str", value: "Source Verification", style: 2 },
      { kind: "str", value: srcStatus },
      { kind: "str", value: result.summary.readyForSignOff ? "Ready for Reviewer Sign-Off" : `Unresolved Exceptions: ${result.summary.unresolvedExceptionsCount}` },
    ],
    [
      { kind: "str", value: "Statement Closing Balance", style: 1 },
      { kind: "num", value: centsToDecimal(bp.statementClosingCents), style: 3 },
      { kind: "str", value: `Opening: ${formatPlainDecimal(bp.statementOpeningCents)}` },
    ],
    [
      { kind: "str", value: "AP Ledger Closing Balance", style: 1 },
      { kind: "num", value: centsToDecimal(bp.ledgerClosingCents), style: 3 },
      { kind: "str", value: `Opening: ${formatPlainDecimal(bp.ledgerOpeningCents)}` },
    ],
    [
      { kind: "str", value: "Net Balance Gap (Statement - Ledger)", style: 2 },
      { kind: "formula", formula: "ROUND(B6-B7,2)", cached: centsToDecimal(bp.targetGapCents), style: 4 },
      { kind: "str", value: "Target reconciling bridge" },
    ],
    [
      { kind: "str", value: "Opening Balance Difference" },
      { kind: "num", value: centsToDecimal(openingGapCents), style: 3 },
      { kind: "str", value: "Statement Opening - Ledger Opening" },
    ],
    [
      { kind: "str", value: "Matched Line Variances (from Matched tab)" },
      { kind: "formula", formula: matchedVarFormula, cached: centsToDecimal(bp.amountVariancesCents), style: 3 },
      { kind: "str", value: `${result.summary.approvedVariancesCount + result.summary.autoWrittenOffCount} posting-authorized` },
    ],
    [
      { kind: "str", value: "Active Unmatched Exceptions (from Exceptions tab)" },
      { kind: "formula", formula: activeExcFormula, cached: centsToDecimal(activeUnmatchedGapCents), style: 3 },
      { kind: "str", value: `${result.unmatched.filter((u) => !u.excludedByOverride).length} active exception(s)` },
    ],
    [
      { kind: "str", value: "Excluded / Disputed Items (from Exceptions tab)" },
      { kind: "formula", formula: excludedExcFormula, cached: centsToDecimal(excludedGapCents), style: 3 },
      { kind: "str", value: `${result.summary.excludedItemsCount} excluded/disputed item(s)` },
    ],
    [
      { kind: "str", value: "Total Explained Gap", style: 2 },
      { kind: "formula", formula: "ROUND(SUM(B9:B12),2)", cached: centsToDecimal(bp.explainedGapCents), style: 4 },
      { kind: "str", value: "Sum of bridge components" },
    ],
    [
      { kind: "str", value: "Unexplained Difference (Must Equal 0.00)", style: 2 },
      { kind: "formula", formula: "ROUND(B8-B13,2)", cached: centsToDecimal(bp.unexplainedDiffCents), style: 4 },
      { kind: "str", value: bp.isPennyExact ? "PENNY-EXACT TIE-OUT" : "INVESTIGATE DRIFT" },
    ],
    [
      { kind: "str", value: "" },
      { kind: "str", value: "" },
      { kind: "str", value: "" },
    ],
    [
      { kind: "str", value: "Audit Sign-Off Block (Complete Manually)", style: 2 },
      { kind: "str", value: "Entry", style: 2 },
      { kind: "str", value: "Notes", style: 2 },
    ],
    [
      { kind: "str", value: "Prepared By" },
      { kind: "str", value: "" },
      { kind: "str", value: "AP Accountant / Preparer" },
    ],
    [
      { kind: "str", value: "Reviewed By" },
      { kind: "str", value: "" },
      { kind: "str", value: "Controller / Manager" },
    ],
    [
      { kind: "str", value: "Sign-Off Date" },
      { kind: "str", value: "" },
      { kind: "str", value: "YYYY-MM-DD" },
    ],
    [
      { kind: "str", value: "Sign-Off Status" },
      { kind: "str", value: "PENDING REVIEW" },
      { kind: "str", value: "Never auto-signed by software" },
    ],
  ];

  // =========================================================================
  // SHEET 4: Audit Trail (Append-Only Events + Applied Vendor Rule)
  // =========================================================================
  const auditRows: CellSpec[][] = [
    [
      { kind: "str", value: "Event ID", style: 2 },
      { kind: "str", value: "Revision", style: 2 },
      { kind: "str", value: "Timestamp (UTC)", style: 2 },
      { kind: "str", value: "Actor", style: 2 },
      { kind: "str", value: "Channel", style: 2 },
      { kind: "str", value: "Action", style: 2 },
      { kind: "str", value: "Affected Line IDs", style: 2 },
      { kind: "str", value: "GL Account", style: 2 },
      { kind: "str", value: "Note / Reversal Link", style: 2 },
    ],
  ];

  if (result.appliedRule) {
    auditRows.push([
      { kind: "str", value: `rule:${result.appliedRule.id}` },
      { kind: "num", value: revision },
      { kind: "str", value: result.appliedRule.updatedAt },
      { kind: "str", value: "workspace-policy" },
      { kind: "str", value: "SYSTEM" },
      { kind: "str", value: "APPLIED_VENDOR_RULE" },
      { kind: "str", value: result.appliedRule.vendorName },
      { kind: "str", value: result.appliedRule.writeOffAccount },
      {
        kind: "str",
        value: `Max write-off ${formatPlainDecimal(result.appliedRule.maxWriteOffCents)}, cutoff ${result.appliedRule.cutoffIgnoreDays}d, FX ${(result.appliedRule.fxToleranceBps / 100).toFixed(2)}%`,
      },
    ]);
  }

  for (const ev of auditEvents) {
    auditRows.push([
      { kind: "str", value: ev.id },
      { kind: "num", value: ev.revision },
      { kind: "str", value: ev.createdAt },
      { kind: "str", value: ev.actor },
      { kind: "str", value: ev.channel },
      { kind: "str", value: ev.action },
      { kind: "str", value: ev.affectedLineIds.join(", ") },
      { kind: "str", value: ev.account || "" },
      { kind: "str", value: ev.reversedEventId ? `${ev.note} (Reverses ${ev.reversedEventId})` : ev.note },
    ]);
  }

  if (auditRows.length === 1) {
    auditRows.push([
      { kind: "str", value: "init" },
      { kind: "num", value: revision },
      { kind: "str", value: new Date().toISOString() },
      { kind: "str", value: "system" },
      { kind: "str", value: "SYSTEM" },
      { kind: "str", value: "RECONCILIATION_CREATED" },
      { kind: "str", value: "" },
      { kind: "str", value: "" },
      { kind: "str", value: "Initial automated reconciliation run; no manual overrides applied." },
    ]);
  }

  // Assemble OOXML package
  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/worksheets/sheet3.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/worksheets/sheet4.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
</Types>`;

  const rootRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;

  const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="${escapeXml(S_SUMMARY)}" sheetId="1" r:id="rId1"/>
    <sheet name="${escapeXml(S_EXCEPTIONS)}" sheetId="2" r:id="rId2"/>
    <sheet name="${escapeXml(S_MATCHED)}" sheetId="3" r:id="rId3"/>
    <sheet name="${escapeXml(S_AUDIT)}" sheetId="4" r:id="rId4"/>
  </sheets>
  <calcPr calcId="191029" fullCalcOnLoad="1"/>
</workbook>`;

  const workbookRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet3.xml"/>
  <Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet4.xml"/>
  <Relationship Id="rId5" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;

  const sheet1Xml = buildWorksheetXml(summaryRows, [44, 24, 42]);
  const sheet2Xml = buildWorksheetXml(excRows, [18, 22, 12, 26, 14, 12, 16, 22, 54]);
  const sheet3Xml = buildWorksheetXml(matRows, [28, 22, 22, 16, 16, 14, 26, 20, 52]);
  const sheet4Xml = buildWorksheetXml(auditRows, [20, 10, 24, 18, 18, 22, 28, 20, 48]);

  return zipSync({
    "[Content_Types].xml": strToU8(contentTypesXml),
    "_rels/.rels": strToU8(rootRelsXml),
    "xl/workbook.xml": strToU8(workbookXml),
    "xl/_rels/workbook.xml.rels": strToU8(workbookRelsXml),
    "xl/styles.xml": strToU8(STYLES_XML),
    "xl/worksheets/sheet1.xml": strToU8(sheet1Xml),
    "xl/worksheets/sheet2.xml": strToU8(sheet2Xml),
    "xl/worksheets/sheet3.xml": strToU8(sheet3Xml),
    "xl/worksheets/sheet4.xml": strToU8(sheet4Xml),
  });
}

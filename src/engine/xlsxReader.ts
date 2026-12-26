import { strFromU8, unzipSync } from "fflate";
import { ImportError } from "./imports";

const MAX_COMPRESSED_BYTES = 2 * 1024 * 1024; // 2 MB
const MAX_DECOMPRESSED_BYTES = 10 * 1024 * 1024; // 10 MB
const MAX_ARCHIVE_ENTRIES = 200;
const MAX_DATA_ROWS = 10_000;

export interface ParsedXlsxResult {
  sheetName: string;
  availableSheets: string[];
  rows: string[][];
  csvText: string;
  warnings: string[];
}

function decodeXmlEntities(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number.parseInt(n, 10)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(Number.parseInt(h, 16)))
    .replace(/&amp;/g, "&");
}

function colRefToIndex(colLetters: string): number {
  let idx = 0;
  for (let i = 0; i < colLetters.length; i++) {
    idx = idx * 26 + (colLetters.charCodeAt(i) - 64);
  }
  return idx - 1;
}

/**
 * Converts Excel serial date to YYYY-MM-DD, handling both 1900 (with Excel's fictitious
 * Feb 29, 1900 serial 60 leap-year bug) and 1904 date systems.
 */
export function excelSerialToIsoDate(serial: number, date1904 = false): string | null {
  if (!Number.isFinite(serial) || serial < 1 || serial > 2958465) return null;
  const wholeDays = Math.floor(serial);
  let epochUtc: number;
  let adjustedDays = wholeDays;
  if (date1904) {
    epochUtc = Date.UTC(1904, 0, 1);
  } else {
    // 1900 system: serial 1 = 1900-01-01; serial 60 is the nonexistent 1900-02-29
    if (wholeDays === 60) return null;
    epochUtc = Date.UTC(1899, 11, 31);
    if (wholeDays > 60) adjustedDays = wholeDays - 1;
  }
  const dt = new Date(epochUtc + adjustedDays * 86_400_000);
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const d = String(dt.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function isBuiltInDateFormat(numFmtId: number): boolean {
  return (numFmtId >= 14 && numFmtId <= 22) || (numFmtId >= 45 && numFmtId <= 47);
}

function parseDateStyleIndices(stylesXml: string): Set<number> {
  const dateStyleIndices = new Set<number>();
  if (!stylesXml) return dateStyleIndices;

  const customDateFmtIds = new Set<number>();
  const numFmtRe = /<numFmt\b[^>]*\bnumFmtId="(\d+)"[^>]*\bformatCode="([^"]*)"/g;
  let m: RegExpExecArray | null;
  while ((m = numFmtRe.exec(stylesXml)) !== null) {
    const id = Number.parseInt(m[1], 10);
    const code = decodeXmlEntities(m[2]).replace(/"[^"]*"/g, "").toLowerCase();
    if (/[ymd]/.test(code) && !/\[h\]/.test(code)) {
      customDateFmtIds.add(id);
    }
  }

  const cellXfsMatch = stylesXml.match(/<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/);
  if (!cellXfsMatch) return dateStyleIndices;
  const xfRe = /<xf\b([^>]*)\/?>/g;
  let idx = 0;
  while ((m = xfRe.exec(cellXfsMatch[1])) !== null) {
    const numFmtMatch = m[1].match(/\bnumFmtId="(\d+)"/);
    if (numFmtMatch) {
      const fmtId = Number.parseInt(numFmtMatch[1], 10);
      if (isBuiltInDateFormat(fmtId) || customDateFmtIds.has(fmtId)) {
        dateStyleIndices.add(idx);
      }
    }
    idx++;
  }
  return dateStyleIndices;
}

function parseSharedStrings(xml: string): string[] {
  if (!xml) return [];
  const out: string[] = [];
  const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
  let m: RegExpExecArray | null;
  while ((m = siRe.exec(xml)) !== null) {
    const inner = m[1];
    const parts: string[] = [];
    const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
    let tm: RegExpExecArray | null;
    while ((tm = tRe.exec(inner)) !== null) {
      parts.push(decodeXmlEntities(tm[1]));
    }
    out.push(parts.join(""));
  }
  return out;
}

function escapeCsvCell(val: string): string {
  if (/[",\n\r]/.test(val)) {
    return `"${val.replace(/"/g, '""')}"`;
  }
  return val;
}

/**
 * Bounded, pure-TypeScript OOXML .xlsx reader safe for Cloudflare Workers and browsers.
 */
export function parseXlsxBuffer(
  buffer: Uint8Array,
  options?: { sheetIndex?: number; sheetName?: string }
): ParsedXlsxResult {
  if (buffer.byteLength === 0) {
    throw new ImportError("Uploaded Excel file is empty.");
  }
  if (buffer.byteLength > MAX_COMPRESSED_BYTES) {
    throw new ImportError("Excel file exceeds the 2 MB upload limit.");
  }
  // Check ZIP magic bytes (PK\x03\x04) vs OLE2 encrypted/legacy .xls (\xD0\xCF\x11\xE0)
  if (buffer[0] === 0xd0 && buffer[1] === 0xcf) {
    throw new ImportError("Encrypted or legacy binary .xls workbooks are not supported. Save as unencrypted .xlsx or UTF-8 CSV.");
  }
  if (buffer[0] !== 0x50 || buffer[1] !== 0x4b) {
    throw new ImportError("File is not a valid .xlsx workbook.");
  }

  let archive: Record<string, Uint8Array>;
  try {
    let totalDecompressed = 0;
    let entryCount = 0;
    archive = unzipSync(buffer, {
      filter(file) {
        entryCount++;
        if (entryCount > MAX_ARCHIVE_ENTRIES) {
          throw new ImportError("Excel workbook contains too many archive entries.");
        }
        totalDecompressed += file.originalSize;
        if (totalDecompressed > MAX_DECOMPRESSED_BYTES) {
          throw new ImportError("Excel workbook exceeds the 10 MB decompressed size limit.");
        }
        return true;
      },
    });
  } catch (err) {
    if (err instanceof ImportError) throw err;
    throw new ImportError("Could not read .xlsx archive. Ensure the workbook is unencrypted and not corrupted.");
  }

  if (archive["EncryptedPackage"] || archive["EncryptionInfo"]) {
    throw new ImportError("Encrypted Excel workbooks are not supported. Remove password protection and re-upload.");
  }

  const workbookXmlBytes = archive["xl/workbook.xml"];
  const relsXmlBytes = archive["xl/_rels/workbook.xml.rels"];
  if (!workbookXmlBytes || !relsXmlBytes) {
    throw new ImportError("Invalid .xlsx structure: missing workbook.xml or relationships.");
  }

  const workbookXml = strFromU8(workbookXmlBytes);
  const relsXml = strFromU8(relsXmlBytes);
  const date1904 = /<workbookPr\b[^>]*\bdate1904="(?:1|true)"/i.test(workbookXml);

  // Map r:id -> Target
  const relMap = new Map<string, string>();
  const relRe = /<Relationship\b[^>]*\bId="([^"]+)"[^>]*\bTarget="([^"]+)"/g;
  let rm: RegExpExecArray | null;
  while ((rm = relRe.exec(relsXml)) !== null) {
    const target = rm[2].replace(/^\/+/, "");
    relMap.set(rm[1], target.startsWith("xl/") ? target : `xl/${target}`);
  }

  const sheets: Array<{ name: string; path: string; hidden: boolean }> = [];
  const sheetRe = /<sheet\b([^>]*)\/?>/g;
  let sm: RegExpExecArray | null;
  while ((sm = sheetRe.exec(workbookXml)) !== null) {
    const attrs = sm[1];
    const nameMatch = attrs.match(/\bname="([^"]+)"/);
    const ridMatch = attrs.match(/\br:id="([^"]+)"/);
    const stateMatch = attrs.match(/\bstate="([^"]+)"/);
    if (nameMatch && ridMatch) {
      const targetPath = relMap.get(ridMatch[1]);
      if (targetPath && archive[targetPath]) {
        sheets.push({
          name: decodeXmlEntities(nameMatch[1]),
          path: targetPath,
          hidden: stateMatch?.[1] === "hidden" || stateMatch?.[1] === "veryHidden",
        });
      }
    }
  }

  if (sheets.length === 0) {
    throw new ImportError("No readable worksheets found in Excel workbook.");
  }

  const sharedStrings = archive["xl/sharedStrings.xml"]
    ? parseSharedStrings(strFromU8(archive["xl/sharedStrings.xml"]))
    : [];
  const dateStyles = archive["xl/styles.xml"]
    ? parseDateStyleIndices(strFromU8(archive["xl/styles.xml"]))
    : new Set<number>();

  const parseSheetRows = (sheetXml: string): { rows: string[][]; uncachedFormulaCount: number } => {
    const rows: string[][] = [];
    let uncachedFormulaCount = 0;
    const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
    let rowMatch: RegExpExecArray | null;
    while ((rowMatch = rowRe.exec(sheetXml)) !== null) {
      if (rows.length >= MAX_DATA_ROWS + 5) {
        throw new ImportError("Split the Excel sheet into at most 10,000 transactions per request.");
      }
      const rowBody = rowMatch[1];
      const cells: string[] = [];
      let fallbackCol = 0;
      const cellRe = /<c\b([^>]*?)\/>|<c\b([^>]*?)>([\s\S]*?)<\/c>/g;
      let cellMatch: RegExpExecArray | null;
      while ((cellMatch = cellRe.exec(rowBody)) !== null) {
        const isSelfClosing = cellMatch[1] !== undefined;
        const attrs = isSelfClosing ? cellMatch[1] : cellMatch[2];
        const inner = isSelfClosing ? "" : (cellMatch[3] || "");
        const refMatch = attrs.match(/\br="([A-Z]+)\d+"/i);
        const colIdx = refMatch ? colRefToIndex(refMatch[1].toUpperCase()) : fallbackCol;
        fallbackCol = colIdx + 1;
        if (colIdx > 511) continue;

        const typeMatch = attrs.match(/\bt="([^"]+)"/);
        const styleMatch = attrs.match(/\bs="(\d+)"/);
        const cellType = typeMatch ? typeMatch[1] : "";
        const styleIdx = styleMatch ? Number.parseInt(styleMatch[1], 10) : -1;

        const hasFormula = /<f(?:\s|>)/.test(inner);
        const vMatch = inner.match(/<v\b[^>]*>([\s\S]*?)<\/v>/);

        let value = "";
        if (isSelfClosing) {
          value = "";
        } else if (cellType === "inlineStr") {
          const parts: string[] = [];
          const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
          let tm: RegExpExecArray | null;
          while ((tm = tRe.exec(inner)) !== null) parts.push(decodeXmlEntities(tm[1]));
          value = parts.join("");
        } else if (cellType === "s") {
          const idx = vMatch ? Number.parseInt(vMatch[1], 10) : -1;
          value = idx >= 0 && idx < sharedStrings.length ? sharedStrings[idx] : "";
        } else if (cellType === "e") {
          if (hasFormula) uncachedFormulaCount++;
          value = vMatch ? decodeXmlEntities(vMatch[1]) : "";
        } else if (cellType === "str") {
          if (hasFormula && (!vMatch || vMatch[1].trim() === "")) uncachedFormulaCount++;
          value = vMatch ? decodeXmlEntities(vMatch[1]) : "";
        } else if (cellType === "b") {
          value = vMatch?.[1] === "1" ? "TRUE" : "FALSE";
        } else {
          if (hasFormula && (!vMatch || vMatch[1].trim() === "" || !Number.isFinite(Number(vMatch[1].trim())))) {
            uncachedFormulaCount++;
            value = "";
          } else if (vMatch) {
            const rawNum = vMatch[1].trim();
            if (styleIdx >= 0 && dateStyles.has(styleIdx) && /^-?\d+(?:\.\d+)?$/.test(rawNum)) {
              const iso = excelSerialToIsoDate(Number.parseFloat(rawNum), date1904);
              value = iso ?? rawNum;
            } else {
              value = rawNum;
            }
          }
        }

        while (cells.length <= colIdx) cells.push("");
        cells[colIdx] = value.trim();
      }
      if (cells.some((c) => c !== "")) {
        rows.push(cells);
      }
    }
    return { rows, uncachedFormulaCount };
  };

  // Pick requested sheet or first visible sheet with >= 2 rows
  let chosen = sheets[0];
  if (options?.sheetName) {
    const found = sheets.find((s) => s.name.toLowerCase() === options.sheetName!.toLowerCase());
    if (found) chosen = found;
  } else if (typeof options?.sheetIndex === "number" && sheets[options.sheetIndex]) {
    chosen = sheets[options.sheetIndex];
  } else {
    const visibleSheets = sheets.filter((s) => !s.hidden);
    const candidates = visibleSheets.length > 0 ? visibleSheets : sheets;
    chosen = candidates[0];
    for (const cand of candidates) {
      const probe = parseSheetRows(strFromU8(archive[cand.path]));
      if (probe.rows.length >= 2 && probe.rows.some((r) => r.length >= 2)) {
        chosen = cand;
        break;
      }
    }
  }

  const parsed = parseSheetRows(strFromU8(archive[chosen.path]));
  if (parsed.uncachedFormulaCount > 0) {
    throw new ImportError(
      `Excel sheet "${chosen.name}" contains ${parsed.uncachedFormulaCount} formula cell(s) without cached values. Open and re-save the workbook in Excel/Google Sheets or export as CSV before importing.`
    );
  }

  // Normalize column count so CSV rows are rectangular
  const maxCols = parsed.rows.reduce((m, r) => Math.max(m, r.length), 0);
  const normalizedRows = parsed.rows.map((r) => {
    const out = r.slice();
    while (out.length < maxCols) out.push("");
    return out;
  });

  const warnings: string[] = [];
  if (sheets.length > 1) {
    warnings.push(`Imported worksheet "${chosen.name}" (${sheets.length} sheets found: ${sheets.map((s) => s.name).join(", ")}).`);
  }

  const csvText = normalizedRows.map((r) => r.map(escapeCsvCell).join(",")).join("\n");
  return {
    sheetName: chosen.name,
    availableSheets: sheets.map((s) => s.name),
    rows: normalizedRows,
    csvText,
    warnings,
  };
}

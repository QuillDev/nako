import { z } from "zod";

const literal = z.string().max(4000).refine(value => !/^\s*=/u.test(value));
export const cellValue = z.union([literal, z.number(), z.boolean(), z.strictObject({ formula: z.string().startsWith("=").min(2).max(4000) })]);

// Consume the whole expression. References stay in visible grids in this workbook;
// no named expressions, dynamic references, network functions or custom calls.
const functions = new Set(`ABS AND AVERAGE AVERAGEIF AVERAGEIFS CEILING CHOOSE COLUMN COLUMNS CONCATENATE COUNT COUNTA COUNTBLANK COUNTIF COUNTIFS
  CUMIPMT CUMPRINC DATE DATEDIF DATEVALUE DAY DAYS DAYS360 EDATE EFFECT EOMONTH EXACT EXP FILTER FLOOR FV HLOOKUP IF IFERROR IFNA IFS INDEX
  INT IPMT IRR ISBLANK ISERROR ISNA ISNUMBER ISTEXT LARGE LEFT LEN LN LOG MATCH MAX MAXIFS MEDIAN MID MIN MINIFS MIRR MOD MONTH MROUND
  NETWORKDAYS NOT NOW NPER NPV OR PERCENTILE PMT POWER PPMT PRODUCT PV RATE RIGHT ROUND ROUNDDOWN ROUNDUP ROW ROWS SIGN SMALL SORT SQRT
  SUBTOTAL SUM SUMIF SUMIFS SUMPRODUCT SWITCH TEXT TEXTJOIN TODAY TRANSPOSE TRIM UNIQUE VALUE VLOOKUP WEEKDAY WORKDAY XIRR XLOOKUP XMATCH
  XNPV YEAR YEARFRAC`.split(/\s+/));

function formulaValue(formula: string, titles: Set<string>) {
  const token = / +|"(?:[^"]|"")*"|([A-Z][A-Z0-9.]*) *\(|(?:('(?:[^']|'')+'|[A-Z_][A-Z0-9_]*)!)?\$?[A-Z]{1,3}(?:\$?[1-9]\d{0,6}(?::\$?[A-Z]{1,3}(?:\$?[1-9]\d{0,6})?)?|:\$?[A-Z]{1,3}(?:\$?[1-9]\d{0,6})?)|TRUE|FALSE|(?:\d+(?:\.\d*)?|\.\d+)(?:E[+-]?\d+)?|[()+*/^&=<>%,-]/iy;
  let operand = false;
  for (let i = 1; i < formula.length; i = token.lastIndex) {
    token.lastIndex = i;
    const part = token.exec(formula);
    if (!part) throw Error();
    const [text, fn, tab] = part;
    if (!text.trim()) continue;
    if (fn && !functions.has(fn.toUpperCase())) throw Error();
    if (tab && !titles.has(tab.startsWith("'") ? tab.slice(1, -1).replaceAll("''", "'") : tab)) throw Error();
    if (/^[+*/^&=<> ,-]$/.test(text)) operand = false;
    else if (text === ")" || text === "%") operand = true;
    else {
      if (operand) throw Error();
      operand = !text.endsWith("(");
    }
  }
  if (!operand) throw Error();
  return formula;
}

export function entered(value: z.infer<typeof cellValue>, titles: Set<string>) {
  if (typeof value === "number") return { numberValue: value };
  if (typeof value === "boolean") return { boolValue: value };
  if (typeof value === "object") return { formulaValue: formulaValue(value.formula, titles) };
  return { stringValue: value };
}

const index = z.int().nonnegative().optional();
const range = z.object({ sheetId: z.int(), startRowIndex: index, endRowIndex: index, startColumnIndex: index, endColumnIndex: index });
export const protection = z.object({
  range: range.optional(), namedRangeId: z.string().optional(), tableId: z.string().optional(), warningOnly: z.boolean().optional(),
  unprotectedRanges: z.array(range).optional(), requestingUserCanEdit: z.boolean().optional(), editors: z.object({ users: z.array(z.string()).optional() }).optional(),
});

export type Editor = { email: string; owner: boolean };
export function checkCell(rules: z.infer<typeof protection>[], sheetId: number, row: number, col: number, editor?: Editor) {
  function covers(area: z.infer<typeof range>) {
    if (area.sheetId !== sheetId) throw Error();
    return row >= (area.startRowIndex ?? 0) && row < (area.endRowIndex ?? Infinity) &&
      col >= (area.startColumnIndex ?? 0) && col < (area.endColumnIndex ?? Infinity);
  }
  for (const rule of rules) {
    if (rule.warningOnly) continue;
    if (!rule.range || rule.namedRangeId || rule.tableId) throw Error();
    if (!covers(rule.range) || rule.unprotectedRanges?.some(covers)) continue;
    // requestingUserCanEdit identifies the connected work login, not the person in chat.
    if (!editor || !rule.requestingUserCanEdit) throw Error();
    if (!editor.owner && !rule.editors?.users?.some(u => u.toLowerCase() === editor.email)) throw Error();
  }
}

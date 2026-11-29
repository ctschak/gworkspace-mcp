/**
 * Tier 2 — reads.
 *
 * Several ranges per call (one `batchGet`, one unit of quota), formulas as well
 * as values, and a hard cap that names the next range to fetch rather than
 * silently returning less than was asked for.
 */

import { z } from 'zod';
import { withRetry } from '../client.js';
import { parseA1, quoteSheetName, columnIndexToLetter } from '../a1.js';
import { renderGrid, DEFAULT_MAX_ROWS, DEFAULT_MAX_CHARS, type Grid, type CellValue } from '../render.js';
import { openSpreadsheet, baseArgs, json, type ToolResponse } from './common.js';

const VALUE_RENDER = {
  FORMATTED: 'FORMATTED_VALUE',
  UNFORMATTED: 'UNFORMATTED_VALUE',
  FORMULA: 'FORMULA',
} as const;

export const readSchema = {
  ...baseArgs,
  ranges: z
    .array(z.string())
    .min(1)
    .describe(
      'A1 ranges, e.g. ["Sheet1!A1:G100", "Summary!A:C"]. Several are fetched in one call. Use sheets_describe first to get each tab\'s used range rather than guessing A:ZZ.',
    ),
  valueRender: z
    .enum(['FORMATTED', 'UNFORMATTED', 'FORMULA'])
    .optional()
    .describe(
      'FORMATTED (default) returns cells as displayed; UNFORMATTED returns raw numbers; FORMULA returns the formula text, e.g. "=SUM(A1:A9)".',
    ),
  format: z
    .enum(['tsv', 'json'])
    .optional()
    .describe('Output encoding. TSV (default) is substantially cheaper than JSON for a grid.'),
  maxRows: z.number().int().positive().optional().describe(`Row cap per range. Default ${DEFAULT_MAX_ROWS}.`),
  maxChars: z
    .number()
    .int()
    .positive()
    .optional()
    .describe(`Character cap per range; whole rows are dropped, never partial ones. Default ${DEFAULT_MAX_CHARS}.`),
};

/**
 * The range to request next when a read was truncated: same columns, starting
 * at the first row that was not returned.
 */
function continuationRange(originalA1: string, rowsReturned: number): string | undefined {
  let parsed;
  try {
    parsed = parseA1(originalA1);
  } catch {
    return undefined;
  }
  const startRow = parsed.startRow ?? 1;
  const nextStart = startRow + rowsReturned;
  if (parsed.endRow !== undefined && nextStart > parsed.endRow) return undefined;

  const prefix = parsed.sheetName === undefined ? '' : `${quoteSheetName(parsed.sheetName)}!`;
  const startCol = parsed.startColumn === undefined ? '' : columnIndexToLetter(parsed.startColumn);
  const endCol = parsed.endColumn === undefined ? '' : columnIndexToLetter(parsed.endColumn);
  const endRow = parsed.endRow === undefined ? '' : String(parsed.endRow);
  return `${prefix}${startCol}${nextStart}:${endCol}${endRow}`;
}

export async function read(args: {
  spreadsheet: string;
  account?: string;
  ranges: string[];
  valueRender?: keyof typeof VALUE_RENDER;
  format?: 'tsv' | 'json';
  maxRows?: number;
  maxChars?: number;
}): Promise<ToolResponse> {
  const { sheets, account, spreadsheetId } = await openSpreadsheet(args);
  const valueRenderOption = VALUE_RENDER[args.valueRender ?? 'FORMATTED'];

  const response = await withRetry('values.batchGet', () =>
    sheets.spreadsheets.values.batchGet({
      spreadsheetId,
      ranges: args.ranges,
      valueRenderOption,
      dateTimeRenderOption: valueRenderOption === 'FORMATTED_VALUE' ? undefined : 'FORMATTED_STRING',
      majorDimension: 'ROWS',
    }),
  );

  const results = (response.data.valueRanges ?? []).map((valueRange, index) => {
    const requested = args.ranges[index] ?? '';
    const grid = (valueRange.values ?? []) as Grid;
    const rendered = renderGrid(grid, {
      ...(args.format !== undefined && { format: args.format }),
      ...(args.maxRows !== undefined && { maxRows: args.maxRows }),
      ...(args.maxChars !== undefined && { maxChars: args.maxChars }),
    });

    return {
      requestedRange: requested,
      resolvedRange: valueRange.range ?? requested,
      rowsReturned: rendered.rowsReturned,
      rowsAvailable: rendered.rowsAvailable,
      columns: rendered.columns,
      truncated: rendered.truncated,
      ...(rendered.truncated && {
        truncatedBy: rendered.truncatedBy,
        nextRange: continuationRange(valueRange.range ?? requested, rendered.rowsReturned),
      }),
      format: args.format ?? 'tsv',
      data: rendered.text,
    };
  });

  return json({ spreadsheetId, account, valueRender: valueRenderOption, ranges: results });
}

// ---------------------------------------------------------------------------
// Cell-level detail
// ---------------------------------------------------------------------------

export const inspectSchema = {
  ...baseArgs,
  range: z
    .string()
    .describe('A single A1 range, e.g. "Sheet1!B2:D10". Keep it small — this returns per-cell detail.'),
  include: z
    .array(z.enum(['formula', 'value', 'format', 'note', 'validation', 'hyperlink']))
    .optional()
    .describe('Which facets to return per cell. Default: formula, value, note, validation.'),
};

/**
 * Per-cell detail that `values.get` cannot express: notes, data validation
 * rules, effective formatting, hyperlinks. Deliberately range-limited, because
 * the payload per cell is large.
 */
export async function inspect(args: {
  spreadsheet: string;
  account?: string;
  range: string;
  include?: Array<'formula' | 'value' | 'format' | 'note' | 'validation' | 'hyperlink'>;
}): Promise<ToolResponse> {
  const { sheets, account, spreadsheetId } = await openSpreadsheet(args);
  const include = new Set(args.include ?? ['formula', 'value', 'note', 'validation']);

  const fields: string[] = ['sheets.data.startRow', 'sheets.data.startColumn'];
  const cellFields: string[] = [];
  if (include.has('formula')) cellFields.push('userEnteredValue');
  if (include.has('value')) cellFields.push('effectiveValue', 'formattedValue');
  if (include.has('format')) cellFields.push('effectiveFormat');
  if (include.has('note')) cellFields.push('note');
  if (include.has('validation')) cellFields.push('dataValidation');
  if (include.has('hyperlink')) cellFields.push('hyperlink');
  fields.push(`sheets.data.rowData.values(${cellFields.join(',')})`);

  const response = await withRetry('spreadsheets.get (inspect)', () =>
    sheets.spreadsheets.get({ spreadsheetId, ranges: [args.range], includeGridData: true, fields: fields.join(',') }),
  );

  const grid = response.data.sheets?.[0]?.data?.[0];
  const startRow = grid?.startRow ?? 0;
  const startColumn = grid?.startColumn ?? 0;

  const cells: Array<Record<string, unknown>> = [];
  for (const [rowOffset, row] of (grid?.rowData ?? []).entries()) {
    for (const [columnOffset, cell] of (row.values ?? []).entries()) {
      const entry: Record<string, unknown> = {
        cell: `${columnIndexToLetter(startColumn + columnOffset + 1)}${startRow + rowOffset + 1}`,
      };
      let populated = false;
      if (include.has('formula') && cell.userEnteredValue?.formulaValue != null) {
        entry['formula'] = cell.userEnteredValue.formulaValue;
        populated = true;
      }
      if (include.has('value') && cell.formattedValue != null) {
        entry['value'] = cell.formattedValue;
        populated = true;
      }
      if (include.has('note') && cell.note != null) {
        entry['note'] = cell.note;
        populated = true;
      }
      if (include.has('validation') && cell.dataValidation != null) {
        entry['validation'] = cell.dataValidation;
        populated = true;
      }
      if (include.has('hyperlink') && cell.hyperlink != null) {
        entry['hyperlink'] = cell.hyperlink;
        populated = true;
      }
      if (include.has('format') && cell.effectiveFormat != null) {
        entry['format'] = cell.effectiveFormat;
        populated = true;
      }
      if (populated) cells.push(entry);
    }
  }

  return json({ spreadsheetId, account, range: args.range, cellsWithContent: cells.length, cells });
}

export type { CellValue };

/**
 * Tier 2 — value writes.
 *
 * Every tool here is guarded three ways: the read-only/allowlist check, an
 * optional dryRun that returns the request instead of sending it, and an audit
 * line recording what was changed.
 */

import { z } from 'zod';
import { withRetry, assertWritable } from '../client.js';
import { recordWrite } from '../audit.js';
import { parseSpreadsheetId } from '../a1.js';
import { getSheetsClient } from '../client.js';
import { openSpreadsheet, baseArgs, dryRunArg, json, resolveSheet, type ToolContext, type ToolResponse } from './common.js';

const cellValue = z.union([z.string(), z.number(), z.boolean(), z.null()]);

function countCells(values: unknown[][]): number {
  return values.reduce((total, row) => total + row.length, 0);
}

// ---------------------------------------------------------------------------
// sheets_write
// ---------------------------------------------------------------------------

export const writeSchema = {
  ...baseArgs,
  ...dryRunArg,
  updates: z
    .array(
      z.object({
        range: z.string().describe('A1 range to write, e.g. "Sheet1!A2:C4". Must match the shape of `values`.'),
        values: z.array(z.array(cellValue)).describe('Rows of cell values.'),
      }),
    )
    .min(1)
    .describe('Ranges to write. Several are applied in one batch — one API call, one unit of quota.'),
  valueInput: z
    .enum(['USER_ENTERED', 'RAW'])
    .optional()
    .describe(
      'USER_ENTERED (default) parses input as if typed: "=SUM(A1:A9)" becomes a formula and "9/13" becomes a date. RAW stores the literal string.',
    ),
};

export async function write(
  context: ToolContext,
  args: {
    spreadsheet: string;
    account?: string;
    dryRun?: boolean;
    updates: Array<{ range: string; values: Array<Array<string | number | boolean | null>> }>;
    valueInput?: 'USER_ENTERED' | 'RAW';
  },
): Promise<ToolResponse> {
  const spreadsheetId = parseSpreadsheetId(args.spreadsheet);
  assertWritable(context.config, spreadsheetId);
  const valueInputOption = args.valueInput ?? 'USER_ENTERED';
  const cells = args.updates.reduce((total, update) => total + countCells(update.values), 0);

  if (args.dryRun === true) {
    return json({
      dryRun: true,
      wouldCall: 'spreadsheets.values.batchUpdate',
      spreadsheetId,
      valueInputOption,
      impact: { ranges: args.updates.map((u) => u.range), cells },
      request: { valueInputOption, data: args.updates.map((u) => ({ range: u.range, values: u.values })) },
    });
  }

  const { sheets, account } = await getSheetsClient(args.account);
  const response = await withRetry('values.batchUpdate', () =>
    sheets.spreadsheets.values.batchUpdate({
      spreadsheetId,
      requestBody: {
        valueInputOption,
        data: args.updates.map((update) => ({ range: update.range, values: update.values })),
      },
    }),
  );

  await recordWrite({
    tool: 'sheets_write',
    account,
    spreadsheetId,
    ranges: args.updates.map((u) => u.range),
    cells,
  });

  return json({
    spreadsheetId,
    account,
    totalUpdatedCells: response.data.totalUpdatedCells ?? 0,
    totalUpdatedRows: response.data.totalUpdatedRows ?? 0,
    updatedRanges: (response.data.responses ?? []).map((r) => r.updatedRange ?? ''),
  });
}

// ---------------------------------------------------------------------------
// sheets_append
// ---------------------------------------------------------------------------

export const appendSchema = {
  ...baseArgs,
  ...dryRunArg,
  range: z
    .string()
    .describe('The table to append to, e.g. "Sheet1!A:E" or just "Sheet1". Rows land below the last populated row.'),
  values: z.array(z.array(cellValue)).min(1).describe('Rows to append.'),
  valueInput: z.enum(['USER_ENTERED', 'RAW']).optional().describe('Default USER_ENTERED.'),
  insertDataOption: z
    .enum(['INSERT_ROWS', 'OVERWRITE'])
    .optional()
    .describe('INSERT_ROWS (default) inserts new rows. OVERWRITE writes into existing rows below the table.'),
};

export async function append(
  context: ToolContext,
  args: {
    spreadsheet: string;
    account?: string;
    dryRun?: boolean;
    range: string;
    values: Array<Array<string | number | boolean | null>>;
    valueInput?: 'USER_ENTERED' | 'RAW';
    insertDataOption?: 'INSERT_ROWS' | 'OVERWRITE';
  },
): Promise<ToolResponse> {
  const spreadsheetId = parseSpreadsheetId(args.spreadsheet);
  assertWritable(context.config, spreadsheetId);
  const valueInputOption = args.valueInput ?? 'USER_ENTERED';
  const insertDataOption = args.insertDataOption ?? 'INSERT_ROWS';

  if (args.dryRun === true) {
    return json({
      dryRun: true,
      wouldCall: 'spreadsheets.values.append',
      spreadsheetId,
      impact: { range: args.range, rows: args.values.length, cells: countCells(args.values) },
      request: { range: args.range, valueInputOption, insertDataOption, values: args.values },
    });
  }

  const { sheets, account } = await getSheetsClient(args.account);
  const response = await withRetry('values.append', () =>
    sheets.spreadsheets.values.append({
      spreadsheetId,
      range: args.range,
      valueInputOption,
      insertDataOption,
      requestBody: { values: args.values },
    }),
  );

  const updated = response.data.updates;
  await recordWrite({
    tool: 'sheets_append',
    account,
    spreadsheetId,
    ranges: [updated?.updatedRange ?? args.range],
    cells: updated?.updatedCells ?? countCells(args.values),
  });

  return json({
    spreadsheetId,
    account,
    updatedRange: updated?.updatedRange ?? '',
    updatedRows: updated?.updatedRows ?? 0,
    updatedCells: updated?.updatedCells ?? 0,
  });
}

// ---------------------------------------------------------------------------
// sheets_clear
// ---------------------------------------------------------------------------

export const clearSchema = {
  ...baseArgs,
  ...dryRunArg,
  ranges: z.array(z.string()).min(1).describe('A1 ranges to clear. Clears values only; formatting is left intact.'),
};

export async function clear(
  context: ToolContext,
  args: { spreadsheet: string; account?: string; dryRun?: boolean; ranges: string[] },
): Promise<ToolResponse> {
  const spreadsheetId = parseSpreadsheetId(args.spreadsheet);
  assertWritable(context.config, spreadsheetId);

  if (args.dryRun === true) {
    return json({
      dryRun: true,
      wouldCall: 'spreadsheets.values.batchClear',
      spreadsheetId,
      impact: { ranges: args.ranges, note: 'values cleared, formatting retained' },
      request: { ranges: args.ranges },
    });
  }

  const { sheets, account } = await getSheetsClient(args.account);
  const response = await withRetry('values.batchClear', () =>
    sheets.spreadsheets.values.batchClear({ spreadsheetId, requestBody: { ranges: args.ranges } }),
  );

  await recordWrite({ tool: 'sheets_clear', account, spreadsheetId, ranges: args.ranges });
  return json({ spreadsheetId, account, clearedRanges: response.data.clearedRanges ?? [] });
}

// ---------------------------------------------------------------------------
// sheets_find_replace
// ---------------------------------------------------------------------------

export const findReplaceSchema = {
  ...baseArgs,
  ...dryRunArg,
  find: z.string().describe('Text to find.'),
  replacement: z.string().describe('Replacement text.'),
  sheet: z
    .union([z.string(), z.number()])
    .optional()
    .describe('Limit to one tab, by title or sheetId. Omit with `range` unset to search every tab.'),
  range: z.string().optional().describe('Limit to an A1 range within `sheet`.'),
  matchCase: z.boolean().optional(),
  matchEntireCell: z.boolean().optional(),
  searchByRegex: z.boolean().optional().describe('Treat `find` as a regular expression.'),
  includeFormulas: z.boolean().optional().describe('Also search formula text, not just values.'),
};

export async function findReplace(
  context: ToolContext,
  args: {
    spreadsheet: string;
    account?: string;
    dryRun?: boolean;
    find: string;
    replacement: string;
    sheet?: string | number;
    range?: string;
    matchCase?: boolean;
    matchEntireCell?: boolean;
    searchByRegex?: boolean;
    includeFormulas?: boolean;
  },
): Promise<ToolResponse> {
  const { sheets, account, spreadsheetId } = await openSpreadsheet(args);
  assertWritable(context.config, spreadsheetId);

  const target = args.sheet === undefined ? undefined : await resolveSheet(sheets, spreadsheetId, args.sheet);
  const findReplaceRequest: Record<string, unknown> = {
    find: args.find,
    replacement: args.replacement,
    matchCase: args.matchCase ?? false,
    matchEntireCell: args.matchEntireCell ?? false,
    searchByRegex: args.searchByRegex ?? false,
    includeFormulas: args.includeFormulas ?? false,
  };
  if (args.range !== undefined && target !== undefined) {
    const { a1ToGridRange } = await import('../a1.js');
    findReplaceRequest['range'] = a1ToGridRange(args.range, target.sheetId);
  } else if (target !== undefined) {
    findReplaceRequest['sheetId'] = target.sheetId;
  } else {
    findReplaceRequest['allSheets'] = true;
  }

  if (args.dryRun === true) {
    return json({
      dryRun: true,
      wouldCall: 'spreadsheets.batchUpdate',
      spreadsheetId,
      impact: {
        scope: target === undefined ? 'all tabs' : `tab "${target.title}"${args.range === undefined ? '' : ` range ${args.range}`}`,
        note: 'occurrence count is only known after the call; run without dryRun to apply',
      },
      request: { requests: [{ findReplace: findReplaceRequest }] },
    });
  }

  const response = await withRetry('batchUpdate (findReplace)', () =>
    sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: { requests: [{ findReplace: findReplaceRequest as never }] },
    }),
  );

  const result = response.data.replies?.[0]?.findReplace;
  await recordWrite({
    tool: 'sheets_find_replace',
    account,
    spreadsheetId,
    ranges: [target === undefined ? 'all tabs' : target.title],
    cells: result?.valuesChanged ?? 0,
  });

  return json({
    spreadsheetId,
    account,
    occurrencesChanged: result?.occurrencesChanged ?? 0,
    valuesChanged: result?.valuesChanged ?? 0,
    formulasChanged: result?.formulasChanged ?? 0,
    rowsChanged: result?.rowsChanged ?? 0,
    sheetsChanged: result?.sheetsChanged ?? 0,
  });
}

// ---------------------------------------------------------------------------
// sheets_create
// ---------------------------------------------------------------------------

export const createSchema = {
  title: z.string().describe('Title of the new spreadsheet.'),
  tabs: z.array(z.string()).optional().describe('Tab titles to create. Defaults to a single "Sheet1".'),
  account: baseArgs.account,
  ...dryRunArg,
};

export async function create(
  context: ToolContext,
  args: { title: string; tabs?: string[]; account?: string; dryRun?: boolean },
): Promise<ToolResponse> {
  if (context.config.readOnly) {
    const { WriteBlockedError } = await import('../client.js');
    throw new WriteBlockedError('this server instance is running --read-only; cannot create spreadsheets');
  }

  const tabs = args.tabs ?? ['Sheet1'];
  if (args.dryRun === true) {
    return json({ dryRun: true, wouldCall: 'spreadsheets.create', impact: { title: args.title, tabs } });
  }

  const { sheets, account } = await getSheetsClient(args.account);
  const response = await withRetry('spreadsheets.create', () =>
    sheets.spreadsheets.create({
      requestBody: {
        properties: { title: args.title },
        sheets: tabs.map((tabTitle, index) => ({ properties: { title: tabTitle, index } })),
      },
      fields: 'spreadsheetId,spreadsheetUrl,sheets.properties(sheetId,title)',
    }),
  );

  const spreadsheetId = response.data.spreadsheetId ?? '';
  await recordWrite({ tool: 'sheets_create', account, spreadsheetId, ranges: tabs });

  return json({
    spreadsheetId,
    spreadsheetUrl: response.data.spreadsheetUrl ?? '',
    account,
    tabs: (response.data.sheets ?? []).map((sheet) => ({
      sheetId: sheet.properties?.sheetId ?? 0,
      title: sheet.properties?.title ?? '',
    })),
  });
}

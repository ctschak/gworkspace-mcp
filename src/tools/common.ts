/**
 * Shared plumbing for the tool layer: argument shapes every tool accepts,
 * response formatting, and tab resolution.
 */

import { z } from 'zod';
import type { Sheets, ServerConfig } from '../client.js';
import { getSheetsClient, withRetry } from '../client.js';
import { parseSpreadsheetId, quoteSheetName } from '../a1.js';

export interface ToolContext {
  config: ServerConfig;
}

/** Matches the SDK's CallToolResult, which carries an open index signature. */
export interface ToolResponse {
  [key: string]: unknown;
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

export function text(body: string): ToolResponse {
  return { content: [{ type: 'text', text: body }] };
}

export function json(value: unknown): ToolResponse {
  return text(JSON.stringify(value, null, 2));
}

/** Every tool takes these: which spreadsheet, and which account to act as. */
export const baseArgs = {
  spreadsheet: z
    .string()
    .describe('Spreadsheet URL or file id. Both accepted; a URL has its id extracted.'),
  account: z
    .string()
    .optional()
    .describe(
      'Google account to act as. Optional when one account is authorised or a default is set; required otherwise.',
    ),
};

export const dryRunArg = {
  dryRun: z
    .boolean()
    .optional()
    .describe(
      'When true, returns the exact API request that would be sent plus an impact summary, and sends nothing.',
    ),
};

/** Resolve `spreadsheet` and `account` into a client plus the concrete id. */
export async function openSpreadsheet(args: {
  spreadsheet: string;
  account?: string;
}): Promise<{ sheets: Sheets; account: string; spreadsheetId: string }> {
  const spreadsheetId = parseSpreadsheetId(args.spreadsheet);
  const { sheets, account } = await getSheetsClient(args.account);
  return { sheets, account, spreadsheetId };
}

export interface SheetRef {
  sheetId: number;
  title: string;
  rowCount: number;
  columnCount: number;
}

/** All tabs of a spreadsheet, without any cell data. */
export async function listSheets(sheets: Sheets, spreadsheetId: string): Promise<SheetRef[]> {
  const response = await withRetry('spreadsheets.get (tab list)', () =>
    sheets.spreadsheets.get({ spreadsheetId, fields: 'sheets.properties' }),
  );
  return (response.data.sheets ?? []).map((sheet) => {
    const properties = sheet.properties ?? {};
    return {
      sheetId: properties.sheetId ?? 0,
      title: properties.title ?? '',
      rowCount: properties.gridProperties?.rowCount ?? 0,
      columnCount: properties.gridProperties?.columnCount ?? 0,
    };
  });
}

/**
 * Resolve a tab by title or numeric sheetId. Accepts either because
 * `sheets_describe` reports both and callers naturally reach for the title.
 */
export async function resolveSheet(
  sheets: Sheets,
  spreadsheetId: string,
  sheet: string | number,
): Promise<SheetRef> {
  const all = await listSheets(sheets, spreadsheetId);
  const match =
    typeof sheet === 'number'
      ? all.find((candidate) => candidate.sheetId === sheet)
      : (all.find((candidate) => candidate.title === sheet) ??
        all.find((candidate) => candidate.title.toLowerCase() === sheet.toLowerCase()));
  if (match === undefined) {
    throw new Error(
      `no tab named "${sheet}" in this spreadsheet. Tabs: ${all.map((s) => `${s.title} (sheetId ${s.sheetId})`).join(', ')}`,
    );
  }
  return match;
}

/** Prefix a bare A1 range with a tab name; ranges that already name a tab pass through. */
export function qualifyRange(sheetTitle: string, range?: string): string {
  if (range === undefined || range === '') return quoteSheetName(sheetTitle);
  if (range.includes('!')) return range;
  return `${quoteSheetName(sheetTitle)}!${range}`;
}

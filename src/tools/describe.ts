/**
 * Tier 1 — discovery.
 *
 * `sheets_describe` is the tool everything else depends on: it returns the
 * sheetIds that structural edits need, and the used-range bounds that stop a
 * read from asking for `A:ZZ` and pulling back a wall of empty cells.
 */

import { z } from 'zod';
import { withRetry } from '../client.js';
import { columnIndexToLetter, parseGid, quoteSheetName } from '../a1.js';
import { openSpreadsheet, baseArgs, json, type ToolResponse } from './common.js';
import type { Sheets } from '../client.js';

const FIELD_MASK = [
  'spreadsheetId',
  'properties(title,locale,timeZone)',
  'namedRanges(namedRangeId,name,range)',
  'sheets(properties(sheetId,title,index,sheetType,hidden,gridProperties))',
  'sheets(protectedRanges(protectedRangeId,description,range))',
  'sheets(charts(chartId,spec.title))',
  'sheets(conditionalFormats(ranges))',
  'sheets(basicFilter(range))',
  'sheets(bandedRanges(bandedRangeId))',
].join(',');

/**
 * Probe the populated rectangle of each tab.
 *
 * The Sheets API has no "used range" call, and `gridProperties` reports the
 * allocated grid (typically 1000x26 on a fresh tab) rather than what is filled.
 * `values.batchGet` does trim trailing empty rows and columns, so we read the
 * tabs and keep only the dimensions. That costs bandwidth locally but no
 * context tokens, which is the resource that actually binds here — with a cap,
 * because on a genuinely huge spreadsheet the transfer stops being free.
 */
async function probeUsedRanges(
  sheets: Sheets,
  spreadsheetId: string,
  titles: string[],
): Promise<Map<string, { rows: number; columns: number }>> {
  const bounds = new Map<string, { rows: number; columns: number }>();
  if (titles.length === 0) return bounds;

  const response = await withRetry('values.batchGet (used-range probe)', () =>
    sheets.spreadsheets.values.batchGet({
      spreadsheetId,
      ranges: titles.map(quoteSheetName),
      valueRenderOption: 'UNFORMATTED_VALUE',
      majorDimension: 'ROWS',
    }),
  );

  const ranges = response.data.valueRanges ?? [];
  for (const [index, title] of titles.entries()) {
    const values = ranges[index]?.values ?? [];
    const rows = values.length;
    const columns = values.reduce((widest, row) => Math.max(widest, row.length), 0);
    bounds.set(title, { rows, columns });
  }
  return bounds;
}

function usedRangeA1(title: string, rows: number, columns: number): string | null {
  if (rows === 0 || columns === 0) return null;
  return `${quoteSheetName(title)}!A1:${columnIndexToLetter(columns)}${rows}`;
}

export const describeSchema = {
  ...baseArgs,
  includeUsedRanges: z
    .boolean()
    .optional()
    .describe(
      'Probe each tab for its populated rectangle (default true). Set false on very large spreadsheets to skip the probe.',
    ),
  maxProbeCells: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('Skip the used-range probe when the allocated grid exceeds this many cells. Default 2000000.'),
};

export async function describe(args: {
  spreadsheet: string;
  account?: string;
  includeUsedRanges?: boolean;
  maxProbeCells?: number;
}): Promise<ToolResponse> {
  const { sheets, account, spreadsheetId } = await openSpreadsheet(args);
  const requestedGid = parseGid(args.spreadsheet);

  const response = await withRetry('spreadsheets.get', () =>
    sheets.spreadsheets.get({ spreadsheetId, fields: FIELD_MASK }),
  );
  const data = response.data;
  const rawSheets = data.sheets ?? [];

  const allocatedCells = rawSheets.reduce((total, sheet) => {
    const grid = sheet.properties?.gridProperties;
    return total + (grid?.rowCount ?? 0) * (grid?.columnCount ?? 0);
  }, 0);

  const probeCap = args.maxProbeCells ?? 2_000_000;
  const wantProbe = args.includeUsedRanges !== false;
  const probeSkipped = wantProbe && allocatedCells > probeCap;

  const gridTitles = rawSheets
    .filter((sheet) => (sheet.properties?.sheetType ?? 'GRID') === 'GRID')
    .map((sheet) => sheet.properties?.title ?? '')
    .filter((title) => title !== '');

  const bounds =
    wantProbe && !probeSkipped
      ? await probeUsedRanges(sheets, spreadsheetId, gridTitles)
      : new Map<string, { rows: number; columns: number }>();

  const tabs = rawSheets.map((sheet) => {
    const properties = sheet.properties ?? {};
    const grid = properties.gridProperties ?? {};
    const title = properties.title ?? '';
    const used = bounds.get(title);
    return {
      sheetId: properties.sheetId ?? 0,
      title,
      index: properties.index ?? 0,
      type: properties.sheetType ?? 'GRID',
      hidden: properties.hidden === true,
      allocated: { rows: grid.rowCount ?? 0, columns: grid.columnCount ?? 0 },
      frozen: { rows: grid.frozenRowCount ?? 0, columns: grid.frozenColumnCount ?? 0 },
      ...(used !== undefined && {
        used: {
          rows: used.rows,
          columns: used.columns,
          range: usedRangeA1(title, used.rows, used.columns),
        },
      }),
      counts: {
        charts: (sheet.charts ?? []).length,
        conditionalFormats: (sheet.conditionalFormats ?? []).length,
        protectedRanges: (sheet.protectedRanges ?? []).length,
        bandedRanges: (sheet.bandedRanges ?? []).length,
      },
      hasBasicFilter: sheet.basicFilter !== undefined && sheet.basicFilter !== null,
      protectedRanges: (sheet.protectedRanges ?? []).map((range) => ({
        protectedRangeId: range.protectedRangeId ?? 0,
        description: range.description ?? '',
        range: range.range ?? {},
      })),
      charts: (sheet.charts ?? []).map((chart) => ({
        chartId: chart.chartId ?? 0,
        title: chart.spec?.title ?? '',
      })),
    };
  });

  return json({
    spreadsheetId: data.spreadsheetId ?? spreadsheetId,
    title: data.properties?.title ?? '',
    locale: data.properties?.locale ?? '',
    timeZone: data.properties?.timeZone ?? '',
    account,
    ...(requestedGid !== undefined && {
      urlPointedAtTab: tabs.find((tab) => tab.sheetId === requestedGid)?.title ?? `gid ${requestedGid} (not found)`,
    }),
    namedRanges: (data.namedRanges ?? []).map((range) => ({
      namedRangeId: range.namedRangeId ?? '',
      name: range.name ?? '',
      range: range.range ?? {},
    })),
    tabs,
    ...(probeSkipped && {
      note: `used-range probe skipped: allocated grid is ${allocatedCells} cells, above maxProbeCells ${probeCap}. Pass a larger maxProbeCells to force it.`,
    }),
  });
}

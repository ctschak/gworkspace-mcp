/**
 * The `spreadsheets.batchUpdate` execution path, plus the raw escape hatch.
 *
 * Every structural change in this server — the grouped Tier 3 tools included —
 * funnels through `runBatchUpdate`. The grouped tools are request builders, not
 * a second implementation, so the guards, dryRun and audit behaviour are
 * identical whichever door you come in by.
 */

import { z } from 'zod';
import { withRetry, assertWritable } from '../client.js';
import { recordWrite } from '../audit.js';
import { parseSpreadsheetId } from '../a1.js';
import { getSheetsClient } from '../client.js';
import { baseArgs, dryRunArg, json, type ToolContext, type ToolResponse } from './common.js';

export interface BatchUpdateArgs {
  spreadsheet: string;
  account?: string;
  dryRun?: boolean;
  includeSpreadsheetInResponse?: boolean;
}

/** Describe what a request array will do, in terms a reviewer can check. */
function summarise(requests: Array<Record<string, unknown>>): string[] {
  return requests.map((request, index) => {
    const kind = Object.keys(request)[0] ?? 'unknown';
    const body = request[kind] as Record<string, unknown> | undefined;
    const range = body?.['range'] ?? body?.['ranges'];
    const sheetId = body?.['sheetId'] ?? (range as Record<string, unknown> | undefined)?.['sheetId'];
    const parts = [`#${index + 1} ${kind}`];
    if (sheetId !== undefined) parts.push(`sheetId ${String(sheetId)}`);
    if (range !== undefined) parts.push(`range ${JSON.stringify(range)}`);
    return parts.join(' · ');
  });
}

/**
 * Apply a batchUpdate, honouring the write guards, dryRun and the audit log.
 * `tool` names the caller so the audit line says which tool made the change.
 */
export async function runBatchUpdate(
  context: ToolContext,
  tool: string,
  args: BatchUpdateArgs,
  requests: Array<Record<string, unknown>>,
): Promise<ToolResponse> {
  const spreadsheetId = parseSpreadsheetId(args.spreadsheet);
  assertWritable(context.config, spreadsheetId);

  if (requests.length === 0) {
    throw new Error(`${tool}: no operations given — nothing to do`);
  }

  if (args.dryRun === true) {
    return json({
      dryRun: true,
      wouldCall: 'spreadsheets.batchUpdate',
      spreadsheetId,
      impact: { requestCount: requests.length, operations: summarise(requests) },
      request: { requests },
    });
  }

  const { sheets, account } = await getSheetsClient(args.account);
  const response = await withRetry(`batchUpdate (${tool})`, () =>
    sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: {
        requests: requests as never,
        includeSpreadsheetInResponse: args.includeSpreadsheetInResponse ?? false,
      },
    }),
  );

  await recordWrite({ tool, account, spreadsheetId, requests: requests.length });

  return json({
    spreadsheetId,
    account,
    applied: requests.length,
    operations: summarise(requests),
    // Replies are mostly empty objects; the populated ones (addSheet,
    // duplicateSheet, addChart) carry ids the caller will need next.
    replies: (response.data.replies ?? []).filter((reply) => Object.keys(reply).length > 0),
  });
}

// ---------------------------------------------------------------------------
// sheets_batch_update_raw
// ---------------------------------------------------------------------------

export const rawSchema = {
  ...baseArgs,
  ...dryRunArg,
  requests: z
    .array(z.record(z.string(), z.unknown()))
    .min(1)
    .describe(
      'Literal Sheets API v4 Request objects, e.g. [{"updateSheetProperties": {...}}, {"addChart": {...}}]. ' +
        'Full API coverage, including charts, pivot tables and developer metadata. ' +
        'GridRange indices are ZERO-BASED and END-EXCLUSIVE: A1:B2 is {startRowIndex:0,endRowIndex:2,startColumnIndex:0,endColumnIndex:2}. ' +
        'Get sheetId values from sheets_describe — never guess one. Run with dryRun first when the request shape is not obvious.',
    ),
  includeSpreadsheetInResponse: z.boolean().optional(),
};

export async function batchUpdateRaw(
  context: ToolContext,
  args: BatchUpdateArgs & { requests: Array<Record<string, unknown>> },
): Promise<ToolResponse> {
  return runBatchUpdate(context, 'sheets_batch_update_raw', args, args.requests);
}

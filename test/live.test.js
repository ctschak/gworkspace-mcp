/**
 * Live smoke tests. These hit the real Sheets API as the authorised account.
 *
 * They create a scratch spreadsheet, exercise every tool against it, and delete
 * it. Nothing here touches an existing spreadsheet. Opt in explicitly:
 *
 *   GSHEETS_LIVE_TEST=1 node --test test/live.test.js
 */

import test from 'node:test';
import assert from 'node:assert/strict';

const enabled = process.env.GSHEETS_LIVE_TEST === '1';
const skip = enabled ? false : 'set GSHEETS_LIVE_TEST=1 to run live tests';

const context = { config: { readOnly: false, allowedIds: [] } };
let spreadsheetId;
let spreadsheetUrl;

function payload(response) {
  assert.equal(response.isError, undefined, response.content[0]?.text);
  return JSON.parse(response.content[0].text);
}

test('create a scratch spreadsheet', { skip }, async () => {
  const { create } = await import('../dist/tools/write.js');
  const result = payload(
    await create(context, { title: `gworkspace-mcp smoke ${new Date().toISOString()}`, tabs: ['Data', 'Scratch'] }),
  );
  spreadsheetId = result.spreadsheetId;
  spreadsheetUrl = result.spreadsheetUrl;
  assert.ok(spreadsheetId, 'no spreadsheetId returned');
  assert.equal(result.tabs.length, 2);
});

test('write values and formulas', { skip }, async () => {
  const { write } = await import('../dist/tools/write.js');
  const result = payload(
    await write(context, {
      spreadsheet: spreadsheetId,
      updates: [
        {
          range: 'Data!A1:C4',
          values: [
            ['Item', 'Qty', 'Total'],
            ['Widget', 3, '=B2*10'],
            ['Gadget', 5, '=B3*10'],
            ['', '', '=SUM(C2:C3)'],
          ],
        },
      ],
    }),
  );
  assert.equal(result.totalUpdatedCells, 12);
});

test('dryRun sends nothing and returns the request', { skip }, async () => {
  const { write } = await import('../dist/tools/write.js');
  const result = payload(
    await write(context, {
      spreadsheet: spreadsheetId,
      dryRun: true,
      updates: [{ range: 'Data!A1', values: [['OVERWRITTEN']] }],
    }),
  );
  assert.equal(result.dryRun, true);
  assert.equal(result.impact.cells, 1);

  const { read } = await import('../dist/tools/read.js');
  const after = payload(await read({ spreadsheet: spreadsheetId, ranges: ['Data!A1'] }));
  assert.equal(after.ranges[0].data, 'Item', 'dryRun must not have written');
});

test('read returns computed values, and formulas on request', { skip }, async () => {
  const { read } = await import('../dist/tools/read.js');

  const values = payload(await read({ spreadsheet: spreadsheetId, ranges: ['Data!C2:C4'] }));
  assert.equal(values.ranges[0].data, '30\n50\n80');

  const formulas = payload(
    await read({ spreadsheet: spreadsheetId, ranges: ['Data!C2:C4'], valueRender: 'FORMULA' }),
  );
  assert.equal(formulas.ranges[0].data, '=B2*10\n=B3*10\n=SUM(C2:C3)');
});

test('describe reports tabs, sheetIds and used ranges', { skip }, async () => {
  const { describe } = await import('../dist/tools/describe.js');
  const result = payload(await describe({ spreadsheet: spreadsheetUrl }));
  const data = result.tabs.find((tab) => tab.title === 'Data');
  assert.ok(data, 'Data tab missing');
  assert.equal(typeof data.sheetId, 'number');
  // "Data" is a bare identifier, so it is emitted unquoted. A tab whose name
  // needs quoting is covered by the unit tests.
  assert.equal(data.used.range, 'Data!A1:C4');
});

test('append adds rows below the table', { skip }, async () => {
  const { append } = await import('../dist/tools/write.js');
  const result = payload(
    await append(context, { spreadsheet: spreadsheetId, range: 'Scratch!A:B', values: [['x', 1], ['y', 2]] }),
  );
  assert.equal(result.updatedRows, 2);
});

test('find and replace reports what it changed', { skip }, async () => {
  const { findReplace } = await import('../dist/tools/write.js');
  const result = payload(
    await findReplace(context, {
      spreadsheet: spreadsheetId,
      sheet: 'Data',
      find: 'Widget',
      replacement: 'Sprocket',
      matchEntireCell: true,
    }),
  );
  assert.equal(result.occurrencesChanged, 1);
});

test('tabs can be added, renamed and deleted', { skip }, async () => {
  const { manageTabs } = await import('../dist/tools/structure.js');
  payload(await manageTabs(context, { spreadsheet: spreadsheetId, operations: [{ op: 'add', title: 'Temp' }] }));
  payload(
    await manageTabs(context, {
      spreadsheet: spreadsheetId,
      operations: [{ op: 'rename', sheet: 'Temp', title: 'Renamed' }],
    }),
  );
  payload(await manageTabs(context, { spreadsheet: spreadsheetId, operations: [{ op: 'delete', sheet: 'Renamed' }] }));

  const { describe } = await import('../dist/tools/describe.js');
  const result = payload(await describe({ spreadsheet: spreadsheetId, includeUsedRanges: false }));
  assert.ok(!result.tabs.some((tab) => tab.title === 'Renamed'), 'tab was not deleted');
});

test('formatting applies without disturbing values', { skip }, async () => {
  const { format } = await import('../dist/tools/structure.js');
  payload(
    await format(context, {
      spreadsheet: spreadsheetId,
      operations: [
        { op: 'style', sheet: 'Data', range: 'A1:C1', bold: true, backgroundColor: '#1a73e8', foregroundColor: '#ffffff' },
        { op: 'style', sheet: 'Data', range: 'C2:C4', numberFormat: { type: 'CURRENCY', pattern: '£#,##0.00' } },
        { op: 'freeze', sheet: 'Data', rows: 1 },
        { op: 'borders', sheet: 'Data', range: 'A1:C4', style: 'SOLID' },
        { op: 'size', sheet: 'Data', dimension: 'COLUMNS', start: 1, end: 3, pixels: 160 },
      ],
    }),
  );

  const { read } = await import('../dist/tools/read.js');
  const after = payload(await read({ spreadsheet: spreadsheetId, ranges: ['Data!A1'] }));
  assert.equal(after.ranges[0].data, 'Item');
});

test('validation, conditional formatting, filter and sort apply', { skip }, async () => {
  const { dataTools } = await import('../dist/tools/structure.js');
  payload(
    await dataTools(context, {
      spreadsheet: spreadsheetId,
      operations: [
        { op: 'setValidation', sheet: 'Data', range: 'A2:A4', condition: { type: 'ONE_OF_LIST', values: ['Sprocket', 'Gadget'] } },
        { op: 'addConditionalFormat', sheet: 'Data', range: 'B2:B3', condition: { type: 'NUMBER_GREATER', values: ['4'] }, backgroundColor: '#fce8e6' },
        { op: 'setBasicFilter', sheet: 'Data', range: 'A1:C4' },
        { op: 'sort', sheet: 'Data', range: 'A2:C3', sortBy: [{ column: 'B', order: 'DESCENDING' }] },
      ],
    }),
  );

  const { describe } = await import('../dist/tools/describe.js');
  const result = payload(await describe({ spreadsheet: spreadsheetId }));
  const data = result.tabs.find((tab) => tab.title === 'Data');
  assert.equal(data.counts.conditionalFormats, 1);
  assert.equal(data.hasBasicFilter, true);
});

test('named and protected ranges apply', { skip }, async () => {
  const { namedRanges } = await import('../dist/tools/structure.js');
  payload(
    await namedRanges(context, {
      spreadsheet: spreadsheetId,
      operations: [
        { op: 'add', name: 'Totals', sheet: 'Data', range: 'C2:C4' },
        { op: 'protect', sheet: 'Data', range: 'A1:C1', description: 'header', warningOnly: true },
      ],
    }),
  );

  const { describe } = await import('../dist/tools/describe.js');
  const result = payload(await describe({ spreadsheet: spreadsheetId, includeUsedRanges: false }));
  assert.ok(result.namedRanges.some((range) => range.name === 'Totals'));
  assert.equal(result.tabs.find((tab) => tab.title === 'Data').counts.protectedRanges, 1);
});

test('the raw escape hatch reaches what the wrappers do not', { skip }, async () => {
  const { batchUpdateRaw } = await import('../dist/tools/raw.js');
  const { describe } = await import('../dist/tools/describe.js');
  const before = payload(await describe({ spreadsheet: spreadsheetId, includeUsedRanges: false }));
  const sheetId = before.tabs.find((tab) => tab.title === 'Data').sheetId;

  // A chart: deliberately outside the grouped tools, to prove the hatch works.
  const result = payload(
    await batchUpdateRaw(context, {
      spreadsheet: spreadsheetId,
      requests: [
        {
          addChart: {
            chart: {
              spec: {
                title: 'Totals',
                basicChart: {
                  chartType: 'COLUMN',
                  domains: [{ domain: { sourceRange: { sources: [{ sheetId, startRowIndex: 0, endRowIndex: 3, startColumnIndex: 0, endColumnIndex: 1 }] } } }],
                  series: [{ series: { sourceRange: { sources: [{ sheetId, startRowIndex: 0, endRowIndex: 3, startColumnIndex: 1, endColumnIndex: 2 }] } } }],
                },
              },
              position: { newSheet: true },
            },
          },
        },
      ],
    }),
  );
  assert.equal(result.applied, 1);
  assert.ok(result.replies[0]?.addChart, 'no chart id returned');
});

test('inspect returns formulas, notes and validation per cell', { skip }, async () => {
  const { inspect } = await import('../dist/tools/read.js');
  const result = payload(await inspect({ spreadsheet: spreadsheetId, range: 'Data!C2:C4' }));
  assert.ok(result.cells.some((cell) => typeof cell.formula === 'string' && cell.formula.startsWith('=')));
});

test('clear removes values', { skip }, async () => {
  const { clear } = await import('../dist/tools/write.js');
  const { read } = await import('../dist/tools/read.js');
  payload(await clear(context, { spreadsheet: spreadsheetId, ranges: ['Scratch!A1:B2'] }));
  const after = payload(await read({ spreadsheet: spreadsheetId, ranges: ['Scratch!A1:B2'] }));
  assert.equal(after.ranges[0].rowsAvailable, 0);
});

test('read-only mode refuses writes', { skip }, async () => {
  const { write } = await import('../dist/tools/write.js');
  await assert.rejects(
    () => write({ config: { readOnly: true, allowedIds: [] } }, {
      spreadsheet: spreadsheetId,
      updates: [{ range: 'Data!A1', values: [['nope']] }],
    }),
    /read-only/,
  );
});

test('the write allowlist refuses spreadsheets not on it', { skip }, async () => {
  const { write } = await import('../dist/tools/write.js');
  await assert.rejects(
    () => write({ config: { readOnly: false, allowedIds: ['some-other-id'] } }, {
      spreadsheet: spreadsheetId,
      updates: [{ range: 'Data!A1', values: [['nope']] }],
    }),
    /not in GSHEETS_ALLOWED_IDS/,
  );
});

test('delete the scratch spreadsheet', { skip }, async () => {
  // Uses the drive.file scope, which reaches only files this OAuth client
  // created — this scratch spreadsheet, and nothing else in the Drive.
  const { deleteOwnFile } = await import('../dist/drive.js');
  await deleteOwnFile(spreadsheetId);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  columnLetterToIndex,
  columnIndexToLetter,
  quoteSheetName,
  parseA1,
  a1ToGridRange,
  gridRangeToA1,
  parseSpreadsheetId,
  parseGid,
  A1Error,
} from '../dist/a1.js';

test('column letters round-trip', () => {
  const cases = [[1, 'A'], [26, 'Z'], [27, 'AA'], [52, 'AZ'], [53, 'BA'], [702, 'ZZ'], [703, 'AAA']];
  for (const [index, letters] of cases) {
    assert.equal(columnIndexToLetter(index), letters, `index ${index}`);
    assert.equal(columnLetterToIndex(letters), index, `letters ${letters}`);
  }
});

test('column letters are case-insensitive', () => {
  assert.equal(columnLetterToIndex('ab'), columnLetterToIndex('AB'));
});

test('sheet names are quoted only when they need it', () => {
  assert.equal(quoteSheetName('Sheet1'), "'Sheet1'"); // letters+digits could read as a cell ref
  assert.equal(quoteSheetName('Summary'), 'Summary');
  assert.equal(quoteSheetName('My Sheet'), "'My Sheet'");
  assert.equal(quoteSheetName("Bob's Tab"), "'Bob''s Tab'");
});

test('a cell reference converts to a half-open GridRange', () => {
  assert.deepEqual(a1ToGridRange('A1', 0), {
    sheetId: 0,
    startRowIndex: 0,
    endRowIndex: 1,
    startColumnIndex: 0,
    endColumnIndex: 1,
  });
});

test('A1:B2 spans two rows and two columns', () => {
  assert.deepEqual(a1ToGridRange('A1:B2', 7), {
    sheetId: 7,
    startRowIndex: 0,
    endRowIndex: 2,
    startColumnIndex: 0,
    endColumnIndex: 2,
  });
});

test('unbounded column ranges omit row indices', () => {
  assert.deepEqual(a1ToGridRange('B:D', 3), {
    sheetId: 3,
    startColumnIndex: 1,
    endColumnIndex: 4,
  });
});

test('unbounded row ranges omit column indices', () => {
  assert.deepEqual(a1ToGridRange('2:5', 3), {
    sheetId: 3,
    startRowIndex: 1,
    endRowIndex: 5,
  });
});

test('reversed ranges normalise to the same rectangle', () => {
  assert.deepEqual(a1ToGridRange('B2:A1', 0), a1ToGridRange('A1:B2', 0));
});

test('absolute markers are accepted', () => {
  assert.deepEqual(a1ToGridRange('$A$1:$B$2', 0), a1ToGridRange('A1:B2', 0));
});

test('sheet prefixes are stripped, quoted or not', () => {
  assert.equal(parseA1('Summary!A1:C3').sheetName, 'Summary');
  assert.equal(parseA1("'My Sheet'!A1").sheetName, 'My Sheet');
  assert.equal(parseA1("'Bob''s Tab'!A1").sheetName, "Bob's Tab");
});

test("a sheet name containing '!' survives quoting", () => {
  const parsed = parseA1("'Wow! Tab'!A1:B2");
  assert.equal(parsed.sheetName, 'Wow! Tab');
  assert.equal(parsed.startRow, 1);
  assert.equal(parsed.endRow, 2);
});

test('a bare sheet name is a whole-sheet reference, not a range', () => {
  const parsed = parseA1('Summary');
  assert.equal(parsed.sheetName, 'Summary');
  assert.equal(parsed.startRow, undefined);
  assert.equal(parsed.startColumn, undefined);
});

test('mixing a bounded and an unbounded edge is rejected rather than guessed', () => {
  assert.throws(() => parseA1('A1:B'), A1Error);
  assert.throws(() => parseA1('A:B2'), A1Error);
});

test('GridRange renders back to A1', () => {
  assert.equal(
    gridRangeToA1({ sheetId: 0, startRowIndex: 0, endRowIndex: 2, startColumnIndex: 0, endColumnIndex: 2 }, 'Summary'),
    'Summary!A1:B2',
  );
  assert.equal(gridRangeToA1({ sheetId: 0, startColumnIndex: 1, endColumnIndex: 4 }), 'B:D');
});

test('spreadsheet ids come out of URLs and bare ids alike', () => {
  const id = '1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcd';
  assert.equal(parseSpreadsheetId(`https://docs.google.com/spreadsheets/d/${id}/edit?gid=0#gid=0`), id);
  assert.equal(parseSpreadsheetId(id), id);
  assert.throws(() => parseSpreadsheetId('not-an-id'), A1Error);
});

test('gid is read from the URL fragment', () => {
  assert.equal(parseGid('https://docs.google.com/spreadsheets/d/abc/edit?gid=12345#gid=12345'), 12345);
  assert.equal(parseGid('https://docs.google.com/spreadsheets/d/abc/edit'), undefined);
});

test('invalid references throw rather than silently producing a wrong range', () => {
  assert.throws(() => parseA1('A1:B2:C3'), A1Error);
  assert.throws(() => parseA1('!!'), A1Error);
  assert.throws(() => columnIndexToLetter(0), A1Error);
});

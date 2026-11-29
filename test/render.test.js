import test from 'node:test';
import assert from 'node:assert/strict';
import { trimBlankEdges, toTsv, renderGrid } from '../dist/render.js';

test('trailing blank rows and columns are dropped', () => {
  const grid = [
    ['a', 'b', '', ''],
    ['c', 'd', '', ''],
    ['', '', '', ''],
  ];
  assert.deepEqual(trimBlankEdges(grid), [
    ['a', 'b'],
    ['c', 'd'],
  ]);
});

test('leading blanks are preserved so cell addresses stay correct', () => {
  const grid = [['', 'b'], ['', 'd']];
  assert.deepEqual(trimBlankEdges(grid), [['', 'b'], ['', 'd']]);
});

test('ragged rows are padded to the widest populated column', () => {
  const grid = [['a'], ['b', 'c', 'd']];
  assert.deepEqual(trimBlankEdges(grid), [['a', '', ''], ['b', 'c', 'd']]);
});

test('an entirely blank grid renders as empty', () => {
  assert.deepEqual(trimBlankEdges([['', ''], ['', '']]), []);
  assert.equal(renderGrid([['', '']]).rowsAvailable, 0);
});

test('tabs and newlines inside a cell are escaped, not emitted raw', () => {
  const tsv = toTsv([['one\ttwo', 'three\nfour']]);
  assert.equal(tsv, 'one\\ttwo\tthree\\nfour');
  assert.equal(tsv.split('\n').length, 1, 'an in-cell newline must not create a second row');
});

test('numbers, booleans and nulls encode without quoting', () => {
  assert.equal(toTsv([[1, true, null, 'x']]), '1\ttrue\t\tx');
});

test('the row cap truncates and reports why', () => {
  const grid = Array.from({ length: 500 }, (_, i) => [`row${i}`]);
  const rendered = renderGrid(grid, { maxRows: 200 });
  assert.equal(rendered.rowsReturned, 200);
  assert.equal(rendered.rowsAvailable, 500);
  assert.equal(rendered.truncated, true);
  assert.equal(rendered.truncatedBy, 'rows');
});

test('the character cap drops whole rows, never a partial one', () => {
  const grid = Array.from({ length: 100 }, (_, i) => [`${i}`.repeat(50)]);
  const rendered = renderGrid(grid, { maxRows: 1000, maxChars: 500 });
  assert.ok(rendered.text.length <= 500, `got ${rendered.text.length} chars`);
  assert.equal(rendered.truncated, true);
  assert.equal(rendered.truncatedBy, 'chars');
  assert.equal(rendered.text.split('\n').length, rendered.rowsReturned);
});

test('a grid within the caps is not marked truncated', () => {
  const rendered = renderGrid([['a', 'b'], ['c', 'd']]);
  assert.equal(rendered.truncated, false);
  assert.equal(rendered.truncatedBy, undefined);
  assert.equal(rendered.text, 'a\tb\nc\td');
  assert.equal(rendered.columns, 2);
});

test('json format emits parseable rows', () => {
  const rendered = renderGrid([['a', 1]], { format: 'json' });
  assert.deepEqual(JSON.parse(rendered.text), [['a', 1]]);
});

test('tsv is materially cheaper than json for a grid', () => {
  const grid = Array.from({ length: 50 }, (_, i) => [`name${i}`, i, true]);
  const tsv = renderGrid(grid, { maxChars: 1e6 }).text.length;
  const json = renderGrid(grid, { format: 'json', maxChars: 1e6 }).text.length;
  assert.ok(tsv < json, `tsv ${tsv} should be smaller than json ${json}`);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  requestAnchor,
  orderForBatch,
  hasIndexHazard,
  assertValidRange,
  collectTextRuns,
  runsToText,
  findRanges,
  offsetToIndex,
  parseDocumentId,
  DocIndexError,
} from '../dist/docindex.js';

// A document body: "Hello world" then a table containing "Cell".
const CONTENT = [
  {
    paragraph: {
      elements: [
        { startIndex: 1, endIndex: 7, textRun: { content: 'Hello ' } },
        { startIndex: 7, endIndex: 13, textRun: { content: 'world\n' } },
      ],
    },
  },
  {
    table: {
      tableRows: [
        {
          tableCells: [
            {
              content: [
                { paragraph: { elements: [{ startIndex: 16, endIndex: 21, textRun: { content: 'Cell\n' } }] } },
              ],
            },
          ],
        },
      ],
    },
  },
];

test('text runs are collected, including inside tables', () => {
  const runs = collectTextRuns(CONTENT);
  assert.equal(runs.length, 3);
  assert.equal(runsToText(runs), 'Hello world\nCell\n');
});

test('an offset maps back to a document index', () => {
  const runs = collectTextRuns(CONTENT);
  assert.equal(offsetToIndex(runs, 0), 1); // 'H'
  assert.equal(offsetToIndex(runs, 6), 7); // 'w', first char of the second run
  assert.equal(offsetToIndex(runs, 12), 16); // 'C', inside the table cell
});

test('a match spanning two runs still yields correct indices', () => {
  // "Hello world" straddles the run boundary at index 7.
  const [match] = findRanges(collectTextRuns(CONTENT), 'Hello world');
  assert.deepEqual(match, { startIndex: 1, endIndex: 12 });
});

test('every occurrence is found, up to the limit', () => {
  const runs = [{ text: 'a b a b a', startIndex: 1, endIndex: 10 }];
  assert.equal(findRanges(runs, 'a').length, 3);
  assert.equal(findRanges(runs, 'a', 2).length, 2);
  assert.equal(findRanges(runs, 'zz').length, 0);
});

test('empty search text is rejected', () => {
  assert.throws(() => findRanges(collectTextRuns(CONTENT), ''), DocIndexError);
});

test('request anchors are read from each location shape', () => {
  assert.equal(requestAnchor({ insertText: { location: { index: 42 } } }), 42);
  assert.equal(requestAnchor({ deleteContentRange: { range: { startIndex: 10, endIndex: 20 } } }), 10);
  assert.equal(requestAnchor({ replaceAllText: { containsText: { text: 'x' } } }), -1);
  assert.equal(requestAnchor({ insertText: { endOfSegmentLocation: {} } }), Number.MAX_SAFE_INTEGER);
});

test('index-bearing requests are ordered back-to-front', () => {
  const requests = [
    { insertText: { text: 'A', location: { index: 10 } } },
    { insertText: { text: 'B', location: { index: 50 } } },
    { insertText: { text: 'C', location: { index: 30 } } },
  ];
  const order = orderForBatch(requests).map((r) => r.insertText.text);
  assert.deepEqual(order, ['B', 'C', 'A'], 'highest index must be applied first');
});

test('index-free requests sort to the front, where indices cannot disturb them', () => {
  const requests = [
    { insertText: { text: 'A', location: { index: 10 } } },
    { replaceAllText: { containsText: { text: 'x' }, replaceText: 'y' } },
  ];
  const [first] = orderForBatch(requests);
  assert.ok(first.insertText, 'the indexed insert runs before the index-free replace');
  assert.equal(orderForBatch(requests).length, 2);
});

test('equal anchors keep the order the caller gave (stable sort)', () => {
  const requests = [
    { insertText: { text: 'first', location: { index: 5 } } },
    { insertText: { text: 'second', location: { index: 5 } } },
  ];
  assert.deepEqual(orderForBatch(requests).map((r) => r.insertText.text), ['first', 'second']);
});

test('a hazard needs two or more indexed requests', () => {
  const indexed = { insertText: { location: { index: 3 } } };
  const free = { replaceAllText: {} };
  assert.equal(hasIndexHazard([indexed]), false);
  assert.equal(hasIndexHazard([indexed, indexed]), true);
  assert.equal(hasIndexHazard([indexed, free]), false);
});

test('ranges are validated rather than sent malformed', () => {
  assert.doesNotThrow(() => assertValidRange({ startIndex: 1, endIndex: 5 }));
  assert.throws(() => assertValidRange({ startIndex: 0, endIndex: 5 }), DocIndexError); // index 0 not addressable
  assert.throws(() => assertValidRange({ startIndex: 9, endIndex: 4 }), DocIndexError); // reversed
  assert.throws(() => assertValidRange({ startIndex: 1.5, endIndex: 4 }), DocIndexError); // non-integer
});

test('document ids come out of URLs and bare ids alike', () => {
  const id = '1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789';
  assert.equal(parseDocumentId(`https://docs.google.com/document/d/${id}/edit?tab=t.0`), id);
  assert.equal(parseDocumentId(id), id);
  assert.throws(() => parseDocumentId('nope'), DocIndexError);
});

// ---------------------------------------------------------------------------
// Tab stamping
//
// injectTabId is what makes a request act on the chosen tab rather than the
// first. It is exercised here through the same shapes the tools emit.
// ---------------------------------------------------------------------------

import { injectTabIdForTest as injectTabId } from '../dist/tools/docs.js';

test('a tabId is stamped onto every location-bearing field', () => {
  assert.deepEqual(
    injectTabId({ insertText: { text: 'x', location: { index: 5 } } }, 't.1'),
    { insertText: { text: 'x', location: { index: 5, tabId: 't.1' } } },
  );
  assert.deepEqual(
    injectTabId({ deleteContentRange: { range: { startIndex: 1, endIndex: 4 } } }, 't.2'),
    { deleteContentRange: { range: { startIndex: 1, endIndex: 4, tabId: 't.2' } } },
  );
  assert.deepEqual(
    injectTabId({ insertText: { text: 'x', endOfSegmentLocation: {} } }, 't.3'),
    { insertText: { text: 'x', endOfSegmentLocation: { tabId: 't.3' } } },
  );
});

test('replaceAllText is scoped by tabsCriteria, which it alone uses', () => {
  const stamped = injectTabId(
    { replaceAllText: { containsText: { text: 'a' }, replaceText: 'b' } },
    't.9',
  );
  assert.deepEqual(stamped.replaceAllText.tabsCriteria, { tabIds: ['t.9'] });
});

test('an explicit tabsCriteria from the caller is left alone', () => {
  const stamped = injectTabId(
    { replaceAllText: { containsText: { text: 'a' }, tabsCriteria: { tabIds: ['mine'] } } },
    't.9',
  );
  assert.deepEqual(stamped.replaceAllText.tabsCriteria, { tabIds: ['mine'] });
});

test('stamping does not mutate the caller’s request object', () => {
  const original = { insertText: { text: 'x', location: { index: 5 } } };
  injectTabId(original, 't.1');
  assert.equal(original.insertText.location.tabId, undefined);
});

test('a request with no location is returned untouched', () => {
  const request = { createNamedRange: { name: 'x' } };
  assert.deepEqual(injectTabId(request, 't.1'), request);
});

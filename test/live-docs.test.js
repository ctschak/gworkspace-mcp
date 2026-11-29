/**
 * Live Docs smoke tests. Creates a scratch document, exercises every Docs tool
 * against it, and deletes it. Never touches an existing document.
 *
 *   GSHEETS_LIVE_TEST=1 node --test test/live-docs.test.js
 */

import test from 'node:test';
import assert from 'node:assert/strict';

const enabled = process.env.GSHEETS_LIVE_TEST === '1';
const skip = enabled ? false : 'set GSHEETS_LIVE_TEST=1 to run live tests';

const context = { config: { readOnly: false, allowedIds: [] } };
let documentId;
let documentUrl;

function payload(response) {
  assert.equal(response.isError, undefined, response.content[0]?.text);
  return JSON.parse(response.content[0].text);
}

test('create a scratch document', { skip }, async () => {
  const { docsCreate } = await import('../dist/tools/docs.js');
  const result = payload(
    await docsCreate(context, {
      title: `gworkspace-mcp smoke ${new Date().toISOString()}`,
      text: 'Introduction\nThe quick brown fox jumps over the lazy dog.\nConclusion\n',
    }),
  );
  documentId = result.documentId;
  documentUrl = result.documentUrl;
  assert.ok(documentId, 'no documentId returned');
});

test('read returns the document text', { skip }, async () => {
  const { docsRead } = await import('../dist/tools/docs.js');
  const result = payload(await docsRead({ document: documentUrl }));
  assert.match(result.text, /quick brown fox/);
  assert.equal(result.truncated, false);
});

test('find returns index ranges that map to the right text', { skip }, async () => {
  const { docsFind, docsRead } = await import('../dist/tools/docs.js');
  const found = payload(await docsFind({ document: documentId, text: 'brown fox' }));
  assert.equal(found.matches, 1);
  const { startIndex, endIndex } = found.ranges[0];

  // Read back exactly that slice; it must be the text we searched for.
  const slice = payload(await docsRead({ document: documentId, startIndex, endIndex }));
  assert.match(slice.text, /brown fox/);
});

test('dryRun sends nothing', { skip }, async () => {
  const { docsReplace, docsRead } = await import('../dist/tools/docs.js');
  const result = payload(
    await docsReplace(context, {
      document: documentId,
      dryRun: true,
      replacements: [{ find: 'quick', replace: 'SHOULD_NOT_APPEAR' }],
    }),
  );
  assert.equal(result.dryRun, true);

  const after = payload(await docsRead({ document: documentId }));
  assert.doesNotMatch(after.text, /SHOULD_NOT_APPEAR/);
});

test('replace_text changes wording without indices', { skip }, async () => {
  const { docsReplace, docsRead } = await import('../dist/tools/docs.js');
  payload(
    await docsReplace(context, {
      document: documentId,
      replacements: [{ find: 'quick brown fox', replace: 'slow green turtle' }],
    }),
  );
  const after = payload(await docsRead({ document: documentId }));
  assert.match(after.text, /slow green turtle/);
  assert.doesNotMatch(after.text, /quick brown fox/);
});

test('multiple insertions in one batch land in the right places', { skip }, async () => {
  const { docsInsert, docsRead } = await import('../dist/tools/docs.js');
  // Two insertions at different anchors. If they were applied front-to-back,
  // the second would land at a stale index and corrupt the text.
  payload(
    await docsInsert(context, {
      document: documentId,
      insertions: [
        { text: ' [ONE]', location: { at: 'afterText', text: 'Introduction' } },
        { text: ' [TWO]', location: { at: 'afterText', text: 'Conclusion' } },
      ],
    }),
  );
  const after = payload(await docsRead({ document: documentId }));
  assert.match(after.text, /Introduction \[ONE\]/, 'first insertion misplaced');
  assert.match(after.text, /Conclusion \[TWO\]/, 'second insertion misplaced — index drift');
});

test('formatting applies to a found range', { skip }, async () => {
  const { docsFind, docsFormat } = await import('../dist/tools/docs.js');
  const found = payload(await docsFind({ document: documentId, text: 'Introduction' }));
  const { startIndex, endIndex } = found.ranges[0];

  payload(
    await docsFormat(context, {
      document: documentId,
      operations: [
        { op: 'paragraph', startIndex, endIndex, namedStyle: 'HEADING_1' },
        { op: 'text', startIndex, endIndex, bold: true, foregroundColor: '#1a73e8' },
      ],
    }),
  );

  const { docsDescribe } = await import('../dist/tools/docs.js');
  const outline = payload(await docsDescribe({ document: documentId }));
  assert.ok(
    outline.headings.some((heading) => heading.text.startsWith('Introduction') && heading.style === 'HEADING_1'),
    'heading style did not apply',
  );
});

test('describe reports the outline', { skip }, async () => {
  const { docsDescribe } = await import('../dist/tools/docs.js');
  const result = payload(await docsDescribe({ document: documentId }));
  assert.ok(result.body.characters > 0);
  assert.ok(result.headings.length >= 1);
  assert.equal(typeof result.revisionId, 'string');
});

test('a table is inserted and populated', { skip }, async () => {
  const { docsTable, docsDescribe, docsRead } = await import('../dist/tools/docs.js');
  payload(
    await docsTable(context, {
      document: documentId,
      rows: 2,
      columns: 2,
      values: [['Name', 'Value'], ['alpha', '42']],
    }),
  );

  const outline = payload(await docsDescribe({ document: documentId }));
  assert.equal(outline.tables.length, 1);
  assert.equal(outline.tables[0].rows, 2);

  const text = payload(await docsRead({ document: documentId })).text;
  for (const cell of ['Name', 'Value', 'alpha', '42']) {
    assert.ok(text.includes(cell), `table cell "${cell}" missing`);
  }
});

test('delete removes a found range', { skip }, async () => {
  const { docsFind, docsDelete, docsRead } = await import('../dist/tools/docs.js');
  const found = payload(await docsFind({ document: documentId, text: ' [ONE]' }));
  assert.equal(found.matches, 1);
  payload(await docsDelete(context, { document: documentId, ranges: found.ranges }));

  const after = payload(await docsRead({ document: documentId }));
  assert.doesNotMatch(after.text, /\[ONE\]/);
});

test('the raw hatch reaches what the wrappers do not', { skip }, async () => {
  const { docsBatchUpdateRaw, docsRead } = await import('../dist/tools/docs.js');
  // A named-range bookmark is outside the grouped tools entirely.
  const result = payload(
    await docsBatchUpdateRaw(context, {
      document: documentId,
      requests: [{ createNamedRange: { name: 'smoke', range: { startIndex: 1, endIndex: 5 } } }],
    }),
  );
  assert.equal(result.applied, 1);
  assert.ok(result.replies[0]?.createNamedRange, 'no named range id returned');
});

test('read-only mode refuses Docs writes', { skip }, async () => {
  const { docsReplace } = await import('../dist/tools/docs.js');
  await assert.rejects(
    () => docsReplace({ config: { readOnly: true, allowedIds: [] } }, {
      document: documentId,
      replacements: [{ find: 'a', replace: 'b' }],
    }),
    /read-only/,
  );
});

test('delete the scratch document', { skip }, async () => {
  const { deleteOwnFile } = await import('../dist/drive.js');
  await deleteOwnFile(documentId);
});

// ---------------------------------------------------------------------------
// Tabs
//
// The API has no request for creating a tab, so a genuinely multi-tab document
// cannot be built here. These cover what can be: that a normal document reports
// exactly one real tab, that reads and writes target it explicitly, and that
// naming a tab that does not exist fails loudly rather than defaulting.
// ---------------------------------------------------------------------------

test('a document reports its tabs, with the acted-on one marked', { skip }, async () => {
  const { docsCreate, docsDescribe } = await import('../dist/tools/docs.js');
  const made = payload(await docsCreate(context, { title: `tabs probe ${Date.now()}`, text: 'body text\n' }));
  const outline = payload(await docsDescribe({ document: made.documentId }));

  assert.equal(outline.tabs.length, 1, 'a fresh document should report exactly one tab');
  assert.ok(outline.tabs[0].tabId, 'tabId must be populated — this was the multi-tab bug');
  assert.equal(outline.tabs[0].selected, true);
  assert.equal(outline.multiTabNote, undefined, 'single-tab documents get no multi-tab warning');

  const { deleteOwnFile } = await import('../dist/drive.js');
  await deleteOwnFile(made.documentId);
});

test('an explicit tab is honoured for reads and writes', { skip }, async () => {
  const { docsCreate, docsDescribe, docsRead, docsReplace } = await import('../dist/tools/docs.js');
  const made = payload(await docsCreate(context, { title: `tabs rw ${Date.now()}`, text: 'alpha\n' }));
  const tabId = payload(await docsDescribe({ document: made.documentId })).tabs[0].tabId;

  const read = payload(await docsRead({ document: made.documentId, tab: tabId }));
  assert.match(read.text, /alpha/);
  assert.equal(read.tab.tabId, tabId);

  const written = payload(
    await docsReplace(context, {
      document: made.documentId,
      tab: tabId,
      replacements: [{ find: 'alpha', replace: 'beta' }],
    }),
  );
  assert.equal(written.tab.tabId, tabId);
  assert.match(payload(await docsRead({ document: made.documentId })).text, /beta/);

  const { deleteOwnFile } = await import('../dist/drive.js');
  await deleteOwnFile(made.documentId);
});

test('an unknown tab is refused, and the error lists the real ones', { skip }, async () => {
  const { docsCreate, docsRead } = await import('../dist/tools/docs.js');
  const made = payload(await docsCreate(context, { title: `tabs bad ${Date.now()}`, text: 'x\n' }));

  await assert.rejects(
    () => docsRead({ document: made.documentId, tab: 'no-such-tab' }),
    (error) => {
      assert.match(error.message, /no tab "no-such-tab"/);
      assert.match(error.message, /Tabs:/);
      return true;
    },
  );

  const { deleteOwnFile } = await import('../dist/drive.js');
  await deleteOwnFile(made.documentId);
});

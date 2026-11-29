/**
 * Google Docs tools.
 *
 * Same three tiers as the Sheets side — discovery, content, structure, plus a
 * raw escape hatch — and the same guards. The one genuinely different problem
 * is that Docs addresses everything by a document-wide character index, and
 * every edit shifts the indices after it. `docindex.ts` carries that logic;
 * `runDocsBatch` applies it to every mutation that passes through here.
 */

import { z } from 'zod';
import { docs as docsApi, type docs_v1 } from '@googleapis/docs';
import { getAuthClient } from '../auth.js';
import { withRetry, assertWritable, type ServerConfig } from '../client.js';
import { recordWrite } from '../audit.js';
import {
  parseDocumentId,
  collectTextRuns,
  runsToText,
  findRanges,
  orderForBatch,
  hasIndexHazard,
  assertValidRange,
  type TextRun,
} from '../docindex.js';
import { json, type ToolContext, type ToolResponse } from './common.js';

type Docs = docs_v1.Docs;

const clientCache = new Map<string, Docs>();

async function getDocsClient(account?: string): Promise<{ docs: Docs; account: string }> {
  const { client, account: resolved } = await getAuthClient(account);
  const cached = clientCache.get(resolved);
  if (cached !== undefined) return { docs: cached, account: resolved };
  const docs = docsApi({ version: 'v1', auth: client });
  clientCache.set(resolved, docs);
  return { docs, account: resolved };
}

const baseDocArgs = {
  document: z.string().describe('Document URL or file id. Both accepted.'),
  account: z.string().optional().describe('Google account to act as. Optional when one is authorised or a default is set.'),
};

const tabArg = {
  tab: z
    .string()
    .optional()
    .describe(
      'Tab id or title, for documents with several tabs. Reads default to the first tab; writes to a multi-tab document REQUIRE this rather than guessing. Get ids from docs_describe.',
    ),
};

const dryRunArg = {
  dryRun: z
    .boolean()
    .optional()
    .describe('Return the exact requests that would be sent, in the order they would be applied, and send nothing.'),
};

/**
 * Tab handling.
 *
 * A Google Doc may contain several tabs, each with its own independent body,
 * nested arbitrarily. The API makes the two views mutually exclusive:
 * `documents.get` returns `body` (the first tab only) and no `tabs` field,
 * unless `includeTabsContent` is set, in which case `body` is absent and every
 * tab's content lives under `tabs[].documentTab.body`.
 *
 * This server always asks for tabs. Reading defaults to the first tab and says
 * so; writing to a multi-tab document without naming one is refused, for the
 * same reason an ambiguous account is refused in auth.ts — silently editing the
 * wrong tab is worse than an error the caller can act on.
 */

export interface TabInfo {
  tabId: string;
  title: string;
  index: number;
  nestingLevel: number;
  parentTabId?: string;
  body: unknown[];
}

/** Flatten the tab tree, depth-first, so nested tabs are addressable too. */
function flattenTabs(tabs: docs_v1.Schema$Tab[] | undefined, level = 0): TabInfo[] {
  const flat: TabInfo[] = [];
  for (const tab of tabs ?? []) {
    const properties = tab.tabProperties ?? {};
    flat.push({
      tabId: properties.tabId ?? '',
      title: properties.title ?? '',
      index: properties.index ?? 0,
      nestingLevel: level,
      ...(properties.parentTabId != null && { parentTabId: properties.parentTabId }),
      body: tab.documentTab?.body?.content ?? [],
    });
    flat.push(...flattenTabs(tab.childTabs ?? undefined, level + 1));
  }
  return flat;
}

async function loadDocument(docs: Docs, documentId: string): Promise<docs_v1.Schema$Document> {
  const response = await withRetry('documents.get', () =>
    docs.documents.get({ documentId, includeTabsContent: true }),
  );
  return response.data;
}

/** Tab metadata without any body content — cheap enough to call before a write. */
async function loadTabs(docs: Docs, documentId: string): Promise<TabInfo[]> {
  const response = await withRetry('documents.get (tabs)', () =>
    docs.documents.get({
      documentId,
      includeTabsContent: true,
      fields: 'tabs(tabProperties,childTabs(tabProperties,childTabs(tabProperties)))',
    }),
  );
  return flattenTabs(response.data.tabs ?? undefined);
}

function describeTabs(tabs: TabInfo[]): string {
  return tabs.map((tab) => `"${tab.title}" (tabId ${tab.tabId})`).join(', ');
}

/**
 * Choose the tab to act on. Reads may default to the first; writes may not,
 * when there is more than one.
 */
function selectTab(tabs: TabInfo[], requested: string | undefined, forWriting: boolean): TabInfo | undefined {
  if (tabs.length === 0) return undefined; // older single-tab document shape

  if (requested !== undefined) {
    const match =
      tabs.find((tab) => tab.tabId === requested) ??
      tabs.find((tab) => tab.title === requested) ??
      tabs.find((tab) => tab.title.toLowerCase() === requested.toLowerCase());
    if (match === undefined) {
      throw new Error(`no tab "${requested}" in this document. Tabs: ${describeTabs(tabs)}`);
    }
    return match;
  }

  if (tabs.length > 1 && forWriting) {
    throw new Error(
      `this document has ${tabs.length} tabs and none was named — refusing to guess which to edit. ` +
        `Pass tab. Tabs: ${describeTabs(tabs)}`,
    );
  }
  return tabs[0];
}

/**
 * Stamp a tabId onto every location-bearing field of a request.
 *
 * Doing it here rather than in each builder means the grouped tools and the raw
 * escape hatch get identical treatment, and a request shape added later cannot
 * quietly miss it.
 */
function injectTabId(request: Record<string, unknown>, tabId: string): Record<string, unknown> {
  const [kind] = Object.keys(request);
  if (kind === undefined) return request;
  const body = request[kind];
  if (typeof body !== 'object' || body === null) return request;

  const copy: Record<string, unknown> = { ...(body as Record<string, unknown>) };
  for (const key of ['location', 'range', 'tableRange', 'cellLocation', 'endOfSegmentLocation']) {
    const value = copy[key];
    if (typeof value === 'object' && value !== null) {
      copy[key] = { ...(value as Record<string, unknown>), tabId };
    }
  }
  // replaceAllText scopes by criteria rather than a location.
  if (kind === 'replaceAllText' && copy['tabsCriteria'] === undefined) {
    copy['tabsCriteria'] = { tabIds: [tabId] };
  }
  return { [kind]: copy };
}

/** Text runs for a document, from the chosen tab. */
function bodyRuns(document: docs_v1.Schema$Document, tabId?: string): TextRun[] {
  const tabs = flattenTabs(document.tabs ?? undefined);
  if (tabs.length === 0) return collectTextRuns(document.body?.content ?? []);
  const tab = selectTab(tabs, tabId, false);
  return collectTextRuns(tab?.body ?? []);
}

/** The structural content of the chosen tab, for outline building. */
function bodyContent(document: docs_v1.Schema$Document, tabId?: string): unknown[] {
  const tabs = flattenTabs(document.tabs ?? undefined);
  if (tabs.length === 0) return document.body?.content ?? [];
  return selectTab(tabs, tabId, false)?.body ?? [];
}

/**
 * Apply a Docs batchUpdate with the write guards, dryRun and the audit log.
 *
 * Requests are reordered back-to-front before sending so that one edit cannot
 * invalidate the indices another was measured against. The reordering is
 * reported, because a caller who wrote requests in reading order deserves to
 * see that they were not sent in that order.
 */
async function runDocsBatch(
  context: ToolContext,
  tool: string,
  args: { document: string; account?: string; dryRun?: boolean; tab?: string },
  requests: Array<Record<string, unknown>>,
  knownTabs?: TabInfo[],
): Promise<ToolResponse> {
  const documentId = parseDocumentId(args.document);
  assertWritable(context.config, documentId);
  if (requests.length === 0) throw new Error(`${tool}: no operations given — nothing to do`);

  // Resolve the tab before anything is sent. On a multi-tab document with no
  // tab named, this throws rather than editing the first one by default.
  const { docs: docsForTabs } = await getDocsClient(args.account);
  const tabs = knownTabs ?? (await loadTabs(docsForTabs, documentId));
  const tab = selectTab(tabs, args.tab, true);

  const stamped = tab === undefined ? requests : requests.map((request) => injectTabId(request, tab.tabId));
  const ordered = orderForBatch(stamped);
  const reordered = hasIndexHazard(stamped) && ordered.some((request, i) => request !== stamped[i]);

  if (args.dryRun === true) {
    return json({
      dryRun: true,
      wouldCall: 'documents.batchUpdate',
      documentId,
      ...(tab !== undefined && { tab: { tabId: tab.tabId, title: tab.title } }),
      impact: {
        requestCount: ordered.length,
        operations: ordered.map((r, i) => `#${i + 1} ${Object.keys(r)[0] ?? 'unknown'}`),
        ...(reordered && {
          note: 'requests were reordered back-to-front so earlier edits cannot shift the indices later ones rely on',
        }),
      },
      request: { requests: ordered },
    });
  }

  const { docs, account } = await getDocsClient(args.account);
  const response = await withRetry(`documents.batchUpdate (${tool})`, () =>
    docs.documents.batchUpdate({ documentId, requestBody: { requests: ordered as never } }),
  );

  await recordWrite({ tool, account, spreadsheetId: documentId, requests: ordered.length });

  return json({
    documentId,
    account,
    ...(tab !== undefined && { tab: { tabId: tab.tabId, title: tab.title } }),
    applied: ordered.length,
    ...(reordered && { note: 'requests were applied back-to-front to keep indices valid' }),
    replies: (response.data.replies ?? []).filter((reply) => Object.keys(reply).length > 0),
  });
}

// ---------------------------------------------------------------------------
// Tier 1 — discovery
// ---------------------------------------------------------------------------

export const docsDescribeSchema = { ...baseDocArgs, ...tabArg };

export async function docsDescribe(args: {
  document: string;
  account?: string;
  tab?: string;
}): Promise<ToolResponse> {
  const documentId = parseDocumentId(args.document);
  const { docs, account } = await getDocsClient(args.account);
  const document = await loadDocument(docs, documentId);
  const allTabs = flattenTabs(document.tabs ?? undefined);
  const selected = selectTab(allTabs, args.tab, false);
  const content = bodyContent(document, args.tab) as docs_v1.Schema$StructuralElement[];

  const headings: Array<{ text: string; style: string; startIndex: number; endIndex: number }> = [];
  let paragraphs = 0;
  const tables: Array<{ rows: number; columns: number; startIndex: number; endIndex: number }> = [];

  for (const raw of content) {
    const element = raw as docs_v1.Schema$StructuralElement;
    if (element.paragraph !== undefined && element.paragraph !== null) {
      paragraphs += 1;
      const style = element.paragraph.paragraphStyle?.namedStyleType ?? 'NORMAL_TEXT';
      if (style.startsWith('HEADING') || style === 'TITLE' || style === 'SUBTITLE') {
        const text = (element.paragraph.elements ?? [])
          .map((run) => run.textRun?.content ?? '')
          .join('')
          .trim();
        if (text !== '') {
          headings.push({
            text,
            style,
            startIndex: element.startIndex ?? 0,
            endIndex: element.endIndex ?? 0,
          });
        }
      }
    }
    if (element.table !== undefined && element.table !== null) {
      tables.push({
        rows: element.table.rows ?? 0,
        columns: element.table.columns ?? 0,
        startIndex: element.startIndex ?? 0,
        endIndex: element.endIndex ?? 0,
      });
    }
  }

  const runs = bodyRuns(document, args.tab);
  const text = runsToText(runs);
  const end = content.at(-1)?.endIndex ?? 1;

  return json({
    documentId,
    title: document.title ?? '',
    account,
    revisionId: document.revisionId ?? '',
    body: {
      startIndex: 1,
      endIndex: end,
      characters: text.length,
      words: text.split(/\s+/).filter((word) => word !== '').length,
      paragraphs,
    },
    headings,
    tables,
    namedStyles: (document.namedStyles?.styles ?? []).map((style) => style.namedStyleType ?? '').filter(Boolean),
    inlineObjects: Object.keys(document.inlineObjects ?? {}).length,
    // Every tab, so a caller can address one. The outline above describes only
    // the selected tab — each tab has its own independent body and index space.
    tabs: allTabs.map((tab) => ({
      tabId: tab.tabId,
      title: tab.title,
      index: tab.index,
      nestingLevel: tab.nestingLevel,
      ...(tab.parentTabId !== undefined && { parentTabId: tab.parentTabId }),
      selected: tab.tabId === selected?.tabId,
    })),
    ...(allTabs.length > 1 && {
      multiTabNote: `This document has ${allTabs.length} tabs; the outline above is for "${selected?.title}". Each tab has its own index space. Writes must name a tab.`,
    }),
    hint: 'Indices are UTF-16 offsets within a tab, end-exclusive. They shift on every edit — re-read after writing, or let docs_replace_text work by text rather than index.',
  });
}

// ---------------------------------------------------------------------------
// Tier 2 — content
// ---------------------------------------------------------------------------

export const docsReadSchema = {
  ...baseDocArgs,
  ...tabArg,
  startIndex: z.number().int().optional().describe('Start of the slice to return. Default: the whole body.'),
  endIndex: z.number().int().optional().describe('End of the slice, exclusive.'),
  maxChars: z.number().int().positive().optional().describe('Character cap. Default 50000.'),
  withIndices: z
    .boolean()
    .optional()
    .describe('Also return per-run index boundaries, for targeting later edits precisely.'),
};

export async function docsRead(args: {
  document: string;
  account?: string;
  tab?: string;
  startIndex?: number;
  endIndex?: number;
  maxChars?: number;
  withIndices?: boolean;
}): Promise<ToolResponse> {
  const documentId = parseDocumentId(args.document);
  const { docs, account } = await getDocsClient(args.account);
  const document = await loadDocument(docs, documentId);
  const allTabs = flattenTabs(document.tabs ?? undefined);
  const selected = selectTab(allTabs, args.tab, false);
  const allRuns = bodyRuns(document, args.tab);

  const from = args.startIndex ?? 1;
  const to = args.endIndex ?? Number.MAX_SAFE_INTEGER;
  const runs = allRuns.filter((run) => run.endIndex > from && run.startIndex < to);

  const cap = args.maxChars ?? 50_000;
  let text = runsToText(runs);
  const fullLength = text.length;
  const truncated = fullLength > cap;
  if (truncated) text = text.slice(0, cap);

  return json({
    documentId,
    title: document.title ?? '',
    account,
    ...(selected !== undefined && { tab: { tabId: selected.tabId, title: selected.title } }),
    ...(allTabs.length > 1 && {
      otherTabs: allTabs.filter((tab) => tab.tabId !== selected?.tabId).map((tab) => tab.title),
      multiTabNote: `Showing tab "${selected?.title}" of ${allTabs.length}. Text in the other tabs is NOT included.`,
    }),
    range: { startIndex: from, endIndex: args.endIndex ?? (allRuns.at(-1)?.endIndex ?? 1) },
    characters: fullLength,
    truncated,
    ...(truncated && {
      note: `returned the first ${cap} of ${fullLength} characters; request a startIndex past this slice to continue`,
    }),
    text,
    ...(args.withIndices === true && {
      runs: runs.map((run) => ({ startIndex: run.startIndex, endIndex: run.endIndex, text: run.text })),
    }),
  });
}

export const docsFindSchema = {
  ...baseDocArgs,
  ...tabArg,
  text: z.string().min(1).describe('Exact text to locate.'),
  limit: z.number().int().positive().optional().describe('Maximum matches to return. Default 50.'),
};

/**
 * Locate text and return document ranges for it — the safe way to get indices,
 * since they are measured immediately before use rather than guessed.
 */
export async function docsFind(args: {
  document: string;
  account?: string;
  tab?: string;
  text: string;
  limit?: number;
}): Promise<ToolResponse> {
  const documentId = parseDocumentId(args.document);
  const { docs, account } = await getDocsClient(args.account);
  const document = await loadDocument(docs, documentId);
  const allTabs = flattenTabs(document.tabs ?? undefined);
  const selected = selectTab(allTabs, args.tab, false);
  const matches = findRanges(bodyRuns(document, args.tab), args.text, args.limit ?? 50);

  return json({
    documentId,
    account,
    ...(selected !== undefined && { tab: { tabId: selected.tabId, title: selected.title } }),
    search: args.text,
    matches: matches.length,
    ranges: matches,
    ...(allTabs.length > 1 && {
      multiTabNote: `Searched only tab "${selected?.title}" of ${allTabs.length}. Pass tab to search another; there is no cross-tab search.`,
    }),
    ...(matches.length > 0 && {
      hint: 'These indices are valid only until the next edit. Apply edits in one batch — they are reordered back-to-front automatically — or re-run this after each write.',
    }),
  });
}

const insertLocation = z.discriminatedUnion('at', [
  z.object({ at: z.literal('index'), index: z.number().int().min(1) }),
  z.object({ at: z.literal('end') }),
  z.object({
    at: z.literal('afterText'),
    text: z.string().min(1).describe('Insert immediately after the first occurrence of this text.'),
  }),
  z.object({
    at: z.literal('beforeText'),
    text: z.string().min(1).describe('Insert immediately before the first occurrence of this text.'),
  }),
]);

export const docsInsertSchema = {
  ...baseDocArgs,
  ...tabArg,
  ...dryRunArg,
  insertions: z
    .array(z.object({ text: z.string().min(1), location: insertLocation }))
    .min(1)
    .describe('Text insertions. Applied back-to-front so earlier ones cannot shift later indices.'),
};

export async function docsInsert(
  context: ToolContext,
  args: {
    document: string;
    account?: string;
    tab?: string;
    dryRun?: boolean;
    insertions: Array<{ text: string; location: z.infer<typeof insertLocation> }>;
  },
): Promise<ToolResponse> {
  const documentId = parseDocumentId(args.document);
  const { docs } = await getDocsClient(args.account);

  // Text anchors must be resolved against the document as it stands now.
  const needsDocument = args.insertions.some(
    (insertion) => insertion.location.at === 'afterText' || insertion.location.at === 'beforeText',
  );
  const runs = needsDocument ? bodyRuns(await loadDocument(docs, documentId), args.tab) : [];

  const requests = args.insertions.map((insertion): Record<string, unknown> => {
    const { location, text } = insertion;
    if (location.at === 'end') {
      return { insertText: { text, endOfSegmentLocation: {} } };
    }
    if (location.at === 'index') {
      return { insertText: { text, location: { index: location.index } } };
    }
    const match = findRanges(runs, location.text, 1)[0];
    if (match === undefined) {
      throw new Error(`cannot insert ${location.at} "${location.text}": text not found in the document`);
    }
    const index = location.at === 'afterText' ? match.endIndex : match.startIndex;
    return { insertText: { text, location: { index } } };
  });

  return runDocsBatch(context, 'docs_insert', args, requests);
}

export const docsReplaceSchema = {
  ...baseDocArgs,
  ...tabArg,
  ...dryRunArg,
  replacements: z
    .array(
      z.object({
        find: z.string().min(1),
        replace: z.string(),
        matchCase: z.boolean().optional(),
      }),
    )
    .min(1)
    .describe('Text replacements. These carry no indices, so they are immune to index drift.'),
};

export async function docsReplace(
  context: ToolContext,
  args: {
    document: string;
    account?: string;
    tab?: string;
    dryRun?: boolean;
    replacements: Array<{ find: string; replace: string; matchCase?: boolean }>;
  },
): Promise<ToolResponse> {
  const requests = args.replacements.map((replacement) => ({
    replaceAllText: {
      containsText: { text: replacement.find, matchCase: replacement.matchCase ?? false },
      replaceText: replacement.replace,
    },
  }));
  return runDocsBatch(context, 'docs_replace_text', args, requests);
}

export const docsDeleteSchema = {
  ...baseDocArgs,
  ...tabArg,
  ...dryRunArg,
  ranges: z
    .array(z.object({ startIndex: z.number().int().min(1), endIndex: z.number().int().min(1) }))
    .min(1)
    .describe('Ranges to delete, end-exclusive. Get them from docs_find or docs_read withIndices.'),
};

export async function docsDelete(
  context: ToolContext,
  args: {
    document: string;
    account?: string;
    tab?: string;
    dryRun?: boolean;
    ranges: Array<{ startIndex: number; endIndex: number }>;
  },
): Promise<ToolResponse> {
  for (const range of args.ranges) assertValidRange(range, 'delete range');
  const requests = args.ranges.map((range) => ({ deleteContentRange: { range } }));
  return runDocsBatch(context, 'docs_delete', args, requests);
}

// ---------------------------------------------------------------------------
// Tier 3 — structure and style
// ---------------------------------------------------------------------------

const hexColor = z.string().regex(/^#?[0-9a-fA-F]{6}$/);

function toRgb(hex: string): { color: { rgbColor: { red: number; green: number; blue: number } } } {
  const value = hex.replace('#', '');
  return {
    color: {
      rgbColor: {
        red: Number.parseInt(value.slice(0, 2), 16) / 255,
        green: Number.parseInt(value.slice(2, 4), 16) / 255,
        blue: Number.parseInt(value.slice(4, 6), 16) / 255,
      },
    },
  };
}

const formatOperation = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('text'),
    startIndex: z.number().int().min(1),
    endIndex: z.number().int().min(1),
    bold: z.boolean().optional(),
    italic: z.boolean().optional(),
    underline: z.boolean().optional(),
    strikethrough: z.boolean().optional(),
    fontSize: z.number().positive().optional().describe('Point size.'),
    fontFamily: z.string().optional(),
    foregroundColor: hexColor.optional(),
    backgroundColor: hexColor.optional(),
    link: z.string().url().optional(),
  }),
  z.object({
    op: z.literal('paragraph'),
    startIndex: z.number().int().min(1),
    endIndex: z.number().int().min(1),
    namedStyle: z
      .enum(['NORMAL_TEXT', 'TITLE', 'SUBTITLE', 'HEADING_1', 'HEADING_2', 'HEADING_3', 'HEADING_4', 'HEADING_5', 'HEADING_6'])
      .optional(),
    alignment: z.enum(['START', 'CENTER', 'END', 'JUSTIFIED']).optional(),
    lineSpacing: z.number().positive().optional().describe('100 is single spacing.'),
    spaceAbove: z.number().nonnegative().optional().describe('Points.'),
    spaceBelow: z.number().nonnegative().optional().describe('Points.'),
  }),
  z.object({
    op: z.literal('bullets'),
    startIndex: z.number().int().min(1),
    endIndex: z.number().int().min(1),
    preset: z
      .enum(['BULLET_DISC_CIRCLE_SQUARE', 'NUMBERED_DECIMAL_ALPHA_ROMAN', 'BULLET_ARROW_DIAMOND_DISC'])
      .optional(),
  }),
  z.object({
    op: z.literal('removeBullets'),
    startIndex: z.number().int().min(1),
    endIndex: z.number().int().min(1),
  }),
]);

export const docsFormatSchema = {
  ...baseDocArgs,
  ...tabArg,
  ...dryRunArg,
  operations: z.array(formatOperation).min(1).describe('Formatting operations over index ranges.'),
};

export async function docsFormat(
  context: ToolContext,
  args: {
    document: string;
    account?: string;
    tab?: string;
    dryRun?: boolean;
    operations: Array<z.infer<typeof formatOperation>>;
  },
): Promise<ToolResponse> {
  const requests = args.operations.map((operation): Record<string, unknown> => {
    const range = { startIndex: operation.startIndex, endIndex: operation.endIndex };
    assertValidRange(range, `${operation.op} operation`);

    switch (operation.op) {
      case 'text': {
        const textStyle: Record<string, unknown> = {};
        const fields: string[] = [];
        const set = (key: string, value: unknown): void => {
          textStyle[key] = value;
          fields.push(key);
        };
        if (operation.bold !== undefined) set('bold', operation.bold);
        if (operation.italic !== undefined) set('italic', operation.italic);
        if (operation.underline !== undefined) set('underline', operation.underline);
        if (operation.strikethrough !== undefined) set('strikethrough', operation.strikethrough);
        if (operation.fontSize !== undefined) set('fontSize', { magnitude: operation.fontSize, unit: 'PT' });
        if (operation.fontFamily !== undefined) set('weightedFontFamily', { fontFamily: operation.fontFamily });
        if (operation.foregroundColor !== undefined) set('foregroundColor', toRgb(operation.foregroundColor));
        if (operation.backgroundColor !== undefined) set('backgroundColor', toRgb(operation.backgroundColor));
        if (operation.link !== undefined) set('link', { url: operation.link });
        if (fields.length === 0) throw new Error('text operation sets nothing');
        // A precise mask is what stops this wiping styling the caller never mentioned.
        return { updateTextStyle: { range, textStyle, fields: fields.join(',') } };
      }

      case 'paragraph': {
        const paragraphStyle: Record<string, unknown> = {};
        const fields: string[] = [];
        if (operation.namedStyle !== undefined) {
          paragraphStyle['namedStyleType'] = operation.namedStyle;
          fields.push('namedStyleType');
        }
        if (operation.alignment !== undefined) {
          paragraphStyle['alignment'] = operation.alignment;
          fields.push('alignment');
        }
        if (operation.lineSpacing !== undefined) {
          paragraphStyle['lineSpacing'] = operation.lineSpacing;
          fields.push('lineSpacing');
        }
        if (operation.spaceAbove !== undefined) {
          paragraphStyle['spaceAbove'] = { magnitude: operation.spaceAbove, unit: 'PT' };
          fields.push('spaceAbove');
        }
        if (operation.spaceBelow !== undefined) {
          paragraphStyle['spaceBelow'] = { magnitude: operation.spaceBelow, unit: 'PT' };
          fields.push('spaceBelow');
        }
        if (fields.length === 0) throw new Error('paragraph operation sets nothing');
        return { updateParagraphStyle: { range, paragraphStyle, fields: fields.join(',') } };
      }

      case 'bullets':
        return {
          createParagraphBullets: {
            range,
            bulletPreset: operation.preset ?? 'BULLET_DISC_CIRCLE_SQUARE',
          },
        };

      case 'removeBullets':
        return { deleteParagraphBullets: { range } };
    }
  });

  return runDocsBatch(context, 'docs_format', args, requests);
}

export const docsTableSchema = {
  ...baseDocArgs,
  ...tabArg,
  ...dryRunArg,
  rows: z.number().int().positive(),
  columns: z.number().int().positive(),
  index: z.number().int().min(1).optional().describe('Where to insert. Omit to append at the end of the body.'),
  values: z
    .array(z.array(z.string()))
    .optional()
    .describe('Cell text, row-major. Written in a second pass after the table exists, since cell indices are not known until then.'),
};

/**
 * Insert a table, optionally populating it.
 *
 * Populating needs two round trips: cell indices do not exist until the table
 * does, so the table is created, the document re-read, and the cells filled
 * back-to-front. Stated plainly because it costs an extra API call.
 */
export async function docsTable(
  context: ToolContext,
  args: {
    document: string;
    account?: string;
    tab?: string;
    dryRun?: boolean;
    rows: number;
    columns: number;
    index?: number;
    values?: string[][];
  },
): Promise<ToolResponse> {
  const insert: Record<string, unknown> = {
    insertTable: {
      rows: args.rows,
      columns: args.columns,
      ...(args.index === undefined ? { endOfSegmentLocation: {} } : { location: { index: args.index } }),
    },
  };

  if (args.dryRun === true || args.values === undefined) {
    return runDocsBatch(context, 'docs_table', args, [insert]);
  }

  const created = await runDocsBatch(context, 'docs_table', args, [insert]);

  // Re-read so the new cells' indices are measured, never guessed.
  const documentId = parseDocumentId(args.document);
  const { docs } = await getDocsClient(args.account);
  const document = await loadDocument(docs, documentId);

  const tables = (bodyContent(document, args.tab) as docs_v1.Schema$StructuralElement[]).filter(
    (element) => element.table !== undefined && element.table !== null,
  );
  const table = tables.at(-1)?.table;
  if (table === undefined || table === null) return created;

  const fills: Array<Record<string, unknown>> = [];
  for (const [rowIndex, row] of (table.tableRows ?? []).entries()) {
    for (const [columnIndex, cell] of (row.tableCells ?? []).entries()) {
      const text = args.values[rowIndex]?.[columnIndex];
      if (text === undefined || text === '') continue;
      const cellStart = cell.content?.[0]?.startIndex;
      if (cellStart === undefined || cellStart === null) continue;
      fills.push({ insertText: { text, location: { index: cellStart } } });
    }
  }
  if (fills.length === 0) return created;

  return runDocsBatch(context, 'docs_table_fill', { ...args, dryRun: false }, fills);
}

export const docsCreateSchema = {
  title: z.string().describe('Title of the new document.'),
  text: z.string().optional().describe('Initial body text.'),
  account: baseDocArgs.account,
  ...dryRunArg,
};

export async function docsCreate(
  context: ToolContext,
  args: { title: string; text?: string; account?: string; dryRun?: boolean },
): Promise<ToolResponse> {
  if (context.config.readOnly) {
    const { WriteBlockedError } = await import('../client.js');
    throw new WriteBlockedError('this server instance is running --read-only; cannot create documents');
  }
  if (args.dryRun === true) {
    return json({ dryRun: true, wouldCall: 'documents.create', impact: { title: args.title } });
  }

  const { docs, account } = await getDocsClient(args.account);
  const response = await withRetry('documents.create', () =>
    docs.documents.create({ requestBody: { title: args.title } }),
  );
  const documentId = response.data.documentId ?? '';
  await recordWrite({ tool: 'docs_create', account, spreadsheetId: documentId });

  if (args.text !== undefined && args.text !== '') {
    await withRetry('documents.batchUpdate (initial text)', () =>
      docs.documents.batchUpdate({
        documentId,
        requestBody: { requests: [{ insertText: { text: args.text as string, location: { index: 1 } } }] },
      }),
    );
  }

  return json({
    documentId,
    documentUrl: `https://docs.google.com/document/d/${documentId}/edit`,
    title: response.data.title ?? args.title,
    account,
  });
}

// ---------------------------------------------------------------------------
// The escape hatch
// ---------------------------------------------------------------------------

export const docsRawSchema = {
  ...baseDocArgs,
  ...tabArg,
  ...dryRunArg,
  requests: z
    .array(z.record(z.string(), z.unknown()))
    .min(1)
    .describe(
      'Literal Docs API v1 Request objects, e.g. [{"insertInlineImage": {...}}, {"updateTableCellStyle": {...}}]. ' +
        'Full API coverage, including images, headers/footers, footnotes, bookmarks and positioned objects. ' +
        'Indices are document-wide UTF-16 offsets, end-exclusive, and shift on every edit — this server reorders ' +
        'requests back-to-front automatically, but measure them with docs_find or docs_read first. Use dryRun when unsure.',
    ),
};

export async function docsBatchUpdateRaw(
  context: ToolContext,
  args: { document: string; account?: string; tab?: string; dryRun?: boolean; requests: Array<Record<string, unknown>> },
): Promise<ToolResponse> {
  return runDocsBatch(context, 'docs_batch_update_raw', args, args.requests);
}

export type { ServerConfig };

/** Exported for unit tests; not part of the tool surface. */
export const injectTabIdForTest = injectTabId;

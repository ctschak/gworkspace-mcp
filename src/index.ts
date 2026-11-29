#!/usr/bin/env node
/**
 * gworkspace-mcp — Google Sheets and Docs over stdio, with full API coverage.
 *
 * Both halves use the same three tiers plus an escape hatch:
 *   Sheets  1. sheets_describe
 *           2. sheets_read/inspect/write/append/clear/find_replace
 *           3. sheets_manage_tabs/format/data_tools/named_ranges
 *           +  sheets_batch_update_raw — the whole of Sheets API v4
 *   Docs    1. docs_describe
 *           2. docs_read/find/insert/replace_text/delete
 *           3. docs_format/table
 *           +  docs_batch_update_raw — the whole of Docs API v1
 *
 * The hard problem differs per API: Sheets is A1/GridRange conversion, Docs is
 * that character indices shift under every edit. See a1.ts and docindex.ts.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { applyProfileFromArgs } from './config.js';
import { loadServerConfig } from './client.js';
import type { ToolContext, ToolResponse } from './tools/common.js';
import { describe, describeSchema } from './tools/describe.js';
import { read, readSchema, inspect, inspectSchema } from './tools/read.js';
import {
  write, writeSchema,
  append, appendSchema,
  clear, clearSchema,
  findReplace, findReplaceSchema,
  create, createSchema,
} from './tools/write.js';
import {
  manageTabs, manageTabsSchema,
  format, formatSchema,
  dataTools, dataToolsSchema,
  namedRanges, namedRangesSchema,
} from './tools/structure.js';
import { batchUpdateRaw, rawSchema } from './tools/raw.js';
import { accounts, accountsSchema } from './tools/accounts.js';
import {
  docsDescribe, docsDescribeSchema,
  docsRead, docsReadSchema,
  docsFind, docsFindSchema,
  docsInsert, docsInsertSchema,
  docsReplace, docsReplaceSchema,
  docsDelete, docsDeleteSchema,
  docsFormat, docsFormatSchema,
  docsTable, docsTableSchema,
  docsCreate, docsCreateSchema,
  docsBatchUpdateRaw, docsRawSchema,
} from './tools/docs.js';

// Must run before anything reads configuration from the environment.
const profile = applyProfileFromArgs();
const config = loadServerConfig();
const context: ToolContext = { config };

const server = new McpServer(
  { name: 'gworkspace-mcp', version: '0.2.0' },
  {
    instructions:
      'Google Sheets and Google Docs, full API coverage. ' +
      'SHEETS: call sheets_describe first — it returns each tab\'s sheetId and used range, which every other ' +
      'tool needs and which stops reads from asking for empty cells. Reads are capped and report a nextRange ' +
      'when truncated. ' +
      'DOCS: call docs_describe for the outline, then docs_find to get exact index ranges for text you want to ' +
      'change. Docs indices are document-wide character offsets that shift on every edit, so never reuse an ' +
      'index across separate calls — batch edits instead, and this server reorders them back-to-front for you. ' +
      'docs_replace_text carries no indices at all and is the safest way to change wording. ' +
      'Every mutating tool accepts dryRun:true, which returns the request it would send without sending it.',
  },
);

/**
 * Errors are surfaced as tool errors carrying the underlying message — Google's
 * messages about invalid ranges and permissions are specific, and paraphrasing
 * them destroys the only useful part.
 */
function guard<A>(name: string, handler: (args: A) => Promise<ToolResponse>) {
  return async (args: A): Promise<ToolResponse> => {
    try {
      return await handler(args);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { content: [{ type: 'text', text: `${name} failed: ${message}` }], isError: true };
    }
  };
}

// --- Tier 1: discovery ------------------------------------------------------

server.registerTool(
  'sheets_describe',
  {
    title: 'Describe a spreadsheet',
    description:
      'Structure of a spreadsheet with no cell data: tabs with sheetId, index, allocated and USED ranges, ' +
      'frozen rows/columns, named ranges, protected ranges, and chart/conditional-format counts. ' +
      'Call this before any read or structural edit — the used range is what lets a read target A1:G412 instead of A:ZZ.',
    inputSchema: describeSchema,
  },
  guard('sheets_describe', describe),
);

server.registerTool(
  'sheets_accounts',
  {
    title: 'List authorised accounts',
    description: 'Google accounts this server can act as, the active default, granted scopes, and write configuration.',
    inputSchema: accountsSchema,
  },
  guard('sheets_accounts', () => accounts(context)),
);

// --- Tier 2: values ---------------------------------------------------------

server.registerTool(
  'sheets_read',
  {
    title: 'Read ranges',
    description:
      'Read one or more A1 ranges in a single call. valueRender FORMULA returns formula text rather than results. ' +
      'Output is TSV by default and capped; a truncated range reports nextRange to continue from.',
    inputSchema: readSchema,
  },
  guard('sheets_read', read),
);

server.registerTool(
  'sheets_inspect',
  {
    title: 'Inspect cell detail',
    description:
      'Per-cell detail values cannot express: formulas, notes, data validation rules, effective formatting, hyperlinks. ' +
      'Keep the range small — the payload per cell is large.',
    inputSchema: inspectSchema,
  },
  guard('sheets_inspect', inspect),
);

// --- Docs: discovery and reading -------------------------------------------

server.registerTool(
  'docs_describe',
  {
    title: 'Describe a document',
    description:
      'Outline of a Google Doc without its full text: title, heading tree with index ranges, table positions, ' +
      'body length, named styles, tabs. Call this first to see the shape of a document before reading or editing it.',
    inputSchema: docsDescribeSchema,
  },
  guard('docs_describe', docsDescribe),
);

server.registerTool(
  'docs_read',
  {
    title: 'Read document text',
    description:
      'Plain text of a document, optionally sliced by index range and capped. Set withIndices to get per-run ' +
      'index boundaries for targeting edits.',
    inputSchema: docsReadSchema,
  },
  guard('docs_read', docsRead),
);

server.registerTool(
  'docs_find',
  {
    title: 'Find text and get its index ranges',
    description:
      'Locate exact text and return document index ranges for each match. This is the safe way to obtain indices ' +
      'for docs_format or docs_delete — they are measured now rather than guessed, and matches spanning formatting ' +
      'boundaries are handled. Indices are valid only until the next edit.',
    inputSchema: docsFindSchema,
  },
  guard('docs_find', docsFind),
);

if (!config.readOnly) {
  server.registerTool(
    'sheets_write',
    {
      title: 'Write cells',
      description:
        'Write values to one or more A1 ranges in a single batch. valueInput USER_ENTERED (default) parses input ' +
        'as if typed, so formulas and dates work; RAW stores literal text. Supports dryRun.',
      inputSchema: writeSchema,
    },
    guard('sheets_write', (args: Parameters<typeof write>[1]) => write(context, args)),
  );

  server.registerTool(
    'sheets_append',
    {
      title: 'Append rows',
      description: 'Append rows below the last populated row of a table. Supports dryRun.',
      inputSchema: appendSchema,
    },
    guard('sheets_append', (args: Parameters<typeof append>[1]) => append(context, args)),
  );

  server.registerTool(
    'sheets_clear',
    {
      title: 'Clear ranges',
      description: 'Clear values from A1 ranges, leaving formatting intact. Supports dryRun.',
      inputSchema: clearSchema,
    },
    guard('sheets_clear', (args: Parameters<typeof clear>[1]) => clear(context, args)),
  );

  server.registerTool(
    'sheets_find_replace',
    {
      title: 'Find and replace',
      description:
        'Find and replace across a range, a tab, or every tab. Optional regex, case and whole-cell matching. ' +
        'Returns the number of occurrences changed. Supports dryRun.',
      inputSchema: findReplaceSchema,
    },
    guard('sheets_find_replace', (args: Parameters<typeof findReplace>[1]) => findReplace(context, args)),
  );

  server.registerTool(
    'sheets_create',
    {
      title: 'Create a spreadsheet',
      description: 'Create a new spreadsheet with the given title and tabs. Returns its id and URL.',
      inputSchema: createSchema,
    },
    guard('sheets_create', (args: Parameters<typeof create>[1]) => create(context, args)),
  );

  // --- Tier 3: structure ----------------------------------------------------

  server.registerTool(
    'sheets_manage_tabs',
    {
      title: 'Manage tabs',
      description: 'Add, delete, duplicate, rename, reorder, hide/show or resize tabs. Supports dryRun.',
      inputSchema: manageTabsSchema,
    },
    guard('sheets_manage_tabs', (args: Parameters<typeof manageTabs>[1]) => manageTabs(context, args)),
  );

  server.registerTool(
    'sheets_format',
    {
      title: 'Format cells',
      description:
        'Number formats, fonts, colours, borders, alignment, wrapping, merges, frozen panes, and column/row sizing. ' +
        'Uses a precise field mask, so formatting you do not mention is left alone. Supports dryRun.',
      inputSchema: formatSchema,
    },
    guard('sheets_format', (args: Parameters<typeof format>[1]) => format(context, args)),
  );

  server.registerTool(
    'sheets_data_tools',
    {
      title: 'Validation, conditional formatting, filters, sorting',
      description:
        'Data validation rules, conditional formatting, basic filters and range sorting. Supports dryRun.',
      inputSchema: dataToolsSchema,
    },
    guard('sheets_data_tools', (args: Parameters<typeof dataTools>[1]) => dataTools(context, args)),
  );

  server.registerTool(
    'sheets_named_ranges',
    {
      title: 'Named and protected ranges',
      description: 'Create, update and delete named ranges; protect and unprotect ranges or whole tabs. Supports dryRun.',
      inputSchema: namedRangesSchema,
    },
    guard('sheets_named_ranges', (args: Parameters<typeof namedRanges>[1]) => namedRanges(context, args)),
  );

  // --- The escape hatch -----------------------------------------------------

  server.registerTool(
    'sheets_batch_update_raw',
    {
      title: 'Raw batchUpdate',
      description:
        'Send literal Sheets API v4 Request objects. Covers the entire API, including charts, pivot tables, ' +
        'slicers and developer metadata, which the grouped tools do not wrap. ' +
        'GridRange indices are zero-based and end-exclusive. Take sheetId values from sheets_describe, ' +
        'and run with dryRun first when the request shape is not obvious.',
      inputSchema: rawSchema,
    },
    guard('sheets_batch_update_raw', (args: Parameters<typeof batchUpdateRaw>[1]) => batchUpdateRaw(context, args)),
  );

  // --- Docs: writing --------------------------------------------------------

  server.registerTool(
    'docs_insert',
    {
      title: 'Insert text',
      description:
        'Insert text at an index, at the end of the body, or before/after existing text. Several insertions are ' +
        'applied back-to-front in one batch so earlier ones cannot shift the indices later ones rely on. Supports dryRun.',
      inputSchema: docsInsertSchema,
    },
    guard('docs_insert', (args: Parameters<typeof docsInsert>[1]) => docsInsert(context, args)),
  );

  server.registerTool(
    'docs_replace_text',
    {
      title: 'Replace text',
      description:
        'Find and replace text throughout a document. Carries no indices, so it is immune to index drift and is ' +
        'the safest way to change wording. Supports dryRun.',
      inputSchema: docsReplaceSchema,
    },
    guard('docs_replace_text', (args: Parameters<typeof docsReplace>[1]) => docsReplace(context, args)),
  );

  server.registerTool(
    'docs_delete',
    {
      title: 'Delete content ranges',
      description:
        'Delete index ranges, end-exclusive. Get the ranges from docs_find. Applied back-to-front. Supports dryRun.',
      inputSchema: docsDeleteSchema,
    },
    guard('docs_delete', (args: Parameters<typeof docsDelete>[1]) => docsDelete(context, args)),
  );

  server.registerTool(
    'docs_format',
    {
      title: 'Format text and paragraphs',
      description:
        'Bold/italic/underline, font, size, colours, links; paragraph named styles (headings), alignment, spacing; ' +
        'bullets and numbering. Uses a precise field mask, so styling you do not mention is left alone. Supports dryRun.',
      inputSchema: docsFormatSchema,
    },
    guard('docs_format', (args: Parameters<typeof docsFormat>[1]) => docsFormat(context, args)),
  );

  server.registerTool(
    'docs_table',
    {
      title: 'Insert a table',
      description:
        'Insert a table, optionally populating its cells. Populating costs a second round trip, because cell ' +
        'indices do not exist until the table does. Supports dryRun.',
      inputSchema: docsTableSchema,
    },
    guard('docs_table', (args: Parameters<typeof docsTable>[1]) => docsTable(context, args)),
  );

  server.registerTool(
    'docs_create',
    {
      title: 'Create a document',
      description: 'Create a new Google Doc with a title and optional initial text. Returns its id and URL.',
      inputSchema: docsCreateSchema,
    },
    guard('docs_create', (args: Parameters<typeof docsCreate>[1]) => docsCreate(context, args)),
  );

  server.registerTool(
    'docs_batch_update_raw',
    {
      title: 'Raw Docs batchUpdate',
      description:
        'Send literal Docs API v1 Request objects. Covers the whole API, including inline images, headers and ' +
        'footers, footnotes, bookmarks and positioned objects, which the grouped tools do not wrap. Indices are ' +
        'document-wide and end-exclusive; requests are reordered back-to-front automatically. Use dryRun first.',
      inputSchema: docsRawSchema,
    },
    guard('docs_batch_update_raw', (args: Parameters<typeof docsBatchUpdateRaw>[1]) => docsBatchUpdateRaw(context, args)),
  );
}

const transport = new StdioServerTransport();
await server.connect(transport);
process.stderr.write(
  `gworkspace-mcp ready (${profile === undefined ? 'no profile' : `profile ${profile.profile}`}, ` +
    `${config.readOnly ? 'read-only' : 'read-write'}` +
    `${process.env['GSHEETS_DEFAULT_ACCOUNT'] === undefined ? '' : `, as ${process.env['GSHEETS_DEFAULT_ACCOUNT']}`}` +
    `${config.allowedIds.length > 0 ? `, ${config.allowedIds.length} id(s) allowlisted` : ''})\n`,
);

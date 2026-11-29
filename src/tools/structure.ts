/**
 * Tier 3 — structural change.
 *
 * These tools are request builders over `runBatchUpdate`. They cover what gets
 * asked for daily; anything beyond them — charts, pivot tables, slicers,
 * developer metadata — goes through `sheets_batch_update_raw`, which reaches
 * the same endpoint with the same guards.
 */

import { z } from 'zod';
import { a1ToGridRange } from '../a1.js';
import { runBatchUpdate } from './raw.js';
import { openSpreadsheet, baseArgs, dryRunArg, listSheets, type ToolContext, type ToolResponse, type SheetRef } from './common.js';

const sheetRefArg = z
  .union([z.string(), z.number()])
  .describe('Tab title or numeric sheetId, as reported by sheets_describe.');

const hexColor = z
  .string()
  .regex(/^#?[0-9a-fA-F]{6}$/)
  .describe('Hex colour, e.g. "#1a73e8".');

function toColor(hex: string): { red: number; green: number; blue: number } {
  const value = hex.replace('#', '');
  return {
    red: Number.parseInt(value.slice(0, 2), 16) / 255,
    green: Number.parseInt(value.slice(2, 4), 16) / 255,
    blue: Number.parseInt(value.slice(4, 6), 16) / 255,
  };
}

/** Resolve every tab reference in one pass, so a batch costs one lookup. */
function makeResolver(all: SheetRef[]): (ref: string | number) => SheetRef {
  return (ref) => {
    const match =
      typeof ref === 'number'
        ? all.find((sheet) => sheet.sheetId === ref)
        : (all.find((sheet) => sheet.title === ref) ??
          all.find((sheet) => sheet.title.toLowerCase() === ref.toLowerCase()));
    if (match === undefined) {
      throw new Error(
        `no tab "${ref}" in this spreadsheet. Tabs: ${all.map((s) => `${s.title} (sheetId ${s.sheetId})`).join(', ')}`,
      );
    }
    return match;
  };
}

// ---------------------------------------------------------------------------
// sheets_manage_tabs
// ---------------------------------------------------------------------------

const tabOperation = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('add'),
    title: z.string(),
    index: z.number().int().nonnegative().optional(),
    rowCount: z.number().int().positive().optional(),
    columnCount: z.number().int().positive().optional(),
  }),
  z.object({ op: z.literal('delete'), sheet: sheetRefArg }),
  z.object({
    op: z.literal('duplicate'),
    sheet: sheetRefArg,
    newTitle: z.string().optional(),
    index: z.number().int().nonnegative().optional(),
  }),
  z.object({ op: z.literal('rename'), sheet: sheetRefArg, title: z.string() }),
  z.object({ op: z.literal('reorder'), sheet: sheetRefArg, index: z.number().int().nonnegative() }),
  z.object({ op: z.literal('hide'), sheet: sheetRefArg }),
  z.object({ op: z.literal('show'), sheet: sheetRefArg }),
  z.object({
    op: z.literal('resize'),
    sheet: sheetRefArg,
    rowCount: z.number().int().positive().optional(),
    columnCount: z.number().int().positive().optional(),
  }),
]);

export const manageTabsSchema = {
  ...baseArgs,
  ...dryRunArg,
  operations: z.array(tabOperation).min(1).describe('Tab operations, applied in order in one batch.'),
};

export async function manageTabs(
  context: ToolContext,
  args: { spreadsheet: string; account?: string; dryRun?: boolean; operations: Array<z.infer<typeof tabOperation>> },
): Promise<ToolResponse> {
  const { sheets, spreadsheetId } = await openSpreadsheet(args);
  const resolve = makeResolver(await listSheets(sheets, spreadsheetId));

  const requests = args.operations.map((operation): Record<string, unknown> => {
    switch (operation.op) {
      case 'add': {
        const properties: Record<string, unknown> = { title: operation.title };
        if (operation.index !== undefined) properties['index'] = operation.index;
        if (operation.rowCount !== undefined || operation.columnCount !== undefined) {
          properties['gridProperties'] = {
            ...(operation.rowCount !== undefined && { rowCount: operation.rowCount }),
            ...(operation.columnCount !== undefined && { columnCount: operation.columnCount }),
          };
        }
        return { addSheet: { properties } };
      }
      case 'delete':
        return { deleteSheet: { sheetId: resolve(operation.sheet).sheetId } };
      case 'duplicate':
        return {
          duplicateSheet: {
            sourceSheetId: resolve(operation.sheet).sheetId,
            ...(operation.newTitle !== undefined && { newSheetName: operation.newTitle }),
            ...(operation.index !== undefined && { insertSheetIndex: operation.index }),
          },
        };
      case 'rename':
        return {
          updateSheetProperties: {
            properties: { sheetId: resolve(operation.sheet).sheetId, title: operation.title },
            fields: 'title',
          },
        };
      case 'reorder':
        return {
          updateSheetProperties: {
            properties: { sheetId: resolve(operation.sheet).sheetId, index: operation.index },
            fields: 'index',
          },
        };
      case 'hide':
      case 'show':
        return {
          updateSheetProperties: {
            properties: { sheetId: resolve(operation.sheet).sheetId, hidden: operation.op === 'hide' },
            fields: 'hidden',
          },
        };
      case 'resize': {
        const grid: Record<string, unknown> = {};
        const fields: string[] = [];
        if (operation.rowCount !== undefined) {
          grid['rowCount'] = operation.rowCount;
          fields.push('gridProperties.rowCount');
        }
        if (operation.columnCount !== undefined) {
          grid['columnCount'] = operation.columnCount;
          fields.push('gridProperties.columnCount');
        }
        if (fields.length === 0) throw new Error('resize needs rowCount or columnCount');
        return {
          updateSheetProperties: {
            properties: { sheetId: resolve(operation.sheet).sheetId, gridProperties: grid },
            fields: fields.join(','),
          },
        };
      }
    }
  });

  return runBatchUpdate(context, 'sheets_manage_tabs', args, requests);
}

// ---------------------------------------------------------------------------
// sheets_format
// ---------------------------------------------------------------------------

const borderStyle = z.enum(['NONE', 'SOLID', 'SOLID_MEDIUM', 'SOLID_THICK', 'DASHED', 'DOTTED', 'DOUBLE']);

const formatOperation = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('style'),
    sheet: sheetRefArg,
    range: z.string().describe('A1 range within the tab, e.g. "A1:G1".'),
    numberFormat: z
      .object({
        type: z.enum(['TEXT', 'NUMBER', 'PERCENT', 'CURRENCY', 'DATE', 'TIME', 'DATE_TIME', 'SCIENTIFIC']),
        pattern: z.string().optional().describe('e.g. "#,##0.00" or "dd/mm/yyyy".'),
      })
      .optional(),
    bold: z.boolean().optional(),
    italic: z.boolean().optional(),
    underline: z.boolean().optional(),
    strikethrough: z.boolean().optional(),
    fontSize: z.number().int().positive().optional(),
    fontFamily: z.string().optional(),
    foregroundColor: hexColor.optional(),
    backgroundColor: hexColor.optional(),
    horizontalAlignment: z.enum(['LEFT', 'CENTER', 'RIGHT']).optional(),
    verticalAlignment: z.enum(['TOP', 'MIDDLE', 'BOTTOM']).optional(),
    wrapStrategy: z.enum(['OVERFLOW_CELL', 'LEGACY_WRAP', 'CLIP', 'WRAP']).optional(),
  }),
  z.object({
    op: z.literal('borders'),
    sheet: sheetRefArg,
    range: z.string(),
    style: borderStyle,
    color: hexColor.optional(),
    sides: z
      .array(z.enum(['top', 'bottom', 'left', 'right', 'innerHorizontal', 'innerVertical']))
      .optional()
      .describe('Default: all four outer sides.'),
  }),
  z.object({
    op: z.literal('merge'),
    sheet: sheetRefArg,
    range: z.string(),
    mergeType: z.enum(['MERGE_ALL', 'MERGE_COLUMNS', 'MERGE_ROWS']).optional(),
  }),
  z.object({ op: z.literal('unmerge'), sheet: sheetRefArg, range: z.string() }),
  z.object({
    op: z.literal('freeze'),
    sheet: sheetRefArg,
    rows: z.number().int().nonnegative().optional(),
    columns: z.number().int().nonnegative().optional(),
  }),
  z.object({
    op: z.literal('size'),
    sheet: sheetRefArg,
    dimension: z.enum(['ROWS', 'COLUMNS']),
    start: z.number().int().positive().describe('First row/column, 1-based inclusive.'),
    end: z.number().int().positive().describe('Last row/column, 1-based inclusive.'),
    pixels: z.number().int().positive().optional().describe('Omit to auto-resize to fit content.'),
  }),
]);

export const formatSchema = {
  ...baseArgs,
  ...dryRunArg,
  operations: z.array(formatOperation).min(1).describe('Formatting operations, applied in order in one batch.'),
};

export async function format(
  context: ToolContext,
  args: { spreadsheet: string; account?: string; dryRun?: boolean; operations: Array<z.infer<typeof formatOperation>> },
): Promise<ToolResponse> {
  const { sheets, spreadsheetId } = await openSpreadsheet(args);
  const resolve = makeResolver(await listSheets(sheets, spreadsheetId));

  const requests = args.operations.map((operation): Record<string, unknown> => {
    const sheetId = resolve(operation.sheet).sheetId;

    switch (operation.op) {
      case 'style': {
        const textFormat: Record<string, unknown> = {};
        const fields: string[] = [];
        if (operation.bold !== undefined) textFormat['bold'] = operation.bold;
        if (operation.italic !== undefined) textFormat['italic'] = operation.italic;
        if (operation.underline !== undefined) textFormat['underline'] = operation.underline;
        if (operation.strikethrough !== undefined) textFormat['strikethrough'] = operation.strikethrough;
        if (operation.fontSize !== undefined) textFormat['fontSize'] = operation.fontSize;
        if (operation.fontFamily !== undefined) textFormat['fontFamily'] = operation.fontFamily;
        if (operation.foregroundColor !== undefined) {
          textFormat['foregroundColor'] = toColor(operation.foregroundColor);
        }

        const cellFormat: Record<string, unknown> = {};
        if (Object.keys(textFormat).length > 0) {
          cellFormat['textFormat'] = textFormat;
          fields.push(...Object.keys(textFormat).map((key) => `userEnteredFormat.textFormat.${key}`));
        }
        if (operation.numberFormat !== undefined) {
          cellFormat['numberFormat'] = {
            type: operation.numberFormat.type,
            ...(operation.numberFormat.pattern !== undefined && { pattern: operation.numberFormat.pattern }),
          };
          fields.push('userEnteredFormat.numberFormat');
        }
        if (operation.backgroundColor !== undefined) {
          cellFormat['backgroundColor'] = toColor(operation.backgroundColor);
          fields.push('userEnteredFormat.backgroundColor');
        }
        if (operation.horizontalAlignment !== undefined) {
          cellFormat['horizontalAlignment'] = operation.horizontalAlignment;
          fields.push('userEnteredFormat.horizontalAlignment');
        }
        if (operation.verticalAlignment !== undefined) {
          cellFormat['verticalAlignment'] = operation.verticalAlignment;
          fields.push('userEnteredFormat.verticalAlignment');
        }
        if (operation.wrapStrategy !== undefined) {
          cellFormat['wrapStrategy'] = operation.wrapStrategy;
          fields.push('userEnteredFormat.wrapStrategy');
        }
        if (fields.length === 0) throw new Error('style operation sets nothing');

        return {
          repeatCell: {
            range: a1ToGridRange(operation.range, sheetId),
            cell: { userEnteredFormat: cellFormat },
            // A precise field mask is what keeps this from wiping formatting the
            // caller did not mention.
            fields: fields.join(','),
          },
        };
      }

      case 'borders': {
        const border = {
          style: operation.style,
          color: toColor(operation.color ?? '#000000'),
        };
        const sides = operation.sides ?? ['top', 'bottom', 'left', 'right'];
        return {
          updateBorders: {
            range: a1ToGridRange(operation.range, sheetId),
            ...Object.fromEntries(sides.map((side) => [side, border])),
          },
        };
      }

      case 'merge':
        return {
          mergeCells: {
            range: a1ToGridRange(operation.range, sheetId),
            mergeType: operation.mergeType ?? 'MERGE_ALL',
          },
        };

      case 'unmerge':
        return { unmergeCells: { range: a1ToGridRange(operation.range, sheetId) } };

      case 'freeze': {
        const grid: Record<string, unknown> = {};
        const fields: string[] = [];
        if (operation.rows !== undefined) {
          grid['frozenRowCount'] = operation.rows;
          fields.push('gridProperties.frozenRowCount');
        }
        if (operation.columns !== undefined) {
          grid['frozenColumnCount'] = operation.columns;
          fields.push('gridProperties.frozenColumnCount');
        }
        if (fields.length === 0) throw new Error('freeze needs rows or columns');
        return {
          updateSheetProperties: { properties: { sheetId, gridProperties: grid }, fields: fields.join(',') },
        };
      }

      case 'size': {
        // DimensionRange is zero-based half-open, like GridRange.
        const range = {
          sheetId,
          dimension: operation.dimension,
          startIndex: operation.start - 1,
          endIndex: operation.end,
        };
        if (operation.pixels === undefined) return { autoResizeDimensions: { dimensions: range } };
        return {
          updateDimensionProperties: {
            range,
            properties: { pixelSize: operation.pixels },
            fields: 'pixelSize',
          },
        };
      }
    }
  });

  return runBatchUpdate(context, 'sheets_format', args, requests);
}

// ---------------------------------------------------------------------------
// sheets_data_tools
// ---------------------------------------------------------------------------

const conditionType = z.enum([
  'NUMBER_GREATER', 'NUMBER_GREATER_THAN_EQ', 'NUMBER_LESS', 'NUMBER_LESS_THAN_EQ',
  'NUMBER_EQ', 'NUMBER_NOT_EQ', 'NUMBER_BETWEEN', 'NUMBER_NOT_BETWEEN',
  'TEXT_CONTAINS', 'TEXT_NOT_CONTAINS', 'TEXT_STARTS_WITH', 'TEXT_ENDS_WITH', 'TEXT_EQ',
  'TEXT_IS_EMAIL', 'TEXT_IS_URL', 'DATE_BEFORE', 'DATE_AFTER', 'DATE_ON_OR_BEFORE',
  'DATE_ON_OR_AFTER', 'DATE_BETWEEN', 'DATE_IS_VALID',
  'ONE_OF_LIST', 'ONE_OF_RANGE', 'BLANK', 'NOT_BLANK', 'CUSTOM_FORMULA', 'BOOLEAN',
]);

const condition = z.object({
  type: conditionType,
  values: z
    .array(z.string())
    .optional()
    .describe('Condition operands. For ONE_OF_LIST, the allowed values. For CUSTOM_FORMULA, the formula.'),
});

const dataOperation = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('setValidation'),
    sheet: sheetRefArg,
    range: z.string(),
    condition,
    strict: z.boolean().optional().describe('Reject invalid input rather than warn. Default true.'),
    showDropdown: z.boolean().optional().describe('Show a dropdown for list conditions. Default true.'),
    inputMessage: z.string().optional(),
  }),
  z.object({ op: z.literal('clearValidation'), sheet: sheetRefArg, range: z.string() }),
  z.object({
    op: z.literal('addConditionalFormat'),
    sheet: sheetRefArg,
    range: z.string(),
    condition,
    backgroundColor: hexColor.optional(),
    foregroundColor: hexColor.optional(),
    bold: z.boolean().optional(),
    index: z.number().int().nonnegative().optional().describe('Rule priority; 0 is evaluated first.'),
  }),
  z.object({
    op: z.literal('deleteConditionalFormat'),
    sheet: sheetRefArg,
    index: z.number().int().nonnegative().describe('Rule index, from sheets_describe counts / raw inspection.'),
  }),
  z.object({ op: z.literal('setBasicFilter'), sheet: sheetRefArg, range: z.string() }),
  z.object({ op: z.literal('clearBasicFilter'), sheet: sheetRefArg }),
  z.object({
    op: z.literal('sort'),
    sheet: sheetRefArg,
    range: z.string(),
    sortBy: z
      .array(
        z.object({
          column: z.string().describe('Column letter, e.g. "C".'),
          order: z.enum(['ASCENDING', 'DESCENDING']).optional(),
        }),
      )
      .min(1),
  }),
]);

export const dataToolsSchema = {
  ...baseArgs,
  ...dryRunArg,
  operations: z.array(dataOperation).min(1).describe('Validation, conditional formatting, filter and sort operations.'),
};

export async function dataTools(
  context: ToolContext,
  args: { spreadsheet: string; account?: string; dryRun?: boolean; operations: Array<z.infer<typeof dataOperation>> },
): Promise<ToolResponse> {
  const { sheets, spreadsheetId } = await openSpreadsheet(args);
  const resolve = makeResolver(await listSheets(sheets, spreadsheetId));

  const buildCondition = (spec: z.infer<typeof condition>): Record<string, unknown> => ({
    type: spec.type,
    ...(spec.values !== undefined && {
      values: spec.values.map((value) =>
        spec.type === 'CUSTOM_FORMULA' ? { userEnteredValue: value } : { userEnteredValue: value },
      ),
    }),
  });

  const requests = args.operations.map((operation): Record<string, unknown> => {
    const sheetId = resolve(operation.sheet).sheetId;

    switch (operation.op) {
      case 'setValidation':
        return {
          setDataValidation: {
            range: a1ToGridRange(operation.range, sheetId),
            rule: {
              condition: buildCondition(operation.condition),
              strict: operation.strict ?? true,
              showCustomUi: operation.showDropdown ?? true,
              ...(operation.inputMessage !== undefined && { inputMessage: operation.inputMessage }),
            },
          },
        };

      case 'clearValidation':
        // Omitting `rule` clears validation on the range.
        return { setDataValidation: { range: a1ToGridRange(operation.range, sheetId) } };

      case 'addConditionalFormat': {
        const textFormat: Record<string, unknown> = {};
        if (operation.bold !== undefined) textFormat['bold'] = operation.bold;
        if (operation.foregroundColor !== undefined) {
          textFormat['foregroundColor'] = toColor(operation.foregroundColor);
        }
        const formatSpec: Record<string, unknown> = {};
        if (operation.backgroundColor !== undefined) {
          formatSpec['backgroundColor'] = toColor(operation.backgroundColor);
        }
        if (Object.keys(textFormat).length > 0) formatSpec['textFormat'] = textFormat;
        if (Object.keys(formatSpec).length === 0) {
          throw new Error('addConditionalFormat needs at least one of backgroundColor, foregroundColor, bold');
        }
        return {
          addConditionalFormatRule: {
            rule: {
              ranges: [a1ToGridRange(operation.range, sheetId)],
              booleanRule: { condition: buildCondition(operation.condition), format: formatSpec },
            },
            index: operation.index ?? 0,
          },
        };
      }

      case 'deleteConditionalFormat':
        return { deleteConditionalFormatRule: { sheetId, index: operation.index } };

      case 'setBasicFilter':
        return { setBasicFilter: { filter: { range: a1ToGridRange(operation.range, sheetId) } } };

      case 'clearBasicFilter':
        return { clearBasicFilter: { sheetId } };

      case 'sort': {
        const range = a1ToGridRange(operation.range, sheetId);
        const rangeStartColumn = range.startColumnIndex ?? 0;
        return {
          sortRange: {
            range,
            sortSpecs: operation.sortBy.map((spec) => {
              const absolute = spec.column.toUpperCase().split('').reduce((acc, ch) => acc * 26 + (ch.charCodeAt(0) - 64), 0) - 1;
              // sortSpecs indices are relative to the range, not the sheet.
              return {
                dimensionIndex: absolute - rangeStartColumn,
                sortOrder: spec.order ?? 'ASCENDING',
              };
            }),
          },
        };
      }
    }
  });

  return runBatchUpdate(context, 'sheets_data_tools', args, requests);
}

// ---------------------------------------------------------------------------
// sheets_named_ranges
// ---------------------------------------------------------------------------

const namedOperation = z.discriminatedUnion('op', [
  z.object({ op: z.literal('add'), name: z.string(), sheet: sheetRefArg, range: z.string() }),
  z.object({
    op: z.literal('update'),
    namedRangeId: z.string(),
    name: z.string().optional(),
    sheet: sheetRefArg.optional(),
    range: z.string().optional(),
  }),
  z.object({ op: z.literal('delete'), namedRangeId: z.string() }),
  z.object({
    op: z.literal('protect'),
    sheet: sheetRefArg,
    range: z.string().optional().describe('Omit to protect the whole tab.'),
    description: z.string().optional(),
    warningOnly: z.boolean().optional().describe('Warn on edit rather than block. Default false.'),
    editors: z.array(z.string().email()).optional().describe('Email addresses permitted to edit.'),
  }),
  z.object({ op: z.literal('unprotect'), protectedRangeId: z.number().int() }),
]);

export const namedRangesSchema = {
  ...baseArgs,
  ...dryRunArg,
  operations: z.array(namedOperation).min(1).describe('Named-range and protected-range operations.'),
};

export async function namedRanges(
  context: ToolContext,
  args: { spreadsheet: string; account?: string; dryRun?: boolean; operations: Array<z.infer<typeof namedOperation>> },
): Promise<ToolResponse> {
  const { sheets, spreadsheetId } = await openSpreadsheet(args);
  const resolve = makeResolver(await listSheets(sheets, spreadsheetId));

  const requests = args.operations.map((operation): Record<string, unknown> => {
    switch (operation.op) {
      case 'add':
        return {
          addNamedRange: {
            namedRange: { name: operation.name, range: a1ToGridRange(operation.range, resolve(operation.sheet).sheetId) },
          },
        };

      case 'update': {
        const namedRange: Record<string, unknown> = { namedRangeId: operation.namedRangeId };
        const fields: string[] = [];
        if (operation.name !== undefined) {
          namedRange['name'] = operation.name;
          fields.push('name');
        }
        if (operation.range !== undefined) {
          if (operation.sheet === undefined) throw new Error('update with a new range also needs `sheet`');
          namedRange['range'] = a1ToGridRange(operation.range, resolve(operation.sheet).sheetId);
          fields.push('range');
        }
        if (fields.length === 0) throw new Error('update sets nothing — give `name` or `range`');
        return { updateNamedRange: { namedRange, fields: fields.join(',') } };
      }

      case 'delete':
        return { deleteNamedRange: { namedRangeId: operation.namedRangeId } };

      case 'protect': {
        const sheetId = resolve(operation.sheet).sheetId;
        return {
          addProtectedRange: {
            protectedRange: {
              range: operation.range === undefined ? { sheetId } : a1ToGridRange(operation.range, sheetId),
              ...(operation.description !== undefined && { description: operation.description }),
              warningOnly: operation.warningOnly ?? false,
              ...(operation.editors !== undefined && { editors: { users: operation.editors } }),
            },
          },
        };
      }

      case 'unprotect':
        return { deleteProtectedRange: { protectedRangeId: operation.protectedRangeId } };
    }
  });

  return runBatchUpdate(context, 'sheets_named_ranges', args, requests);
}

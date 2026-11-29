/**
 * Grid encoding and truncation.
 *
 * A spreadsheet read is the one operation here that can trivially blow a
 * context window, so every read goes through this module: blank edges trimmed,
 * TSV by default (roughly 3x cheaper than an array of objects for a grid), and
 * a hard cap that reports what it dropped instead of silently returning less.
 */

export type CellValue = string | number | boolean | null;
export type Grid = CellValue[][];
export type OutputFormat = 'tsv' | 'json';

export const DEFAULT_MAX_ROWS = 200;
export const DEFAULT_MAX_CHARS = 50_000;

export interface RenderOptions {
  format?: OutputFormat;
  maxRows?: number;
  maxChars?: number;
}

export interface RenderedGrid {
  text: string;
  /** Rows actually included in `text`. */
  rowsReturned: number;
  /** Rows present in the source grid after blank-edge trimming. */
  rowsAvailable: number;
  /** Widest row after trimming, in columns. */
  columns: number;
  truncated: boolean;
  /** Why it was cut, when it was. */
  truncatedBy?: 'rows' | 'chars';
}

function isBlank(value: CellValue | undefined): boolean {
  return value === undefined || value === null || value === '';
}

/**
 * Drop trailing blank rows and columns. Leading blanks are preserved, since
 * dropping them would shift every cell's address away from the range asked for.
 */
export function trimBlankEdges(grid: Grid): Grid {
  let lastRow = -1;
  let lastColumn = -1;
  for (let r = 0; r < grid.length; r += 1) {
    const row = grid[r] ?? [];
    for (let c = 0; c < row.length; c += 1) {
      if (!isBlank(row[c])) {
        if (r > lastRow) lastRow = r;
        if (c > lastColumn) lastColumn = c;
      }
    }
  }
  if (lastRow === -1) return [];
  const width = lastColumn + 1;
  return grid.slice(0, lastRow + 1).map((row) => {
    const padded: CellValue[] = [];
    for (let c = 0; c < width; c += 1) padded.push(row[c] ?? '');
    return padded;
  });
}

function cellToText(value: CellValue | undefined): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') {
    // Tabs and newlines inside a cell would break the row/column framing.
    return value.replace(/\t/g, '\\t').replace(/\r?\n/g, '\\n');
  }
  return String(value);
}

/** Encode a grid as tab-separated rows, with in-cell tabs and newlines escaped. */
export function toTsv(grid: Grid): string {
  return grid.map((row) => row.map(cellToText).join('\t')).join('\n');
}

/**
 * Encode a grid within the given caps.
 *
 * The character cap is applied by dropping whole rows, never by cutting a row
 * mid-way — a half row of TSV reads as real data and would be acted on as such.
 */
export function renderGrid(grid: Grid, options: RenderOptions = {}): RenderedGrid {
  const format = options.format ?? 'tsv';
  const maxRows = options.maxRows ?? DEFAULT_MAX_ROWS;
  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS;

  const trimmed = trimBlankEdges(grid);
  const rowsAvailable = trimmed.length;
  const columns = trimmed.reduce((widest, row) => Math.max(widest, row.length), 0);

  let truncatedBy: 'rows' | 'chars' | undefined;
  let kept = trimmed;
  if (kept.length > maxRows) {
    kept = kept.slice(0, maxRows);
    truncatedBy = 'rows';
  }

  let text = format === 'json' ? JSON.stringify(kept) : toTsv(kept);
  while (text.length > maxChars && kept.length > 1) {
    // Estimate how many rows to drop rather than peeling one at a time, then
    // re-encode; converges in a couple of passes on any realistic grid.
    const ratio = maxChars / text.length;
    const target = Math.max(1, Math.floor(kept.length * ratio));
    kept = kept.slice(0, target === kept.length ? kept.length - 1 : target);
    text = format === 'json' ? JSON.stringify(kept) : toTsv(kept);
    truncatedBy = 'chars';
  }

  const result: RenderedGrid = {
    text,
    rowsReturned: kept.length,
    rowsAvailable,
    columns,
    truncated: kept.length < rowsAvailable,
  };
  if (result.truncated && truncatedBy !== undefined) result.truncatedBy = truncatedBy;
  return result;
}

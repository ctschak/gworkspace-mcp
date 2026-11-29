/**
 * A1 notation <-> GridRange conversion.
 *
 * GridRange indices are zero-based and half-open (end exclusive); A1 rows and
 * columns are one-based and inclusive. Nearly every off-by-one bug in a Sheets
 * integration lives in this file, so it is pure and covered by unit tests.
 */

export interface GridRange {
  sheetId: number;
  startRowIndex?: number;
  endRowIndex?: number;
  startColumnIndex?: number;
  endColumnIndex?: number;
}

export interface ParsedA1 {
  /** Undefined when the range carried no `Sheet!` prefix. */
  sheetName?: string;
  /** Undefined for a whole-sheet reference such as `Sheet1`. */
  startRow?: number; // 1-based, inclusive
  endRow?: number; // 1-based, inclusive
  startColumn?: number; // 1-based, inclusive
  endColumn?: number; // 1-based, inclusive
}

const CELL_RE = /^(\$?)([A-Za-z]*)(\$?)([0-9]*)$/;

export class A1Error extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'A1Error';
  }
}

/** `A` -> 1, `Z` -> 26, `AA` -> 27. One-based to match A1 notation. */
export function columnLetterToIndex(letters: string): number {
  if (letters.length === 0) throw new A1Error('empty column reference');
  let index = 0;
  for (const char of letters.toUpperCase()) {
    const value = char.charCodeAt(0) - 64; // 'A' -> 1
    if (value < 1 || value > 26) throw new A1Error(`invalid column reference: ${letters}`);
    index = index * 26 + value;
  }
  return index;
}

/** 1 -> `A`, 26 -> `Z`, 27 -> `AA`. Inverse of columnLetterToIndex. */
export function columnIndexToLetter(index: number): string {
  if (!Number.isInteger(index) || index < 1) {
    throw new A1Error(`column index must be a positive integer, got ${index}`);
  }
  let remaining = index;
  let letters = '';
  while (remaining > 0) {
    const rem = (remaining - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    remaining = Math.floor((remaining - 1) / 26);
  }
  return letters;
}

/**
 * Quote a sheet name for use in A1 notation. Sheets requires quoting whenever
 * the name is not a bare identifier, and escapes an apostrophe by doubling it.
 */
export function quoteSheetName(name: string): string {
  const needsQuoting = !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || /^[A-Za-z]+[0-9]+$/.test(name);
  if (!needsQuoting) return name;
  return `'${name.replace(/'/g, "''")}'`;
}

/**
 * Split `'My Sheet'!A1:B2` into its sheet name and range halves. The sheet name
 * may itself contain `!`, so a quoted name is scanned for its closing quote
 * rather than split naively.
 */
function splitSheetPrefix(a1: string): { sheetName?: string; range: string } {
  const trimmed = a1.trim();
  if (trimmed.startsWith("'")) {
    let i = 1;
    let name = '';
    while (i < trimmed.length) {
      if (trimmed[i] === "'") {
        if (trimmed[i + 1] === "'") {
          name += "'";
          i += 2;
          continue;
        }
        break;
      }
      name += trimmed[i];
      i += 1;
    }
    if (trimmed[i] !== "'") throw new A1Error(`unterminated quoted sheet name in: ${a1}`);
    const rest = trimmed.slice(i + 1);
    if (rest === '') return { sheetName: name, range: '' };
    if (!rest.startsWith('!')) throw new A1Error(`expected '!' after sheet name in: ${a1}`);
    return { sheetName: name, range: rest.slice(1) };
  }

  const bang = trimmed.lastIndexOf('!');
  if (bang === -1) {
    // No '!': either a bare range (A1:B2) or a bare sheet name (Summary).
    return looksLikeRange(trimmed) ? { range: trimmed } : { sheetName: trimmed, range: '' };
  }
  const name = trimmed.slice(0, bang);
  if (name === '') throw new A1Error(`empty sheet name in: ${a1}`);
  if (name.includes('!')) throw new A1Error(`sheet name containing '!' must be quoted: ${a1}`);
  return { sheetName: name, range: trimmed.slice(bang + 1) };
}

/** Sheets tops out at column ZZZ, so a longer letter run cannot be a column. */
const MAX_COLUMN_LETTERS = 3;

/**
 * Distinguish a bare range from a bare sheet name, which A1 notation does not
 * do for you: `Sheet1` is a tab, `A1` is a cell, and both are letters+digits.
 * A token is a range only if it could not be a plausible tab name — its letter
 * run is short enough to be a real column, and it carries a row number or a
 * colon. Anything else is treated as a sheet name; quote it to force a range.
 */
function looksLikeRange(text: string): boolean {
  if (text === '') return false;
  if (!text.includes(':') && !/[0-9]/.test(text)) return false;
  return text.split(':').every((part) => {
    const match = CELL_RE.exec(part);
    if (match === null || part === '') return false;
    return (match[2] ?? '').length <= MAX_COLUMN_LETTERS;
  });
}

function parseCell(cell: string, label: string): { row?: number; column?: number } {
  const match = CELL_RE.exec(cell);
  if (!match || cell === '') throw new A1Error(`invalid ${label} cell reference: ${cell}`);
  const [, , letters = '', , digits = ''] = match;
  const result: { row?: number; column?: number } = {};
  if (letters !== '') result.column = columnLetterToIndex(letters);
  if (digits !== '') {
    const row = Number.parseInt(digits, 10);
    if (row < 1) throw new A1Error(`row numbers are 1-based, got ${row} in ${cell}`);
    result.row = row;
  }
  if (letters === '' && digits === '') throw new A1Error(`empty ${label} cell reference`);
  return result;
}

/** Parse A1 notation into 1-based inclusive bounds, normalising reversed ranges. */
export function parseA1(a1: string): ParsedA1 {
  const { sheetName, range } = splitSheetPrefix(a1);
  const parsed: ParsedA1 = {};
  if (sheetName !== undefined) parsed.sheetName = sheetName;
  if (range === '') return parsed; // whole-sheet reference

  const parts = range.split(':');
  if (parts.length > 2) throw new A1Error(`invalid range, more than one ':' in: ${a1}`);

  const startText = parts[0] ?? '';
  const start = parseCell(startText, 'start');
  const end = parts.length === 2 ? parseCell(parts[1] ?? '', 'end') : start;

  // `A1:B` and `A:B2` mix a bounded and an unbounded edge, which has no
  // unambiguous GridRange. Reject rather than guess.
  if (parts.length === 2) {
    const startBounded = start.row !== undefined;
    const endBounded = end.row !== undefined;
    if (startBounded !== endBounded) {
      throw new A1Error(`range mixes bounded and unbounded rows: ${a1}`);
    }
    if ((start.column !== undefined) !== (end.column !== undefined)) {
      throw new A1Error(`range mixes bounded and unbounded columns: ${a1}`);
    }
  }

  // Normalise reversed ranges (B2:A1 means the same rectangle as A1:B2).
  if (start.row !== undefined && end.row !== undefined) {
    parsed.startRow = Math.min(start.row, end.row);
    parsed.endRow = Math.max(start.row, end.row);
  }
  if (start.column !== undefined && end.column !== undefined) {
    parsed.startColumn = Math.min(start.column, end.column);
    parsed.endColumn = Math.max(start.column, end.column);
  }
  return parsed;
}

/** Convert A1 notation to a GridRange for the given sheet. */
export function a1ToGridRange(a1: string, sheetId: number): GridRange {
  const parsed = parseA1(a1);
  const range: GridRange = { sheetId };
  if (parsed.startRow !== undefined) range.startRowIndex = parsed.startRow - 1;
  if (parsed.endRow !== undefined) range.endRowIndex = parsed.endRow; // inclusive -> exclusive
  if (parsed.startColumn !== undefined) range.startColumnIndex = parsed.startColumn - 1;
  if (parsed.endColumn !== undefined) range.endColumnIndex = parsed.endColumn;
  return range;
}

/** Render a GridRange back to A1 notation, optionally prefixed with a sheet name. */
export function gridRangeToA1(range: GridRange, sheetName?: string): string {
  const prefix = sheetName === undefined ? '' : `${quoteSheetName(sheetName)}!`;
  const { startRowIndex, endRowIndex, startColumnIndex, endColumnIndex } = range;

  const hasRows = startRowIndex !== undefined || endRowIndex !== undefined;
  const hasCols = startColumnIndex !== undefined || endColumnIndex !== undefined;
  if (!hasRows && !hasCols) return prefix.replace(/!$/, '');

  const startCol = startColumnIndex === undefined ? '' : columnIndexToLetter(startColumnIndex + 1);
  const endCol = endColumnIndex === undefined ? '' : columnIndexToLetter(endColumnIndex);
  const startRow = startRowIndex === undefined ? '' : String(startRowIndex + 1);
  const endRow = endRowIndex === undefined ? '' : String(endRowIndex);

  return `${prefix}${startCol}${startRow}:${endCol}${endRow}`;
}

/** Build an A1 range from 1-based inclusive bounds. */
export function buildA1(
  sheetName: string,
  startRow: number,
  startColumn: number,
  endRow: number,
  endColumn: number,
): string {
  const start = `${columnIndexToLetter(startColumn)}${startRow}`;
  const end = `${columnIndexToLetter(endColumn)}${endRow}`;
  return `${quoteSheetName(sheetName)}!${start}:${end}`;
}

const SPREADSHEET_URL_RE = /\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/;
const BARE_ID_RE = /^[a-zA-Z0-9-_]{20,}$/;

/**
 * Accept either a full Sheets URL or a bare file id and return the id.
 * Callers always pass user-supplied text here, so the failure message names
 * both accepted shapes.
 */
export function parseSpreadsheetId(urlOrId: string): string {
  const trimmed = urlOrId.trim();
  const fromUrl = SPREADSHEET_URL_RE.exec(trimmed);
  if (fromUrl?.[1] !== undefined) return fromUrl[1];
  if (BARE_ID_RE.test(trimmed)) return trimmed;
  throw new A1Error(
    `not a spreadsheet id or URL: ${urlOrId.slice(0, 80)} — expected a bare file id or a https://docs.google.com/spreadsheets/d/<id>/... URL`,
  );
}

/** Extract the `#gid=N` fragment from a Sheets URL, if present. */
export function parseGid(url: string): number | undefined {
  const match = /[#&?]gid=([0-9]+)/.exec(url);
  if (match?.[1] === undefined) return undefined;
  return Number.parseInt(match[1], 10);
}

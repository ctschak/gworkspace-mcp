/**
 * Google Docs index arithmetic.
 *
 * This is the Docs equivalent of `a1.ts`, and the same warning applies: nearly
 * every bug in a Docs integration lives here.
 *
 * A document is one flat run of UTF-16 code units. Every structural element
 * carries a `startIndex`/`endIndex` into that run, end-exclusive. The trap is
 * that **indices shift as soon as you edit**: inserting five characters at
 * index 10 moves everything after it by five. Within a single `batchUpdate`
 * the requests are applied in order, so the second request in a batch sees a
 * document the caller never measured.
 *
 * Two defences, both implemented here:
 *   1. Apply edits back-to-front, so each one only disturbs text after itself.
 *   2. Prefer text-anchored operations, which carry no indices at all.
 */

export interface DocRange {
  startIndex: number;
  endIndex: number;
  /** Docs documents may have several tabs; omitted means the first/only one. */
  tabId?: string;
}

export class DocIndexError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DocIndexError';
  }
}

/** A document's body starts at index 1; index 0 is not addressable. */
export const BODY_START = 1;

export function assertValidRange(range: { startIndex: number; endIndex: number }, label = 'range'): void {
  const { startIndex, endIndex } = range;
  if (!Number.isInteger(startIndex) || !Number.isInteger(endIndex)) {
    throw new DocIndexError(`${label}: indices must be integers, got ${startIndex}..${endIndex}`);
  }
  if (startIndex < BODY_START) {
    throw new DocIndexError(`${label}: startIndex must be at least ${BODY_START}, got ${startIndex}`);
  }
  if (endIndex < startIndex) {
    throw new DocIndexError(`${label}: endIndex ${endIndex} is before startIndex ${startIndex}`);
  }
}

/**
 * The index a request acts at, for ordering purposes. Requests that carry no
 * index (replaceAllText and friends) return -1 and sort to the front, where
 * they cannot be disturbed by index maths.
 */
export function requestAnchor(request: Record<string, unknown>): number {
  const [kind] = Object.keys(request);
  if (kind === undefined) return -1;
  const body = request[kind] as Record<string, unknown> | undefined;
  if (body === undefined) return -1;

  const location = body['location'] as { index?: number } | undefined;
  if (typeof location?.index === 'number') return location.index;

  const endOfSegment = body['endOfSegmentLocation'];
  if (endOfSegment !== undefined) return Number.MAX_SAFE_INTEGER;

  for (const key of ['range', 'tableRange', 'cellLocation']) {
    const candidate = body[key] as { startIndex?: number; index?: number } | undefined;
    if (typeof candidate?.startIndex === 'number') return candidate.startIndex;
    if (typeof candidate?.index === 'number') return candidate.index;
  }
  return -1;
}

/**
 * Order index-bearing requests back-to-front so earlier edits cannot invalidate
 * later ones. Index-free requests keep their relative order at the front.
 *
 * This is a stable sort: two requests at the same index stay in the order the
 * caller gave them, which is what someone writing "insert A then B at the same
 * spot" means.
 */
export function orderForBatch<T extends Record<string, unknown>>(requests: T[]): T[] {
  return requests
    .map((request, position) => ({ request, position, anchor: requestAnchor(request) }))
    .sort((a, b) => (b.anchor - a.anchor) || (a.position - b.position))
    .map((entry) => entry.request);
}

/** True when a batch contains index-bearing requests that could interfere. */
export function hasIndexHazard(requests: Array<Record<string, unknown>>): boolean {
  return requests.filter((request) => requestAnchor(request) >= 0).length > 1;
}

// ---------------------------------------------------------------------------
// Reading structure
// ---------------------------------------------------------------------------

export interface TextRun {
  text: string;
  startIndex: number;
  endIndex: number;
}

/**
 * Flatten a document body's structural elements into plain text runs with their
 * indices. Tables and their nested content are walked, so text inside a table
 * cell is addressable like any other.
 */
export function collectTextRuns(content: unknown[]): TextRun[] {
  const runs: TextRun[] = [];

  const walk = (elements: unknown[]): void => {
    for (const raw of elements) {
      const element = raw as Record<string, unknown>;

      const paragraph = element['paragraph'] as { elements?: unknown[] } | undefined;
      if (paragraph?.elements !== undefined) {
        for (const rawRun of paragraph.elements) {
          const run = rawRun as {
            startIndex?: number;
            endIndex?: number;
            textRun?: { content?: string };
          };
          const text = run.textRun?.content;
          if (typeof text === 'string' && run.startIndex !== undefined && run.endIndex !== undefined) {
            runs.push({ text, startIndex: run.startIndex, endIndex: run.endIndex });
          }
        }
      }

      const table = element['table'] as { tableRows?: unknown[] } | undefined;
      if (table?.tableRows !== undefined) {
        for (const rawRow of table.tableRows) {
          const row = rawRow as { tableCells?: unknown[] };
          for (const rawCell of row.tableCells ?? []) {
            const cell = rawCell as { content?: unknown[] };
            if (cell.content !== undefined) walk(cell.content);
          }
        }
      }

      const toc = element['tableOfContents'] as { content?: unknown[] } | undefined;
      if (toc?.content !== undefined) walk(toc.content);
    }
  };

  walk(content);
  return runs;
}

/** Concatenate runs into the document's plain text. */
export function runsToText(runs: TextRun[]): string {
  return runs.map((run) => run.text).join('');
}

/**
 * Locate every occurrence of a string, returning document ranges.
 *
 * Offsets are computed against the concatenated text and mapped back through
 * the runs, so a match spanning two runs — which happens whenever formatting
 * changes mid-word — still yields correct document indices.
 */
export function findRanges(runs: TextRun[], needle: string, limit = 50): DocRange[] {
  if (needle === '') throw new DocIndexError('search text must not be empty');

  const text = runsToText(runs);
  const found: DocRange[] = [];
  let cursor = 0;

  while (found.length < limit) {
    const at = text.indexOf(needle, cursor);
    if (at === -1) break;
    const start = offsetToIndex(runs, at);
    const end = offsetToIndex(runs, at + needle.length);
    if (start !== undefined && end !== undefined) found.push({ startIndex: start, endIndex: end });
    cursor = at + needle.length;
  }
  return found;
}

/** Map an offset in the concatenated text to a document index. */
export function offsetToIndex(runs: TextRun[], offset: number): number | undefined {
  let consumed = 0;
  for (const run of runs) {
    const length = run.text.length;
    if (offset < consumed + length) return run.startIndex + (offset - consumed);
    consumed += length;
  }
  // An offset exactly at the end maps to the final run's end index.
  const last = runs[runs.length - 1];
  return offset === consumed && last !== undefined ? last.endIndex : undefined;
}

/** Extract a document id from a Docs URL or accept a bare id. */
const DOC_URL_RE = /\/document\/d\/([a-zA-Z0-9-_]+)/;
const BARE_ID_RE = /^[a-zA-Z0-9-_]{20,}$/;

export function parseDocumentId(urlOrId: string): string {
  const trimmed = urlOrId.trim();
  const fromUrl = DOC_URL_RE.exec(trimmed);
  if (fromUrl?.[1] !== undefined) return fromUrl[1];
  if (BARE_ID_RE.test(trimmed)) return trimmed;
  throw new DocIndexError(
    `not a document id or URL: ${urlOrId.slice(0, 80)} — expected a bare file id or a https://docs.google.com/document/d/<id>/... URL`,
  );
}

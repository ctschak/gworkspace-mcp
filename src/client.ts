/**
 * Sheets API client construction, retry policy, and the write guards.
 */

import { sheets as sheetsApi, type sheets_v4 } from '@googleapis/sheets';
import { getAuthClient } from './auth.js';

export type Sheets = sheets_v4.Sheets;

export class SheetsError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options as ErrorOptions);
    this.name = 'SheetsError';
  }
}

export class WriteBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WriteBlockedError';
  }
}

export class ReauthRequiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReauthRequiredError';
  }
}

/**
 * A dead refresh token. Google reports this as `invalid_grant`, which says
 * nothing useful to anyone who has not met it before.
 *
 * The common cause here is deliberate: the OAuth app is left in Testing rather
 * than published, and Google expires the refresh tokens of an External app in
 * Testing after about seven days. Publishing would require a homepage and
 * privacy-policy URL for the sensitive `spreadsheets` scope, which is a poor
 * trade for a single-user local tool — so the expiry is accepted and this
 * message makes recovering from it obvious.
 */
export function isExpiredCredential(error: unknown): boolean {
  const candidate = error as { message?: unknown; response?: { data?: { error?: unknown } } };
  const code = candidate?.response?.data?.error;
  if (code === 'invalid_grant') return true;
  const message = typeof candidate?.message === 'string' ? candidate.message : '';
  return /invalid_grant|token has been expired or revoked/i.test(message);
}

export function reauthInstruction(): string {
  const profile = process.env['GSHEETS_PROFILE'];
  const account = process.env['GSHEETS_DEFAULT_ACCOUNT'];
  const flags = [
    profile === undefined ? '' : ` --profile ${profile}`,
    profile === undefined && account !== undefined ? ` --account ${account}` : '',
  ].join('');
  return (
    `Google credentials${account === undefined ? '' : ` for ${account}`} have expired or been revoked. ` +
    `Re-authorise with:  node dist/cli.js login${flags}\n` +
    'Expected roughly weekly: the OAuth app is in Testing, and Google expires refresh tokens for a ' +
    'Testing app after about 7 days. Nothing is wrong with the server or the spreadsheet.'
  );
}

export interface ServerConfig {
  /** Registers only discovery and read tools. */
  readOnly: boolean;
  /** When non-empty, only these spreadsheet ids may be written. */
  allowedIds: string[];
}

export function loadServerConfig(argv: string[] = process.argv.slice(2)): ServerConfig {
  const allowed = process.env['GSHEETS_ALLOWED_IDS'] ?? '';
  return {
    readOnly: argv.includes('--read-only') || process.env['GSHEETS_READ_ONLY'] === '1',
    allowedIds: allowed.split(',').map((id) => id.trim()).filter((id) => id !== ''),
  };
}

/** Throw unless this spreadsheet is writable under the current configuration. */
export function assertWritable(config: ServerConfig, spreadsheetId: string): void {
  if (config.readOnly) {
    throw new WriteBlockedError(
      'this server instance is running --read-only; use the read-write instance to make changes',
    );
  }
  if (config.allowedIds.length > 0 && !config.allowedIds.includes(spreadsheetId)) {
    throw new WriteBlockedError(
      `spreadsheet ${spreadsheetId} is not in GSHEETS_ALLOWED_IDS; writes are refused`,
    );
  }
}

const clientCache = new Map<string, Sheets>();

export async function getSheetsClient(account?: string): Promise<{ sheets: Sheets; account: string }> {
  const { client, account: resolved } = await getAuthClient(account);
  const cached = clientCache.get(resolved);
  if (cached !== undefined) return { sheets: cached, account: resolved };
  const sheets = sheetsApi({ version: 'v4', auth: client });
  clientCache.set(resolved, sheets);
  return { sheets, account: resolved };
}

// ---------------------------------------------------------------------------
// Retry
// ---------------------------------------------------------------------------

const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
const MAX_ATTEMPTS = 5;

function statusOf(error: unknown): number | undefined {
  const candidate = error as { status?: unknown; code?: unknown; response?: { status?: unknown } };
  for (const value of [candidate?.status, candidate?.code, candidate?.response?.status]) {
    if (typeof value === 'number') return value;
    if (typeof value === 'string' && /^[0-9]+$/.test(value)) return Number.parseInt(value, 10);
  }
  return undefined;
}

/** The Google error message, which is specific about ranges and permissions in a way a paraphrase is not. */
export function googleMessage(error: unknown): string {
  const candidate = error as {
    message?: unknown;
    errors?: Array<{ message?: unknown }>;
    response?: { data?: { error?: { message?: unknown } } };
  };
  const fromBody = candidate?.response?.data?.error?.message;
  if (typeof fromBody === 'string' && fromBody !== '') return fromBody;
  const fromErrors = candidate?.errors?.[0]?.message;
  if (typeof fromErrors === 'string' && fromErrors !== '') return fromErrors;
  if (typeof candidate?.message === 'string') return candidate.message;
  return String(error);
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Retry with exponential backoff and jitter on quota and transient errors.
 * Sheets allows 300 requests/minute/project and 60/minute/user, per read and
 * per write; anything else fails immediately with Google's own message.
 */
export async function withRetry<T>(operation: string, fn: () => Promise<T>): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      // Retrying a dead refresh token only delays the same failure.
      if (isExpiredCredential(error)) throw new ReauthRequiredError(reauthInstruction());
      const status = statusOf(error);
      if (status === undefined || !RETRYABLE_STATUS.has(status) || attempt === MAX_ATTEMPTS) {
        throw new SheetsError(`${operation} failed: ${googleMessage(error)}`, { cause: error });
      }
      const backoff = 2 ** (attempt - 1) * 500;
      await sleep(backoff + Math.random() * 250);
    }
  }
  throw new SheetsError(`${operation} failed after ${MAX_ATTEMPTS} attempts: ${googleMessage(lastError)}`, {
    cause: lastError,
  });
}

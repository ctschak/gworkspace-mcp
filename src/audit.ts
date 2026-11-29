/**
 * Append-only write log.
 *
 * Google Sheets' own version history is the undo mechanism. This log exists to
 * answer the question version history cannot: which revision, made by which
 * tool, touched which ranges. One JSON object per line.
 */

import { appendFile, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const CONFIG_DIR = join(homedir(), '.config', 'gsheets-mcp');
const AUDIT_LOG = process.env['GSHEETS_AUDIT_LOG'] ?? join(CONFIG_DIR, 'audit.log');

export interface AuditEntry {
  tool: string;
  account: string;
  spreadsheetId: string;
  ranges?: string[];
  cells?: number;
  requests?: number;
  dryRun?: boolean;
}

export async function recordWrite(entry: AuditEntry): Promise<void> {
  const line = JSON.stringify({ at: new Date().toISOString(), ...entry });
  try {
    await mkdir(CONFIG_DIR, { recursive: true, mode: 0o700 });
    await appendFile(AUDIT_LOG, `${line}\n`, { mode: 0o600 });
  } catch (error) {
    // A failed audit write must be visible, but must not discard a write that
    // already succeeded against the API — so warn on stderr rather than throw.
    process.stderr.write(`gworkspace-mcp: audit log write failed (${(error as Error).message}): ${line}\n`);
  }
}

export function auditLogPath(): string {
  return AUDIT_LOG;
}

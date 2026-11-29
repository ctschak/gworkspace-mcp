/**
 * Which Google accounts this server can act as, and how it is configured.
 * Worth calling when a tool reports an ambiguous or unauthorised account.
 */

import { listAccounts, scopesForConfig } from '../auth.js';
import { auditLogPath } from '../audit.js';
import { json, type ToolContext, type ToolResponse } from './common.js';

export const accountsSchema = {};

export async function accounts(context: ToolContext): Promise<ToolResponse> {
  const index = await listAccounts();
  const envDefault = process.env['GSHEETS_DEFAULT_ACCOUNT'];

  return json({
    profile: process.env['GSHEETS_PROFILE'] ?? null,
    authorised: index.accounts,
    default: envDefault ?? index.default ?? null,
    defaultSource: envDefault !== undefined ? 'GSHEETS_DEFAULT_ACCOUNT' : index.default !== undefined ? 'config' : null,
    scopes: scopesForConfig(),
    mode: context.config.readOnly ? 'read-only' : 'read-write',
    writeAllowlist: context.config.allowedIds.length > 0 ? context.config.allowedIds : 'all spreadsheets',
    auditLog: auditLogPath(),
    ...(index.accounts.length === 0 && { hint: 'no accounts yet — run: node dist/cli.js login' }),
  });
}

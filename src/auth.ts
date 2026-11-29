/**
 * OAuth 2.0 installed-app authentication, with a multi-account token store.
 *
 * Scopes stay as narrow as the feature set allows: `spreadsheets` and
 * `documents` for the files you name, `drive.file` for the server's own
 * creations, and two identity scopes carrying no data access.
 *
 * `drive.readonly` is not used at any point — it would grant read of every file
 * in the user's Drive to buy a filename lookup. Title search, if ever enabled,
 * costs only `drive.metadata.readonly` (names and ids, never file contents).
 */

import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile, unlink, chmod } from 'node:fs/promises';
import { homedir, platform } from 'node:os';
import { join } from 'node:path';
import { OAuth2Client, CodeChallengeMethod } from 'google-auth-library';
import type { AddressInfo } from 'node:net';

const execFileAsync = promisify(execFile);

export const SHEETS_SCOPE = 'https://www.googleapis.com/auth/spreadsheets';
export const DRIVE_METADATA_SCOPE = 'https://www.googleapis.com/auth/drive.metadata.readonly';
/**
 * Per-file Drive access, limited to files this OAuth client created itself.
 * It cannot see, read or touch anything else in the Drive — which makes it
 * useless for opening an existing spreadsheet (see design.md §4) but exactly
 * right for deleting the scratch files the live test suite creates.
 */
export const DRIVE_FILE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
/** Read and write Google Docs documents whose id you already have. */
export const DOCS_SCOPE = 'https://www.googleapis.com/auth/documents';
/** Identity only. Yields the account's email so credentials cannot be filed under the wrong account. */
const IDENTITY_SCOPES = ['openid', 'email'];

const KEYCHAIN_SERVICE = 'gsheets-mcp';
const CONFIG_DIR = join(homedir(), '.config', 'gsheets-mcp');
const ACCOUNTS_FILE = join(CONFIG_DIR, 'accounts.json');
const TOKENS_DIR = join(CONFIG_DIR, 'tokens');

export class AuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuthError';
  }
}

interface StoredToken {
  refresh_token: string;
  scopes: string[];
  created: string;
}

interface AccountsIndex {
  accounts: string[];
  default?: string;
}

export function scopesForConfig(): string[] {
  const scopes = [SHEETS_SCOPE, DOCS_SCOPE, ...IDENTITY_SCOPES, DRIVE_FILE_SCOPE];
  if (process.env['GSHEETS_ENABLE_TITLE_SEARCH'] === '1') scopes.push(DRIVE_METADATA_SCOPE);
  return scopes;
}

// ---------------------------------------------------------------------------
// OAuth client credentials
// ---------------------------------------------------------------------------

interface ClientCredentials {
  clientId: string;
  clientSecret: string;
}

/**
 * Installed-app credentials, from env or `~/.config/gsheets-mcp/client.json`
 * (the file Google Cloud Console hands you for a Desktop OAuth client).
 */
export async function loadClientCredentials(): Promise<ClientCredentials> {
  const envId = process.env['GSHEETS_CLIENT_ID'];
  const envSecret = process.env['GSHEETS_CLIENT_SECRET'];
  if (envId !== undefined && envSecret !== undefined) {
    return { clientId: envId, clientSecret: envSecret };
  }

  const path = process.env['GSHEETS_CLIENT_FILE'] ?? join(CONFIG_DIR, 'client.json');
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    throw new AuthError(
      `no OAuth client credentials: set GSHEETS_CLIENT_ID and GSHEETS_CLIENT_SECRET, or place a Desktop OAuth client JSON at ${path} (${(error as Error).message})`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new AuthError(`${path} is not valid JSON: ${(error as Error).message}`);
  }

  const root = parsed as Record<string, unknown>;
  const block = (root['installed'] ?? root['web'] ?? root) as Record<string, unknown>;
  const clientId = block['client_id'];
  const clientSecret = block['client_secret'];
  if (typeof clientId !== 'string' || typeof clientSecret !== 'string') {
    throw new AuthError(`${path} has no client_id/client_secret — is it a Desktop OAuth client file?`);
  }
  return { clientId, clientSecret };
}

// ---------------------------------------------------------------------------
// Token store: macOS Keychain, with a 0600 file fallback
// ---------------------------------------------------------------------------

async function keychainAvailable(): Promise<boolean> {
  if (platform() !== 'darwin') return false;
  if (process.env['GSHEETS_FORCE_FILE_TOKENS'] === '1') return false;
  try {
    await execFileAsync('security', ['-h']);
    return true;
  } catch {
    return false;
  }
}

async function keychainWrite(account: string, payload: string): Promise<void> {
  // -U updates in place if the item already exists.
  await execFileAsync('security', [
    'add-generic-password',
    '-U',
    '-s', KEYCHAIN_SERVICE,
    '-a', account,
    '-w', payload,
  ]);
}

async function keychainRead(account: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('security', [
      'find-generic-password',
      '-s', KEYCHAIN_SERVICE,
      '-a', account,
      '-w',
    ]);
    return stdout.trim();
  } catch {
    return undefined;
  }
}

async function keychainDelete(account: string): Promise<void> {
  try {
    await execFileAsync('security', ['delete-generic-password', '-s', KEYCHAIN_SERVICE, '-a', account]);
  } catch {
    // Absent is the desired end state; nothing to do.
  }
}

function tokenFilePath(account: string): string {
  return join(TOKENS_DIR, `${encodeURIComponent(account)}.json`);
}

async function storeToken(account: string, token: StoredToken): Promise<'keychain' | 'file'> {
  const payload = JSON.stringify(token);
  if (await keychainAvailable()) {
    await keychainWrite(account, payload);
    return 'keychain';
  }
  await mkdir(TOKENS_DIR, { recursive: true, mode: 0o700 });
  const path = tokenFilePath(account);
  await writeFile(path, payload, { mode: 0o600 });
  await chmod(path, 0o600);
  return 'file';
}

async function loadToken(account: string): Promise<StoredToken | undefined> {
  let payload: string | undefined;
  if (await keychainAvailable()) payload = await keychainRead(account);
  if (payload === undefined) {
    try {
      payload = await readFile(tokenFilePath(account), 'utf8');
    } catch {
      return undefined;
    }
  }
  try {
    return JSON.parse(payload) as StoredToken;
  } catch (error) {
    throw new AuthError(`stored credentials for ${account} are corrupt: ${(error as Error).message}`);
  }
}

// ---------------------------------------------------------------------------
// Account index (non-secret: emails and the default only)
// ---------------------------------------------------------------------------

async function readIndex(): Promise<AccountsIndex> {
  try {
    const raw = await readFile(ACCOUNTS_FILE, 'utf8');
    const parsed = JSON.parse(raw) as AccountsIndex;
    return { accounts: parsed.accounts ?? [], ...(parsed.default !== undefined && { default: parsed.default }) };
  } catch {
    return { accounts: [] };
  }
}

async function writeIndex(index: AccountsIndex): Promise<void> {
  await mkdir(CONFIG_DIR, { recursive: true, mode: 0o700 });
  await writeFile(ACCOUNTS_FILE, `${JSON.stringify(index, null, 2)}\n`, { mode: 0o600 });
}

export async function listAccounts(): Promise<AccountsIndex> {
  return readIndex();
}

export async function setDefaultAccount(account: string): Promise<void> {
  const index = await readIndex();
  if (!index.accounts.includes(account)) {
    throw new AuthError(`${account} is not authorised — run: node dist/cli.js login --account ${account}`);
  }
  await writeIndex({ ...index, default: account });
}

export async function removeAccount(account: string): Promise<void> {
  await keychainDelete(account);
  try {
    await unlink(tokenFilePath(account));
  } catch {
    // File store may not have been used.
  }
  const index = await readIndex();
  const accounts = index.accounts.filter((a) => a !== account);
  const next: AccountsIndex = { accounts };
  if (index.default !== undefined && index.default !== account) next.default = index.default;
  await writeIndex(next);
}

/**
 * Resolve which account a call runs as.
 *
 * With several accounts authorised and no explicit choice, this throws rather
 * than picking one: writing the right cells under the wrong identity is a worse
 * outcome than an error the caller can fix.
 */
export async function resolveAccount(requested?: string): Promise<string> {
  const index = await readIndex();
  if (requested !== undefined) {
    if (!index.accounts.includes(requested)) {
      throw new AuthError(
        `${requested} is not authorised. Authorised: ${index.accounts.join(', ') || '(none)'}. Run: node dist/cli.js login --account ${requested}`,
      );
    }
    return requested;
  }

  const envDefault = process.env['GSHEETS_DEFAULT_ACCOUNT'];
  if (envDefault !== undefined) return resolveAccount(envDefault);
  if (index.default !== undefined) return index.default;
  if (index.accounts.length === 1) return index.accounts[0] as string;
  if (index.accounts.length === 0) {
    throw new AuthError('no Google account authorised yet — run: node dist/cli.js login');
  }
  throw new AuthError(
    `several accounts authorised (${index.accounts.join(', ')}) and no default set. Pass "account", or set GSHEETS_DEFAULT_ACCOUNT, or run: node dist/cli.js default <email>`,
  );
}

// ---------------------------------------------------------------------------
// Authenticated clients
// ---------------------------------------------------------------------------

const clientCache = new Map<string, OAuth2Client>();

/** An OAuth2 client for the given account, cached so a call cannot cross identities. */
export async function getAuthClient(requestedAccount?: string): Promise<{ client: OAuth2Client; account: string }> {
  const account = await resolveAccount(requestedAccount);
  const cached = clientCache.get(account);
  if (cached !== undefined) return { client: cached, account };

  const token = await loadToken(account);
  if (token === undefined) {
    throw new AuthError(`no stored credentials for ${account} — run: node dist/cli.js login --account ${account}`);
  }
  const { clientId, clientSecret } = await loadClientCredentials();
  const client = new OAuth2Client({ clientId, clientSecret });
  client.setCredentials({ refresh_token: token.refresh_token });
  clientCache.set(account, client);
  return { client, account };
}

// ---------------------------------------------------------------------------
// The login flow
// ---------------------------------------------------------------------------

interface LoginResult {
  account: string;
  storage: 'keychain' | 'file';
  scopes: string[];
}

function decodeIdTokenEmail(idToken: string): string | undefined {
  const payload = idToken.split('.')[1];
  if (payload === undefined) return undefined;
  try {
    const json = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Record<string, unknown>;
    const email = json['email'];
    return typeof email === 'string' ? email : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Run the installed-app flow: PKCE, a loopback listener on 127.0.0.1 with an
 * ephemeral port, and `prompt: consent` so a refresh token is always issued
 * (Google omits it on re-consent otherwise, which silently breaks re-login).
 */
export async function login(options: { account?: string; openBrowser?: boolean } = {}): Promise<LoginResult> {
  const { clientId, clientSecret } = await loadClientCredentials();
  const scopes = scopesForConfig();
  const state = randomBytes(16).toString('hex');

  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;
  const redirectUri = `http://127.0.0.1:${port}/callback`;

  const client = new OAuth2Client({ clientId, clientSecret, redirectUri });
  const codeVerifier = await client.generateCodeVerifierAsync();
  const authUrl = client.generateAuthUrl({
    access_type: 'offline',
    prompt: 'consent',
    scope: scopes,
    state,
    code_challenge_method: CodeChallengeMethod.S256,
    code_challenge: codeVerifier.codeChallenge,
    ...(options.account !== undefined && { login_hint: options.account }),
  });

  const codePromise = new Promise<string>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new AuthError('login timed out after 5 minutes')), 5 * 60_000);
    server.on('request', (req, res) => {
      const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
      if (url.pathname !== '/callback') {
        res.writeHead(404).end();
        return;
      }
      const error = url.searchParams.get('error');
      const code = url.searchParams.get('code');
      const returnedState = url.searchParams.get('state');
      const finish = (message: string): void => {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><meta charset="utf-8"><title>gworkspace-mcp</title>
<body style="font:16px system-ui;padding:3rem;max-width:32rem"><h1>gworkspace-mcp</h1><p>${message}</p></body>`);
      };

      clearTimeout(timeout);
      if (error !== null) {
        finish(`Authorisation failed: ${error}. You can close this tab.`);
        reject(new AuthError(`authorisation denied: ${error}`));
        return;
      }
      if (returnedState !== state) {
        finish('State mismatch — the response did not come from the request this process started.');
        reject(new AuthError('OAuth state mismatch; aborting'));
        return;
      }
      if (code === null) {
        finish('No authorisation code in the callback.');
        reject(new AuthError('no authorisation code in callback'));
        return;
      }
      finish('Authorised. You can close this tab and return to the terminal.');
      resolve(code);
    });
  });

  process.stderr.write(`\nOpen this URL to authorise gworkspace-mcp:\n\n${authUrl}\n\n`);
  if (options.openBrowser !== false && platform() === 'darwin') {
    try {
      await execFileAsync('open', [authUrl]);
    } catch {
      // The URL is already printed above; opening it is a convenience only.
    }
  }

  let code: string;
  try {
    code = await codePromise;
  } finally {
    server.close();
  }

  const { tokens } = await client.getToken({ code, codeVerifier: codeVerifier.codeVerifier });
  if (tokens.refresh_token === undefined || tokens.refresh_token === null) {
    throw new AuthError(
      'Google returned no refresh token. Revoke this app at https://myaccount.google.com/permissions and log in again.',
    );
  }

  const email = tokens.id_token === undefined || tokens.id_token === null
    ? undefined
    : decodeIdTokenEmail(tokens.id_token);
  if (email === undefined) {
    throw new AuthError('could not read the account email from the identity token; cannot file credentials safely');
  }
  if (options.account !== undefined && options.account.toLowerCase() !== email.toLowerCase()) {
    throw new AuthError(
      `you asked to authorise ${options.account} but signed in as ${email} — nothing was stored. Re-run and pick the right Google account.`,
    );
  }

  const storage = await storeToken(email, {
    refresh_token: tokens.refresh_token,
    scopes,
    created: new Date().toISOString(),
  });

  const index = await readIndex();
  if (!index.accounts.includes(email)) index.accounts.push(email);
  if (index.default === undefined && index.accounts.length === 1) index.default = email;
  await writeIndex(index);
  clientCache.delete(email);

  return { account: email, storage, scopes };
}

/**
 * Profiles: one `.env` file per Google account under `config/`.
 *
 * A profile says which account to act as and what that instance may touch —
 * never a credential. Refresh tokens live in the Keychain and are keyed by
 * account email, so several profiles can share one token store without any of
 * them holding a secret.
 */

import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** `config/` sits beside `src/` and `dist/`, so resolve it from the module location. */
export function configDir(): string {
  const override = process.env['GSHEETS_CONFIG_DIR'];
  if (override !== undefined) return resolve(override);
  return join(dirname(dirname(fileURLToPath(import.meta.url))), 'config');
}

export class ProfileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProfileError';
  }
}

/**
 * Parse an env file: `KEY=value`, `#` comments, blank lines, optional `export`
 * prefix, and single or double quotes around values that contain spaces.
 * Deliberately small — a dependency for this would be more surface than code.
 */
export function parseEnvFile(contents: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of contents.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#')) continue;

    const withoutExport = line.startsWith('export ') ? line.slice(7).trim() : line;
    const equals = withoutExport.indexOf('=');
    if (equals === -1) continue;

    const key = withoutExport.slice(0, equals).trim();
    if (key === '') continue;

    let value = withoutExport.slice(equals + 1).trim();
    const quote = value[0];
    if ((quote === '"' || quote === "'") && value.endsWith(quote) && value.length > 1) {
      value = value.slice(1, -1);
    } else {
      // Strip a trailing inline comment only on unquoted values.
      const hash = value.indexOf(' #');
      if (hash !== -1) value = value.slice(0, hash).trim();
    }
    result[key] = value;
  }
  return result;
}

export function listProfiles(): string[] {
  const dir = configDir();
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith('.env') && name !== 'example.env')
    .map((name) => name.slice(0, -'.env'.length))
    .sort();
}

export function profilePath(name: string): string {
  return join(configDir(), `${name}.env`);
}

/**
 * Load a profile into `process.env`.
 *
 * Values already present in the environment win: an MCP client's `--env` or a
 * shell export is a more specific instruction than a file on disk, and silently
 * overriding it would be the wrong surprise.
 */
export function loadProfile(name: string): { profile: string; path: string; keys: string[] } {
  const path = profilePath(name);
  if (!existsSync(path)) {
    const available = listProfiles();
    throw new ProfileError(
      `no profile "${name}" at ${path}. Available: ${available.join(', ') || '(none)'}. ` +
        `Create one by copying ${join(configDir(), 'example.env')}.`,
    );
  }

  const values = parseEnvFile(readFileSync(path, 'utf8'));
  // Record which profile is active so tools can report it back.
  process.env['GSHEETS_PROFILE'] = name;
  const applied: string[] = [];
  for (const [key, value] of Object.entries(values)) {
    if (process.env[key] === undefined) {
      process.env[key] = value;
      applied.push(key);
    }
  }
  return { profile: name, path, keys: applied };
}

/**
 * Resolve and apply the profile named by `--profile <name>` or `GSHEETS_PROFILE`,
 * falling back to a `default.env` if one exists. Call this before anything reads
 * configuration from the environment.
 */
export function applyProfileFromArgs(argv: string[] = process.argv.slice(2)): { profile: string; path: string } | undefined {
  const index = argv.indexOf('--profile');
  const fromArgs = index === -1 ? undefined : argv[index + 1];
  if (index !== -1 && (fromArgs === undefined || fromArgs.startsWith('--'))) {
    throw new ProfileError('--profile needs a name, e.g. --profile work');
  }

  const name = fromArgs ?? process.env['GSHEETS_PROFILE'];
  if (name !== undefined) {
    const loaded = loadProfile(name);
    return { profile: loaded.profile, path: loaded.path };
  }

  if (existsSync(profilePath('default'))) {
    const loaded = loadProfile('default');
    return { profile: loaded.profile, path: loaded.path };
  }
  return undefined;
}

#!/usr/bin/env node
/**
 * Command line: authorisation and account management. The MCP server itself is
 * `src/index.ts` and speaks only stdio, so anything interactive lives here.
 */

import { login, listAccounts, setDefaultAccount, removeAccount, scopesForConfig } from './auth.js';
import { auditLogPath } from './audit.js';
import { applyProfileFromArgs, listProfiles, profilePath, configDir } from './config.js';

const USAGE = `gworkspace-mcp — Google Sheets and Docs MCP server

  node dist/cli.js login [--account <email>]   authorise a Google account
  node dist/cli.js accounts                    list authorised accounts
  node dist/cli.js profiles                    list config/*.env profiles
  node dist/cli.js default <email>             set the global default account
  node dist/cli.js logout <email>              remove stored credentials
  node dist/cli.js scopes                      show the scopes that would be requested

Add --profile <name> to any command to load config/<name>.env first.

The server is started by an MCP client, not from here:
  claude mcp add -s user gws-work -- node <abs path>/dist/index.js --profile work
`;

function flag(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  if (index === -1) return undefined;
  return argv[index + 1];
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const command = argv[0];

  // Before anything reads configuration from the environment.
  const profile = applyProfileFromArgs(argv);

  switch (command) {
    case 'login': {
      // A profile naming an account is the account to authorise, unless
      // --account overrides it — so `login --profile work` needs no repetition.
      const account = flag(argv, '--account') ?? process.env['GSHEETS_DEFAULT_ACCOUNT'];
      if (profile !== undefined) {
        process.stdout.write(`profile ${profile.profile} (${profile.path})\n`);
      }
      const result = await login({ ...(account !== undefined && { account }) });
      process.stdout.write(
        `Authorised ${result.account}\n  credentials: ${result.storage === 'keychain' ? 'macOS Keychain' : '~/.config/gsheets-mcp/tokens (0600)'}\n  scopes: ${result.scopes.join(' ')}\n`,
      );
      return 0;
    }

    case 'accounts': {
      const index = await listAccounts();
      if (index.accounts.length === 0) {
        process.stdout.write('No accounts authorised. Run: node dist/cli.js login\n');
        return 0;
      }
      for (const account of index.accounts) {
        process.stdout.write(`${account === index.default ? '* ' : '  '}${account}\n`);
      }
      process.stdout.write(`\naudit log: ${auditLogPath()}\n`);
      return 0;
    }

    case 'profiles': {
      const profiles = listProfiles();
      if (profiles.length === 0) {
        process.stdout.write(
          `No profiles in ${configDir()}.\nCreate one: cp config/example.env config/work.env\n`,
        );
        return 0;
      }
      for (const name of profiles) {
        process.stdout.write(`  ${name}  ->  ${profilePath(name)}\n`);
      }
      return 0;
    }

    case 'default': {
      const account = argv[1];
      if (account === undefined) {
        process.stderr.write('usage: node dist/cli.js default <email>\n');
        return 2;
      }
      await setDefaultAccount(account);
      process.stdout.write(`Default account is now ${account}\n`);
      return 0;
    }

    case 'logout': {
      const account = argv[1];
      if (account === undefined) {
        process.stderr.write('usage: node dist/cli.js logout <email>\n');
        return 2;
      }
      await removeAccount(account);
      process.stdout.write(`Removed stored credentials for ${account}\n`);
      return 0;
    }

    case 'scopes':
      process.stdout.write(`${scopesForConfig().join('\n')}\n`);
      return 0;

    case undefined:
    case '--help':
    case '-h':
      process.stdout.write(USAGE);
      return 0;

    default:
      process.stderr.write(`unknown command: ${command}\n\n${USAGE}`);
      return 2;
  }
}

main()
  .then((code) => process.exit(code))
  .catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });

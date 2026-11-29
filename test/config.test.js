import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseEnvFile, listProfiles, loadProfile, applyProfileFromArgs, ProfileError } from '../dist/config.js';

test('basic key/value pairs parse', () => {
  assert.deepEqual(parseEnvFile('A=1\nB=two\n'), { A: '1', B: 'two' });
});

test('comments and blank lines are ignored', () => {
  assert.deepEqual(parseEnvFile('# note\n\nA=1\n   # indented\nB=2'), { A: '1', B: '2' });
});

test('an export prefix is tolerated', () => {
  assert.deepEqual(parseEnvFile('export A=1'), { A: '1' });
});

test('quoted values keep their spaces and hashes', () => {
  assert.deepEqual(parseEnvFile('A="a b"\nB=\'c # d\''), { A: 'a b', B: 'c # d' });
});

test('an inline comment is stripped from an unquoted value only', () => {
  assert.deepEqual(parseEnvFile('A=1 # why\nB="2 # kept"'), { A: '1', B: '2 # kept' });
});

test('values containing = survive', () => {
  assert.deepEqual(parseEnvFile('A=a=b=c'), { A: 'a=b=c' });
});

test('lines without = are skipped rather than throwing', () => {
  assert.deepEqual(parseEnvFile('nonsense\nA=1'), { A: '1' });
});

function withConfigDir(files) {
  const dir = mkdtempSync(join(tmpdir(), 'gsheets-cfg-'));
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
  process.env.GSHEETS_CONFIG_DIR = dir;
  return dir;
}

test('profiles are listed from config dir, excluding the template', (t) => {
  withConfigDir({ 'work.env': 'A=1', 'personal.env': 'A=2', 'example.env': 'A=3', 'notes.md': 'x' });
  t.after(() => delete process.env.GSHEETS_CONFIG_DIR);
  assert.deepEqual(listProfiles(), ['personal', 'work']);
});

test('loading a profile populates the environment', (t) => {
  withConfigDir({ 'work.env': 'GSHEETS_DEFAULT_ACCOUNT=w@example.com\nGSHEETS_READ_ONLY=1' });
  t.after(() => {
    delete process.env.GSHEETS_CONFIG_DIR;
    delete process.env.GSHEETS_DEFAULT_ACCOUNT;
    delete process.env.GSHEETS_READ_ONLY;
    delete process.env.GSHEETS_PROFILE;
  });

  loadProfile('work');
  assert.equal(process.env.GSHEETS_DEFAULT_ACCOUNT, 'w@example.com');
  assert.equal(process.env.GSHEETS_READ_ONLY, '1');
  assert.equal(process.env.GSHEETS_PROFILE, 'work');
});

test('an existing environment variable is not overwritten by a profile', (t) => {
  withConfigDir({ 'work.env': 'GSHEETS_DEFAULT_ACCOUNT=file@example.com' });
  process.env.GSHEETS_DEFAULT_ACCOUNT = 'launch@example.com';
  t.after(() => {
    delete process.env.GSHEETS_CONFIG_DIR;
    delete process.env.GSHEETS_DEFAULT_ACCOUNT;
    delete process.env.GSHEETS_PROFILE;
  });

  const result = loadProfile('work');
  assert.equal(process.env.GSHEETS_DEFAULT_ACCOUNT, 'launch@example.com');
  assert.ok(!result.keys.includes('GSHEETS_DEFAULT_ACCOUNT'));
});

test('a missing profile names what is available', (t) => {
  withConfigDir({ 'work.env': 'A=1' });
  t.after(() => delete process.env.GSHEETS_CONFIG_DIR);
  assert.throws(() => loadProfile('nope'), (error) => {
    assert.ok(error instanceof ProfileError);
    assert.match(error.message, /Available: work/);
    return true;
  });
});

test('--profile without a name is rejected rather than silently ignored', (t) => {
  withConfigDir({});
  t.after(() => delete process.env.GSHEETS_CONFIG_DIR);
  assert.throws(() => applyProfileFromArgs(['--profile']), ProfileError);
  assert.throws(() => applyProfileFromArgs(['--profile', '--read-only']), ProfileError);
});

test('default.env loads when no profile is named', (t) => {
  withConfigDir({ 'default.env': 'GSHEETS_DEFAULT_ACCOUNT=d@example.com' });
  t.after(() => {
    delete process.env.GSHEETS_CONFIG_DIR;
    delete process.env.GSHEETS_DEFAULT_ACCOUNT;
    delete process.env.GSHEETS_PROFILE;
  });

  const result = applyProfileFromArgs([]);
  assert.equal(result?.profile, 'default');
  assert.equal(process.env.GSHEETS_DEFAULT_ACCOUNT, 'd@example.com');
});

test('no profile and no default.env is not an error', (t) => {
  withConfigDir({});
  t.after(() => delete process.env.GSHEETS_CONFIG_DIR);
  assert.equal(applyProfileFromArgs([]), undefined);
});

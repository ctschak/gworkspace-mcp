import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isExpiredCredential,
  reauthInstruction,
  loadServerConfig,
  assertWritable,
  googleMessage,
  WriteBlockedError,
} from '../dist/client.js';

test('an expired refresh token is recognised in each shape Google reports it', () => {
  assert.equal(isExpiredCredential({ response: { data: { error: 'invalid_grant' } } }), true);
  assert.equal(isExpiredCredential(new Error('invalid_grant')), true);
  assert.equal(isExpiredCredential(new Error('Token has been expired or revoked.')), true);
});

test('ordinary API failures are not mistaken for expired credentials', () => {
  assert.equal(isExpiredCredential(new Error('Unable to parse range: Sheet1!ZZ')), false);
  assert.equal(isExpiredCredential({ status: 429 }), false);
  assert.equal(isExpiredCredential(undefined), false);
  assert.equal(isExpiredCredential(null), false);
});

test('the re-auth instruction names the profile when one is active', (t) => {
  process.env.GSHEETS_PROFILE = 'work';
  process.env.GSHEETS_DEFAULT_ACCOUNT = 'w@example.com';
  t.after(() => {
    delete process.env.GSHEETS_PROFILE;
    delete process.env.GSHEETS_DEFAULT_ACCOUNT;
  });

  const message = reauthInstruction();
  assert.match(message, /w@example\.com/);
  assert.match(message, /login --profile work/);
  assert.match(message, /7 days/, 'the cause should be stated, not just the fix');
});

test('the re-auth instruction falls back to --account with no profile', (t) => {
  delete process.env.GSHEETS_PROFILE;
  process.env.GSHEETS_DEFAULT_ACCOUNT = 'p@example.com';
  t.after(() => delete process.env.GSHEETS_DEFAULT_ACCOUNT);

  assert.match(reauthInstruction(), /login --account p@example\.com/);
});

test('read-only mode refuses writes', () => {
  assert.throws(() => assertWritable({ readOnly: true, allowedIds: [] }, 'anything'), WriteBlockedError);
});

test('the allowlist permits listed ids and refuses the rest', () => {
  const config = { readOnly: false, allowedIds: ['abc'] };
  assert.doesNotThrow(() => assertWritable(config, 'abc'));
  assert.throws(() => assertWritable(config, 'xyz'), /not in GSHEETS_ALLOWED_IDS/);
});

test('an empty allowlist means no restriction', () => {
  assert.doesNotThrow(() => assertWritable({ readOnly: false, allowedIds: [] }, 'anything'));
});

test('config reads the flag and the environment, and trims the id list', (t) => {
  process.env.GSHEETS_ALLOWED_IDS = ' a , b ,, c ';
  t.after(() => {
    delete process.env.GSHEETS_ALLOWED_IDS;
    delete process.env.GSHEETS_READ_ONLY;
  });

  assert.deepEqual(loadServerConfig([]).allowedIds, ['a', 'b', 'c']);
  assert.equal(loadServerConfig(['--read-only']).readOnly, true);
  assert.equal(loadServerConfig([]).readOnly, false);
  process.env.GSHEETS_READ_ONLY = '1';
  assert.equal(loadServerConfig([]).readOnly, true);
});

test("Google's own message is preferred over a paraphrase", () => {
  assert.equal(
    googleMessage({ response: { data: { error: { message: 'Unable to parse range: Bad!A1' } } } }),
    'Unable to parse range: Bad!A1',
  );
  assert.equal(googleMessage({ errors: [{ message: 'from errors array' }] }), 'from errors array');
  assert.equal(googleMessage(new Error('plain')), 'plain');
});

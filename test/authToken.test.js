// Expiring login tokens (lib/authToken.js).
const test = require('node:test');
const assert = require('node:assert');
const { signingKey, makeToken, checkToken, MAX_AGE_S } = require('../lib/authToken');

const key = signingKey('pw', 'extra');
const DAY = 24 * 60 * 60 * 1000;
const t0 = Date.UTC(2026, 11, 7);

test('fresh token works and needs no refresh', () => {
  assert.deepStrictEqual(checkToken(makeToken(key, t0), key, t0 + 1000), { ok: true, refresh: false });
});

test('token older than a day works and asks for a refresh', () => {
  assert.deepStrictEqual(checkToken(makeToken(key, t0), key, t0 + 2 * DAY), { ok: true, refresh: true });
});

test('token past 90 days is refused', () => {
  assert.strictEqual(checkToken(makeToken(key, t0), key, t0 + MAX_AGE_S * 1000 + 1000).ok, false);
});

test('changing the date in a token breaks the signature', () => {
  const [v, issued, sig] = makeToken(key, t0).split('.');
  assert.strictEqual(checkToken(`${v}.${Number(issued) + 86400}.${sig}`, key, t0).ok, false);
});

test('different password or secret = token refused', () => {
  const tok = makeToken(key, t0);
  assert.strictEqual(checkToken(tok, signingKey('other', 'extra'), t0).ok, false);
  assert.strictEqual(checkToken(tok, signingKey('pw', 'other'), t0).ok, false);
});

test('old-style sha256 token and junk are refused', () => {
  const old = require('crypto').createHash('sha256').update('pw').digest('hex');
  for (const bad of [old, '', null, 'n1.abc.def', makeToken(key, t0) + 'x']) {
    assert.strictEqual(checkToken(bad, key, t0).ok, false);
  }
});

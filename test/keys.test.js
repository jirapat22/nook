// lib/keys.js: the one key check every door into Nook uses.
const test = require('node:test');
const assert = require('node:assert');
const { sameKey } = require('../lib/keys');

test('sameKey: right key passes, wrong / missing / different-length keys fail', () => {
  assert.strictEqual(sameKey('secret', 'secret'), true);
  assert.strictEqual(sameKey('secreT', 'secret'), false);
  assert.strictEqual(sameKey('secret-but-longer', 'secret'), false);   // no throw on length mismatch
  assert.strictEqual(sameKey(undefined, 'secret'), false);
  assert.strictEqual(sameKey('', 'secret'), false);
});

test('sameKey fails closed when no key is configured', () => {
  assert.strictEqual(sameKey('', ''), false);
  assert.strictEqual(sameKey('anything', undefined), false);
  assert.strictEqual(sameKey(undefined, null), false);
});

// Main flows through the REAL server: every middleware (auth gate, 5xx hook)
// and route, over real HTTP on a random port. Only the database is fake: a
// tiny stand-in that records each SQL call and answers from the rules below.
// (No browser, no real Postgres, so it runs anywhere, sandbox included.)
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

// ── Fake DB, installed BEFORE server.js loads so every route gets it ──
const calls = [];                       // [{ sql, params }] in order
const memories = new Map();             // id -> row, for the quick-memory flow
function answer(sql, params = []) {
  if (/INSERT INTO memories/i.test(sql)) {
    const [id, date, content, entry_mode] = params;
    // analyzed: true so the background AI tidy-up never runs in a test
    if (!memories.has(id)) memories.set(id, { id, date, content, entry_mode, analyzed: true });
    return [];
  }
  if (/FROM memories WHERE id = \$1/i.test(sql)) return memories.has(params[0]) ? [memories.get(params[0])] : [];
  if (/FROM memories/i.test(sql)) return [...memories.values()];
  return [];                            // everything else: "no rows"
}
const fakeDb = {
  query: async (sql, params) => { calls.push({ sql, params }); return { rows: answer(sql, params) }; },
  getClient: async () => ({ query: fakeDb.query, release() {} }),
};
const dbPath = path.join(__dirname, '..', 'db', 'db.js');
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: fakeDb };

process.env.APP_PASSWORD = 'test-password';
process.env.ORBIT_INGEST_SECRET = 'orbit-key';
delete process.env.NODE_ENV;            // "local", so the gate uses the password
const app = require('../server');

let base, server, token;
test.before(async () => {
  server = app.listen(0);
  await new Promise(r => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => server.close());

async function call(method, url, { body, auth = true, headers = {} } = {}) {
  const h = { ...headers };
  if (auth && token) h['x-app-token'] = token;
  if (body !== undefined) h['content-type'] = 'application/json';
  const r = await fetch(base + url, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => null) };
}

test('log in: wrong password is refused, the right one opens the API', async () => {
  assert.strictEqual((await call('POST', '/api/login', { body: { password: 'nope' }, auth: false })).status, 401);
  assert.strictEqual((await call('GET', '/api/memories', { auth: false })).status, 401);
  // A wrong-case path must still be gated (old bypass)
  assert.strictEqual((await call('GET', '/API/memories', { auth: false })).status, 401);

  const ok = await call('POST', '/api/login', { body: { password: 'test-password' }, auth: false });
  assert.strictEqual(ok.status, 200);
  token = ok.body.token;
  assert.ok(token);
  assert.strictEqual((await call('GET', '/api/memories')).status, 200);
  assert.strictEqual((await call('GET', '/api/memories', { headers: { 'x-app-token': token + 'x' }, auth: false })).status, 401);
});

test('quick memory: save, replay of the same save is not doubled, then it lists', async () => {
  const id = '11111111-2222-4333-8444-555555555555';
  const first = await call('POST', '/api/memories', { body: { id, content: '  Lent Ben $20 ', date: '2026-12-06' } });
  assert.strictEqual(first.status, 201);
  assert.strictEqual(first.body.content, 'Lent Ben $20');          // trimmed
  assert.strictEqual(first.body.date, '2026-12-06');
  // The offline queue can send the same save twice: still one memory
  assert.strictEqual((await call('POST', '/api/memories', { body: { id, content: 'Lent Ben $20' } })).status, 201);
  const list = await call('GET', '/api/memories');
  assert.strictEqual(list.body.length, 1);
  // Empty or bad-id saves are refused before the DB
  assert.strictEqual((await call('POST', '/api/memories', { body: { id, content: '   ' } })).status, 400);
  assert.strictEqual((await call('POST', '/api/memories', { body: { id: 'abc', content: 'x' } })).status, 400);
});

test('reading the journal: junk paging is clamped, a bad id is a 400 (no DB, no bug report)', async () => {
  calls.length = 0;
  const list = await call('GET', '/api/entries?limit=abc&offset=-5');
  assert.strictEqual(list.status, 200);
  const sent = calls.find(c => /FROM entries/i.test(c.sql)).params;
  assert.deepStrictEqual(sent.slice(-2), [50, 0]);                // defaults, not NaN / -5

  calls.length = 0;
  for (const [m, u] of [['GET', '/api/entries/abc'], ['DELETE', '/api/entries/abc'],
                        ['GET', '/api/people/not-a-uuid'], ['POST', '/api/people/x/merge'],
                        ['PUT', '/api/people/mention/1']]) {
    const r = await call(m, u, { body: m === 'GET' || m === 'DELETE' ? undefined : {} });
    assert.strictEqual(r.status, 400, `${m} ${u}`);
    assert.strictEqual(r.body.code, 'BAD_ID');
  }
  assert.strictEqual(calls.length, 0, 'bad ids never reach the database');

  const pending = await call('GET', '/api/entries/action-items/pending?limit=-1&days=abc');
  assert.strictEqual(pending.status, 200);
});

test('small input checks: weekly compare, settings body, Orbit webhook key', async () => {
  assert.strictEqual((await call('GET', '/api/insights/weekly-compare?week1=junk')).status, 400);
  assert.strictEqual((await call('GET', '/api/insights/weekly-compare?week1=2026-W49&week2=2026-W48')).status, 200);
  assert.strictEqual((await call('PUT', '/api/settings', { body: ['a', 'b'] })).status, 400);
  assert.strictEqual((await call('PUT', '/api/settings', { body: { theme: 'dark' } })).status, 200);

  const hook = (key) => call('POST', '/api/orbit/webhook', { body: { id: 'r1' }, auth: false, headers: { 'x-api-key': key } });
  assert.strictEqual((await hook('wrong')).status, 401);
  assert.strictEqual((await hook('orbit-key')).status, 200);
});

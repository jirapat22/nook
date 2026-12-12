// I.O.'s journal door (routes/io.js): body checks and the key gate, no DB needed.
const test = require('node:test');
const assert = require('node:assert');
const { parseJournal, requireIoKey } = require('../routes/io');

test('parseJournal accepts a normal day-talk', () => {
  assert.deepStrictEqual(parseJournal({ text: ' Good day at work ', date: '2026-12-03', time_of_day: 'evening' }),
    { date: '2026-12-03', time_of_day: 'evening', text: 'Good day at work' });
});

test('parseJournal rejects empty text, a bad date, and drops an unknown time of day', () => {
  assert.ok(parseJournal({ text: '', date: '2026-12-03' }).error);
  assert.ok(parseJournal({ text: 'hi', date: '3/12/2026' }).error);
  assert.ok(parseJournal({ text: 'x'.repeat(9000), date: '2026-12-03' }).error);
  assert.strictEqual(parseJournal({ text: 'hi', date: '2026-12-03', time_of_day: 'lunch' }).time_of_day, null);
});

function run(headers, envKey) {
  const old = process.env.IO_API_KEY;
  if (envKey === undefined) delete process.env.IO_API_KEY; else process.env.IO_API_KEY = envKey;
  let status = 200, passed = false;
  const res = { status(s) { status = s; return this; }, json() { return this; } };
  requireIoKey({ headers }, res, () => { passed = true; });
  if (old === undefined) delete process.env.IO_API_KEY; else process.env.IO_API_KEY = old;
  return { status, passed };
}

test('requireIoKey fails closed and checks the key', () => {
  assert.deepStrictEqual(run({ 'x-io-key': 'k' }, undefined), { status: 503, passed: false });
  assert.deepStrictEqual(run({}, 'secret'), { status: 401, passed: false });
  assert.deepStrictEqual(run({ 'x-io-key': 'wrong' }, 'secret'), { status: 401, passed: false });
  assert.deepStrictEqual(run({ 'x-io-key': 'secret' }, 'secret'), { status: 200, passed: true });
});

const { factsByPerson } = require('../routes/io');

test('factsByPerson keeps newest unique facts per person, capped at 8', () => {
  const rows = [
    { person_id: 'a', facts_extracted: ['Loves matcha', 'plays tennis'] },
    { person_id: 'b', facts_extracted: ['into Lego'] },
    { person_id: 'a', facts_extracted: ['loves matcha', '', null, ...Array.from({ length: 10 }, (_, i) => `fact ${i}`)] },
    { person_id: 'c', facts_extracted: 'not a list' },
  ];
  const got = factsByPerson(rows);
  assert.deepStrictEqual(got.get('b'), ['into Lego']);
  assert.strictEqual(got.get('a').length, 8);
  assert.deepStrictEqual(got.get('a').slice(0, 3), ['Loves matcha', 'plays tennis', 'fact 0']);
  assert.deepStrictEqual(got.get('c'), []);
});

test('the I.O. router has no route that writes a person', () => {
  const router = require('../routes/io');
  const routes = router.stack.filter((l) => l.route).map((l) => `${Object.keys(l.route.methods)[0]} ${l.route.path}`);
  assert.deepStrictEqual(routes.sort(), ['get /people', 'post /journal']);
});

// Orbit person cards (routes/orbit-people.js buildCards): pure shaping, no DB.
const test = require('node:test');
const assert = require('node:assert');
const { buildCards } = require('../routes/orbit-people');

const people = [{ id: 'a', name: 'Ana', relationship_type: 'friend' }, { id: 'b', name: 'Ben', relationship_type: null }];

test('newest journal mention, snippet, and birthday from a tagged memory', () => {
  const cards = buildCards(people,
    [{ person_id: 'a', date: new Date('2026-11-20T00:00:00Z'), context: 'Coffee with Ana', total: '7' },
     { person_id: 'a', date: new Date('2026-10-01T00:00:00Z'), context: 'older' }],
    [{ date: '2026-09-01', title: "Ana's birthday", content: '', event_date: '2027-03-14', people: [{ id: 'a', name: 'Ana' }] }]);
  assert.deepStrictEqual(cards[0], { id: 'a', name: 'Ana', relationship: 'friend', last_mentioned: '2026-11-20',
    snippet: 'Coffee with Ana', birthday: '03-14', mentions: 7 });
  assert.deepStrictEqual(cards[1], { id: 'b', name: 'Ben', relationship: null, last_mentioned: null, snippet: null, birthday: null, mentions: 0 });
});

test('a newer quick memory counts as the last mention; long snippets are cut', () => {
  const cards = buildCards([people[1]], [{ person_id: 'b', date: '2026-08-01', context: 'x'.repeat(300) }],
    [{ date: '2026-12-01', title: 'Lent Ben $20', content: '', event_date: null, people: [{ id: 'b' }] }]);
  assert.strictEqual(cards[0].last_mentioned, '2026-12-01');
  assert.strictEqual(cards[0].snippet, 'Lent Ben $20');
  const long = buildCards([people[1]], [{ person_id: 'b', date: '2026-08-01', context: 'x'.repeat(300) }], []);
  assert.ok(long[0].snippet.length <= 140 && long[0].snippet.endsWith('…'));
});

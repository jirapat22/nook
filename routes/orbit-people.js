'use strict';

// GET /api/orbit/people-cards (03/12/2026): a small read-only feed for Orbit
// Command's person cards. Tap a person in Orbit -> when they last came up in
// the journal (+ a short snippet), and their birthday if a Nook memory has it.
// Orbit also uses `last_mentioned` to softly highlight friends and family Pat
// hasn't written about in a while.
//
// Auth: X-API-Key = ORBIT_INGEST_SECRET (the key Nook and Orbit already share),
// constant-time compare, same as /api/orbit/memories-export. Read-only.

const crypto = require('crypto');
const express = require('express');
const db = require('../db/db');

const router = express.Router();
const SNIPPET = 140;

function keyOk(given) {
  const secret = process.env.ORBIT_INGEST_SECRET || '';
  if (!secret) return false;
  const a = crypto.createHash('sha256').update(String(given || '')).digest();
  const b = crypto.createHash('sha256').update(secret).digest();
  return crypto.timingSafeEqual(a, b);
}

const day = (d) => (d instanceof Date ? d.toISOString() : String(d || '')).slice(0, 10) || null;

// Pure: rows from the three queries -> one card per person. Exported for tests.
//   people:   [{id, name, relationship_type}]
//   mentions: [{person_id, date, context, total}]  newest per person; total = all their journal mentions
//   memories: [{date, title, content, event_date, people}]  people = [{id, name}]
function buildCards(people, mentions, memories) {
  const latest = new Map();
  for (const m of mentions) if (!latest.has(m.person_id)) latest.set(m.person_id, m);
  return people.map((p) => {
    const m = latest.get(p.id);
    let last = m ? day(m.date) : null;
    let snippet = m && m.context ? String(m.context).trim() : null;
    let birthday = null;
    for (const mem of memories) {
      const tagged = Array.isArray(mem.people) && mem.people.some((x) => x && x.id === p.id);
      if (!tagged) continue;
      // A quick memory about them counts as a mention too, if it's newer.
      const md = day(mem.date);
      if (md && (!last || md > last)) {
        last = md;
        snippet = String(mem.title || mem.content || '').trim() || snippet;
      }
      const text = `${mem.title || ''} ${mem.content || ''}`;
      if (!birthday && mem.event_date && /birthday|b'?day/i.test(text)) birthday = day(mem.event_date).slice(5); // "MM-DD"
    }
    if (snippet && snippet.length > SNIPPET) snippet = snippet.slice(0, SNIPPET - 1).trimEnd() + '…';
    return { id: p.id, name: p.name, relationship: p.relationship_type || null, last_mentioned: last, snippet, birthday,
      mentions: m ? Number(m.total) || 1 : 0 };
  });
}

router.get('/people-cards', async (req, res) => {
  if (!keyOk(req.headers['x-api-key'])) return res.status(401).json({ error: 'Unauthorized', code: 'UNAUTHORIZED' });
  try {
    const [people, mentions, memories] = await Promise.all([
      db.query('SELECT id, name, relationship_type FROM people ORDER BY name'),
      // Newest mention per person (DISTINCT ON keeps the first row of each person in this order).
      // (+ how many times they've come up in total, so Orbit can tell a close friend from a one-off)
      db.query(`SELECT DISTINCT ON (pm.person_id) pm.person_id, e.date, pm.context,
                       COUNT(*) OVER (PARTITION BY pm.person_id) AS total
                FROM person_mentions pm JOIN entries e ON e.id = pm.entry_id
                ORDER BY pm.person_id, e.date DESC, pm.mentioned_at DESC`),
      db.query(`SELECT date, title, content, event_date, people FROM memories
                WHERE jsonb_array_length(COALESCE(people, '[]'::jsonb)) > 0
                ORDER BY date DESC, created_at DESC`),
    ]);
    res.json({ people: buildCards(people.rows, mentions.rows, memories.rows) });
  } catch (err) {
    console.error('GET /api/orbit/people-cards error:', err);
    res.status(500).json({ error: 'Failed to load people', code: 'DB_ERROR' });
  }
});

module.exports = router;
module.exports.buildCards = buildCards;

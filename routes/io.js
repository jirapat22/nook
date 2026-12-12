'use strict';

// I.O. (Pat's Discord + voice assistant) door into Nook (03/12/2026).
//
// When Pat talks to I.O. about his day and says "yes, save it", I.O. posts
// what he said here and it becomes a normal journal entry. I.O. only sends the
// raw words: Nook's own AI tidy-up (summary, themes, mood, people) runs the
// usual way, through the app's "analyse entries saved without AI" auto-heal the
// next time Pat opens Nook. So the entry looks exactly like one made in the app.
//
// Its own key (IO_API_KEY, header x-io-key), failing closed when unset. It can
// CREATE journal entries and (12/12/2026, Pat approved item 9b) READ the people
// cards below. It can't change or delete anything, and there is no route here
// that writes a person.

const express = require('express');
const db = require('../db/db');
const { buildCards } = require('./orbit-people');

const router = express.Router();
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_TEXT = 8000;            // a long ramble is fine, an accidental megabyte isn't
const TIMES = ['morning', 'afternoon', 'evening', 'night'];

// sameKey: constant-time key check, shared with the other doors (lib/keys.js).
const { sameKey } = require('../lib/keys');

function requireIoKey(req, res, next) {
  const required = (process.env.IO_API_KEY || '').trim();
  if (!required) return res.status(503).json({ error: 'I.O. access is not configured' });
  if (!req.headers['x-io-key'] || !sameKey(req.headers['x-io-key'], required)) {
    return res.status(401).json({ error: 'invalid or missing I.O. key' });
  }
  next();
}

// Pure check of the posted body, kept separate so it can be tested without a DB.
// Returns { error } or { date, time_of_day, text }.
function parseJournal(body) {
  const b = body || {};
  const text = String(b.text || '').trim();
  if (!text) return { error: 'text is required' };
  if (text.length > MAX_TEXT) return { error: `text is too long (max ${MAX_TEXT} characters)` };
  // I.O. sends Pat's NZ date: the server here runs in UTC and would be a day off in the evening.
  if (!DATE_RE.test(b.date || '')) return { error: 'date (YYYY-MM-DD) is required' };
  const time_of_day = TIMES.includes(b.time_of_day) ? b.time_of_day : null;
  return { date: b.date, time_of_day, text };
}

// POST /api/io/journal {text, date, time_of_day?} -> 201 {id, date}
router.post('/journal', requireIoKey, async (req, res) => {
  const p = parseJournal(req.body);
  if (p.error) return res.status(400).json({ error: p.error });
  try {
    // raw_transcript = exactly what was heard; cleaned_content = what the entry
    // shows until Nook's AI tidy-up fills in the summary. entry_mode 'voice'
    // because these come from talking to I.O.
    const { rows } = await db.query(
      `INSERT INTO entries (date, time_of_day, raw_transcript, cleaned_content, entry_mode)
       VALUES ($1, $2, $3, $3, 'voice') RETURNING id, date`,
      [p.date, p.time_of_day, p.text],
    );
    res.status(201).json({ id: rows[0].id, date: p.date });
  } catch (err) {
    console.error('POST /api/io/journal error:', err);
    res.status(500).json({ error: 'Failed to save the entry' });
  }
});

// GET /api/io/people (12/12/2026, approved 9b): READ-ONLY person cards for I.O.'s
// birthday reminders (7 days ahead + gift ideas from the Mac's local AI) and its
// Sunday "you haven't mentioned X in a while" line. Same cards Orbit gets
// (name, relationship, birthday "MM-DD" from a Nook memory, last_mentioned,
// mentions), plus up to MAX_FACTS short facts from the journal ("loves
// matcha") so the gift ideas have something real to go on. No snippets of
// entries: I.O. only needs who and when, not what Pat wrote.
const MAX_FACTS = 8;

// Pure: facts rows [{person_id, facts_extracted}] newest first -> Map(id -> unique facts). Exported for tests.
function factsByPerson(rows) {
  const out = new Map();
  for (const r of rows) {
    const list = out.get(r.person_id) || [];
    for (const f of (Array.isArray(r.facts_extracted) ? r.facts_extracted : [])) {
      const t = String(f || '').trim();
      if (!t || list.length >= MAX_FACTS || list.some((x) => x.toLowerCase() === t.toLowerCase())) continue;
      list.push(t.slice(0, 120));
    }
    out.set(r.person_id, list);
  }
  return out;
}

router.get('/people', requireIoKey, async (req, res) => {
  try {
    const [people, mentions, memories, facts] = await Promise.all([
      db.query('SELECT id, name, relationship_type FROM people ORDER BY name'),
      db.query(`SELECT DISTINCT ON (pm.person_id) pm.person_id, e.date, pm.context,
                       COUNT(*) OVER (PARTITION BY pm.person_id) AS total
                FROM person_mentions pm JOIN entries e ON e.id = pm.entry_id
                ORDER BY pm.person_id, e.date DESC, pm.mentioned_at DESC`),
      db.query(`SELECT date, title, content, event_date, people FROM memories
                WHERE jsonb_array_length(COALESCE(people, '[]'::jsonb)) > 0
                ORDER BY date DESC, created_at DESC`),
      db.query(`SELECT pm.person_id, pm.facts_extracted FROM person_mentions pm JOIN entries e ON e.id = pm.entry_id
                WHERE jsonb_array_length(COALESCE(pm.facts_extracted, '[]'::jsonb)) > 0
                ORDER BY e.date DESC, pm.mentioned_at DESC`),
    ]);
    const likes = factsByPerson(facts.rows);
    const cards = buildCards(people.rows, mentions.rows, memories.rows).map(({ snippet, ...c }) => // eslint-disable-line no-unused-vars
      ({ ...c, facts: likes.get(c.id) || [] }));
    res.json({ people: cards });
  } catch (err) {
    console.error('GET /api/io/people error:', err);
    res.status(500).json({ error: 'Failed to load people' });
  }
});

module.exports = router;
module.exports.factsByPerson = factsByPerson;
module.exports.parseJournal = parseJournal;
module.exports.requireIoKey = requireIoKey;

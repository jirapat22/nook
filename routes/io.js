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
// only CREATE journal entries: it can't read, change or delete anything.

const crypto = require('crypto');
const express = require('express');
const db = require('../db/db');

const router = express.Router();
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_TEXT = 8000;            // a long ramble is fine, an accidental megabyte isn't
const TIMES = ['morning', 'afternoon', 'evening', 'night'];

function sameKey(given, required) {
  // Hash both to a fixed length so timingSafeEqual can't throw on a length
  // mismatch, and the compare time says nothing about how close a guess was.
  const a = crypto.createHash('sha256').update(String(given || '')).digest();
  const b = crypto.createHash('sha256').update(required).digest();
  return crypto.timingSafeEqual(a, b);
}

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

module.exports = router;
module.exports.parseJournal = parseJournal;
module.exports.requireIoKey = requireIoKey;

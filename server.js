require('dotenv').config();
// Pin the server clock to UTC before anything constructs a Date. node-postgres
// parses a DATE column into a JS Date at *local* midnight, and this file then
// reads it back with getUTC* while deriving "today" from local getters — which
// only agree when the host is UTC. Railway happens to be (entry dates come
// back as ...T00:00:00.000Z), so this changes nothing today; it stops a host
// timezone change from silently shifting every date by a day.
process.env.TZ = process.env.TZ || 'UTC';
const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const db = require('./db/db');

const entriesRouter = require('./routes/entries');
const aiRouter = require('./routes/ai');
const insightsRouter = require('./routes/insights');
const peopleRouter = require('./routes/people');
const tagsRouter = require('./routes/tags');
const memoriesRouter = require('./routes/memories');
const ioRouter = require('./routes/io');
const orbitPeopleRouter = require('./routes/orbit-people');
const {
  syncAllPeople, markPersonDeleted, resolveBugReport,
  flushUnsyncedPeople, reconcileOrbitNodes,
} = require('./lib/orbit');
const { sameKey } = require('./lib/keys');
const { UUID_RE } = require('./lib/ids');
const { saveReport, reportHandled, flushUnsent } = require('./lib/reports');
const { computeStreak, toDateStr, serverToday, ACTIVE_DATES_SQL } = require('./lib/streak');

const app = express();
const PORT = process.env.PORT || 3000;

// Auto-initialise database schema on startup (idempotent — uses IF NOT EXISTS)
async function initDB() {
  try {
    const schema = fs.readFileSync(path.join(__dirname, 'db', 'schema.sql'), 'utf8');
    await db.query(schema);
    console.log('✅ Database schema ready');
  } catch (err) {
    console.error('❌ Database init error:', err.message);
    // Don't crash — app still starts, individual routes will surface errors
  }
}

// Old address → new domain. Since 18/10/2026 the app lives at
// nook.jirapat.dev; a browser visiting the old *.up.railway.app address gets a
// permanent (301) redirect so bookmarks move over by themselves.
// Only page loads (GET/HEAD) are redirected — /api keeps working on the old
// address, so an old installed PWA can still flush its offline queue
// (a redirect can drop the auth header or turn a POST into a GET).
// Registered before express.static so old-address page loads never get served.
const CANONICAL_HOST = 'nook.jirapat.dev';
app.use((req, res, next) => {
  const onOldHost = (req.get('host') || '').endsWith('.up.railway.app');
  const isPageLoad = req.method === 'GET' || req.method === 'HEAD';
  const isMachinePath = req.path.startsWith('/api') || req.path === '/health';
  if (onOldHost && isPageLoad && !isMachinePath) {
    return res.redirect(301, `https://${CANONICAL_HOST}${req.originalUrl}`);
  }
  next();
});

// Middleware
// No CORS middleware: the frontend is served from this same Express app
// (express.static below) and every fetch() call uses a relative /api/...
// path — there's no legitimate cross-origin browser use case. A permissive
// cors() here was effectively "any website can call this API" whenever
// APP_PASSWORD is unset, since the browser wouldn't block the request.
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));

// Capture any 5xx response as a backend report (route-handled DB errors etc.),
// in one place instead of touching every catch block. The global error handler
// below reports uncaught errors with a real stack and sets _reported to avoid a
// duplicate here. Skips the report endpoint itself (no self-loops).
app.use((req, res, next) => {
  const origJson = res.json.bind(res);
  res.json = (body) => { res.locals._body = body; return origJson(body); };
  res.on('finish', () => {
    const b = res.locals._body || {};
    // AUTH_NOT_CONFIGURED is a deployment state, not a crash: it's returned
    // before any handler runs, on *every* API call, for as long as
    // APP_PASSWORD is unset. Reporting it filed one bug per request and
    // buried the real reports under a flood of identical ones.
    if (res.statusCode >= 500 && !res.locals._reported
        && req.path !== '/api/reports' && b.code !== 'AUTH_NOT_CONFIGURED') {
      reportHandled(new Error(b.error || `HTTP ${res.statusCode}`),
        { method: req.method, path: req.originalUrl, code: b.code, statusCode: res.statusCode });
    }
  });
  next();
});

// ─── Auth: optional shared-password gate ────────────────────────────
// Set APP_PASSWORD in the environment to lock the API. When it's unset, the
// app stays open (so existing/local deploys don't break). The client gets a
// signed token that expires (lib/authToken.js) after /api/login and sends it
// as x-app-token on every request. EXPECTED_TOKEN is now just "is a password
// set?"; the token itself is checked with checkToken.
const APP_PASSWORD = process.env.APP_PASSWORD || '';
const { signingKey, makeToken, checkToken } = require('./lib/authToken');
const TOKEN_KEY = APP_PASSWORD ? signingKey(APP_PASSWORD, process.env.TOKEN_SECRET || '') : null;
const EXPECTED_TOKEN = TOKEN_KEY ? true : null;

// Failing open is fine on localhost, but on a public host it means the whole
// journal — entries, people, notes — is readable AND writable by anyone with
// the URL, silently. So: warn locally, refuse to serve the API in production.
// (`/health` is deliberately outside /api/* so Railway's healthcheck still
// passes and this doesn't turn into a restart loop.)
const IS_HOSTED = !!(process.env.RAILWAY_ENVIRONMENT || process.env.NODE_ENV === 'production');
if (!EXPECTED_TOKEN) {
  console.warn('');
  console.warn('  ⚠️  APP_PASSWORD is not set — the API is UNAUTHENTICATED.');
  console.warn('     Every /api/* route would be open to anyone with this URL,');
  console.warn('     including reading and deleting entries.');
  console.warn(IS_HOSTED
    ? '     Refusing to serve /api/* until APP_PASSWORD is set.'
    : '     Allowed here because this looks like local development.');
  console.warn('');
}
// orbit-summary stays public (Orbit's widget fetches it); login is how you
// get in; orbit/webhook is authenticated separately below via the shared
// ORBIT_INGEST_SECRET (X-API-Key), not the app password — Orbit calling in
// has no way to know a Nook user's x-app-token.
// orbit/memories-export is the same: the vault's daily GitHub Action pulls
// memories with that key.
// io/journal is I.O. (Pat's assistant) saving a voice day-talk as an entry: it
// checks its own IO_API_KEY inside routes/io.js. io/people is I.O.'s READ-ONLY
// people cards (birthdays, last mentioned), same key, checked there too.
const AUTH_EXEMPT = new Set(['/api/login', '/api/orbit-summary', '/api/orbit/webhook', '/api/orbit/memories-export', '/api/io/journal', '/api/io/people', '/api/orbit/people-cards']);

// Login guess limit (audit 10/11/2026). Nook is public through the tunnel and the
// password is the only lock on the journal, so cap wrong guesses: 10 per IP and
// 100 overall per 15 minutes. Cloudflare puts the real visitor IP in
// CF-Connecting-IP (req.ip would be the tunnel container). In memory is enough:
// a restart only resets the count, it never locks Pat out for long.
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_PER_IP = 10;
const LOGIN_MAX_TOTAL = 100;
const loginFails = new Map();   // ip -> [timestamps of wrong guesses]
function recentFails(key, now) {
  const list = (loginFails.get(key) || []).filter(t => now - t < LOGIN_WINDOW_MS);
  if (list.length) loginFails.set(key, list); else loginFails.delete(key);
  return list;
}

app.post('/api/login', (req, res) => {
  if (!EXPECTED_TOKEN) return res.json({ ok: true, token: null, authRequired: false });
  const now = Date.now();
  const ip = String(req.headers['cf-connecting-ip'] || req.ip || 'unknown');
  if (recentFails(ip, now).length >= LOGIN_MAX_PER_IP || recentFails('*', now).length >= LOGIN_MAX_TOTAL) {
    return res.status(429).json({ ok: false, error: 'Too many wrong passwords. Try again in 15 minutes.', code: 'RATE_LIMITED' });
  }
  const pw = Buffer.from(String((req.body && req.body.password) || ''));
  const expected = Buffer.from(APP_PASSWORD);
  const ok = pw.length === expected.length && crypto.timingSafeEqual(pw, expected);
  if (ok) return res.json({ ok: true, token: makeToken(TOKEN_KEY), authRequired: true });
  loginFails.set(ip, [...recentFails(ip, now), now]);
  loginFails.set('*', [...recentFails('*', now), now]);
  return res.status(401).json({ ok: false, error: 'Wrong password', code: 'BAD_PASSWORD' });
});

app.use((req, res, next) => {
  // Match on a lowercased path. Express's own routing is case-INSENSITIVE by
  // default, so `app.use('/api/entries', ...)` happily serves `GET
  // /API/entries` — but a case-sensitive `req.path.startsWith('/api/')` here
  // said "not an API request" and waved it straight through to the handler.
  // That was a full auth bypass (read *and* write: `DELETE /API/entries/:id`
  // ran too) for anyone who just changed the case of the prefix. This gate
  // must never be narrower than the router it guards.
  const apiPath = req.path.toLowerCase();
  if (!apiPath.startsWith('/api/')) return next();     // app shell + static stay open
  // No password configured on a hosted deploy: serve nothing rather than
  // serve everything. Static assets still load so the app can render and
  // explain itself instead of just hanging.
  if (!EXPECTED_TOKEN && IS_HOSTED) {
    return res.status(503).json({
      error: 'This Nook has no APP_PASSWORD set, so its API is disabled. Set APP_PASSWORD in the server environment to unlock it.',
      code: 'AUTH_NOT_CONFIGURED',
    });
  }
  if (!EXPECTED_TOKEN) return next();                  // local dev, auth disabled
  if (AUTH_EXEMPT.has(apiPath)) return next();
  const tok = (req.headers.authorization || '').replace(/^Bearer\s+/i, '') || req.headers['x-app-token'] || '';
  const check = checkToken(tok, TOKEN_KEY);                 // signature + not expired
  if (check.ok) {
    // Older than a day: hand back a fresh one so a device in use never hits the 90-day wall.
    if (check.refresh) res.setHeader('x-new-token', makeToken(TOKEN_KEY));
    return next();
  }
  return res.status(401).json({ error: 'Unauthorized', code: 'UNAUTHORIZED' });
});

// Bug/idea reports — store locally + best-effort forward to Orbit. Always
// resolves fast and never errors out to the client (reporting must not block).
app.post('/api/reports', async (req, res) => {
  try {
    const { source, message, stack, context } = req.body || {};
    const result = await saveReport({ source, message, stack, context });
    res.status(201).json({ ok: true, ...result });
  } catch {
    res.status(200).json({ ok: false });
  }
});

// Recent reports for the in-app viewer.
app.get('/api/reports', async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit) || 50, 200);
    const r = await db.query(
      `SELECT id, app, source, message, context, orbit_sent, created_at
       FROM reports ORDER BY created_at DESC LIMIT $1`,
      [limit]
    );
    res.json(r.rows);
  } catch (err) {
    res.status(500).json({ error: 'Failed to load reports', code: 'DB_ERROR' });
  }
});

// Clear captured reports — either all of them, or a single one via ?id=.
// For "I've seen this, stop showing it" once you've diagnosed/fixed an
// issue, not for hiding errors as they happen (auto-capture keeps running).
// Deliberately local-only — does not touch Orbit. See POST /:id/resolve
// below for the "this is actually done" path used by the Ideas & Bugs
// checklist, which does propagate.
app.delete('/api/reports', async (req, res) => {
  try {
    const { id } = req.query;
    const result = id
      ? await db.query('DELETE FROM reports WHERE id = $1', [id])
      : await db.query('DELETE FROM reports');
    res.json({ ok: true, deleted: result.rowCount });
  } catch (err) {
    res.status(500).json({ error: 'Failed to clear reports', code: 'DB_ERROR' });
  }
});

// Resolve EVERY captured report: mark each one resolved on Orbit, then drop
// the local row.
//
// This is the path that was missing. The reports viewer's only bulk action was
// DELETE /api/reports, which is deliberately local-only — and the single
// Orbit-propagating resolve below was wired exclusively to the Ideas & Bugs
// checklist, which only ever contains notes the user typed by hand. So an
// auto-captured error (which is nearly all of them) had NO route out of
// Orbit's inbox from inside Nook, and worse, "Clear all" hid it locally while
// leaving it in Orbit forever — so it kept coming back in every digest with
// nothing left on this side to explain why.
//
// Unlike the single-report resolve, a row whose Orbit call FAILED is kept
// locally so it can be retried; losing the backlog to a transient Orbit outage
// would put us right back in the same hole.
app.post('/api/reports/resolve-all', async (req, res) => {
  try {
    const r = await db.query('SELECT id, orbit_id FROM reports ORDER BY created_at ASC');
    let resolved = 0, orphaned = 0, failed = 0;
    for (const row of r.rows) {
      if (!row.orbit_id) {
        // Forwarded before the orbit_id column existed (or never forwarded).
        // Orbit matches by id only, with no content fallback, so this one can
        // never be resolved remotely — drop it here and report the count.
        orphaned++;
        await db.query('DELETE FROM reports WHERE id = $1', [row.id]);
        continue;
      }
      const out = await resolveBugReport(row.orbit_id).catch(err => ({ ok: false, error: err.message }));
      if (out.ok || out.skipped) {
        resolved++;
        await db.query('DELETE FROM reports WHERE id = $1', [row.id]);
      } else {
        failed++;
      }
    }
    res.json({ ok: true, resolved, orphaned, failed, total: r.rows.length });
  } catch (err) {
    console.error('POST /api/reports/resolve-all error:', err);
    res.status(500).json({ error: 'Failed to resolve reports', code: 'DB_ERROR' });
  }
});

// Resolve a report — used by the Ideas & Bugs checklist (settings.js) when a
// bug/idea note is checked done or deleted. Awaits Orbit's actual result
// (a single PATCH — worth the extra round-trip to know it really worked)
// and includes it in the response so the caller isn't just told "ok" for a
// call that only touched the local row. Always removes the local row
// regardless of Orbit's outcome, same as before.
app.post('/api/reports/:id/resolve', async (req, res) => {
  try {
    const r = await db.query('SELECT orbit_id FROM reports WHERE id = $1', [req.params.id]);
    const orbitId = r.rows[0]?.orbit_id;
    const orbitResult = orbitId
      ? await resolveBugReport(orbitId).catch(err => ({ ok: false, error: err.message }))
      : { skipped: true, reason: 'report has no orbit_id' };
    await db.query('DELETE FROM reports WHERE id = $1', [req.params.id]);
    res.json({ ok: true, orbit: orbitResult });
  } catch (err) {
    res.status(500).json({ error: 'Failed to resolve report', code: 'DB_ERROR' });
  }
});

// Orbit → Nook webhook: fired when a bug/idea report resolves on Orbit's
// side. Fires for BOTH a resolve done directly in Orbit's UI and as an echo
// of Nook's own PATCH resolve call above (same handler on Orbit's end
// serves both paths) — so this must be idempotent: if the local row is
// already gone (Nook resolved it first), this is a harmless no-op.
// Auth is the shared ORBIT_INGEST_SECRET via X-API-Key, not the app
// password — see AUTH_EXEMPT above.
// GET /api/orbit/memories-export — every quick memory, for the Obsidian
// vault's daily export (.github/workflows/daily-memories.yml in orbit-vault).
// All of them, every time: there are few and they're short, and rebuilding the
// whole set means edits and deletes in Nook show up in the vault too.
// Auth: X-API-Key = ORBIT_INGEST_SECRET, compared in constant time so the key
// can't be guessed a character at a time from response timings.
app.get('/api/orbit/memories-export', async (req, res) => {
  if (!sameKey(req.headers['x-api-key'], process.env.ORBIT_INGEST_SECRET)) {
    return res.status(401).json({ error: 'Unauthorized', code: 'UNAUTHORIZED' });
  }
  try {
    const { rows } = await db.query(
      `SELECT id, date, created_at, content, entry_mode, title, kind, tags, people, event_date
       FROM memories ORDER BY date, created_at`
    );
    res.json({
      exported_at: new Date().toISOString(),
      memories: rows.map(m => ({ ...m, date: toDateStr(m.date), event_date: toDateStr(m.event_date) })),
    });
  } catch (err) {
    console.error('memories-export error:', err);
    res.status(500).json({ error: 'Export failed', code: 'EXPORT_ERROR' });
  }
});

app.post('/api/orbit/webhook', async (req, res) => {
  // Constant-time like every other door (lib/keys.js); this one used a plain !==.
  if (!sameKey(req.headers['x-api-key'], process.env.ORBIT_INGEST_SECRET)) {
    return res.status(401).json({ error: 'Unauthorized', code: 'UNAUTHORIZED' });
  }
  const { id, app: sourceApp } = req.body || {};
  if (!id) return res.status(400).json({ error: 'id required', code: 'VALIDATION_ERROR' });
  // Defensive only — a correct sender should never call this for another
  // app's report, but nothing stops treating a wrong-app id as "not ours."
  if (sourceApp && sourceApp !== 'nook') return res.json({ ok: true, skipped: 'not a nook report' });

  try {
    const r = await db.query('SELECT id FROM reports WHERE orbit_id = $1', [id]);
    const localReportId = r.rows[0]?.id;
    if (localReportId) {
      await db.query('DELETE FROM reports WHERE id = $1', [localReportId]);
      // The Ideas & Bugs checklist note (settings.dev_notes) references this
      // report by Nook's local id, not Orbit's — filter it out there too so
      // a note resolved on Orbit's side doesn't keep sitting in the checklist.
      const s = await db.query("SELECT value FROM settings WHERE key = 'dev_notes'");
      const notes = Array.isArray(s.rows[0]?.value) ? s.rows[0].value : [];
      const filtered = notes.filter(n => n.report_id !== localReportId);
      if (filtered.length !== notes.length) {
        await db.query(
          "INSERT INTO settings (key, value) VALUES ('dev_notes', $1) ON CONFLICT (key) DO UPDATE SET value = $1",
          [JSON.stringify(filtered)]
        );
      }
    }
    res.json({ ok: true });
  } catch (err) {
    console.error('POST /api/orbit/webhook error:', err);
    res.status(500).json({ error: 'Failed to process webhook', code: 'DB_ERROR' });
  }
});

// Health check — Railway (railway.toml) polls this and restarts the service
// on failure. It used to return "ok" unconditionally, so a broken DB
// connection or a schema init failure (initDB() below swallows those to
// keep the process alive) would show as a healthy green check while every
// /api/* route was actually 500ing. Ping the DB so a real outage surfaces.
app.get('/health', async (req, res) => {
  try {
    await db.query('SELECT 1');
    res.json({ status: 'ok', db: 'ok', timestamp: new Date().toISOString() });
  } catch (err) {
    res.status(503).json({ status: 'error', db: 'unreachable', timestamp: new Date().toISOString() });
  }
});

// Settings API (simple CRUD on the settings table)
app.get('/api/settings', async (req, res) => {
  try {
    const result = await db.query('SELECT key, value FROM settings');
    const settings = {};
    result.rows.forEach(row => { settings[row.key] = row.value; });
    // Never expose the secret over the API — only whether one is saved.
    const k = settings.groq_api_key;
    settings.groq_api_key_set = typeof k === 'string' && k !== 'null' && k.replace(/"/g, '').trim() !== '';
    delete settings.groq_api_key;
    res.json(settings);
  } catch (err) {
    console.error('GET /api/settings error:', err);
    res.status(500).json({ error: 'Failed to load settings', code: 'DB_ERROR' });
  }
});

app.put('/api/settings/:key', async (req, res) => {
  const { key } = req.params;
  const { value } = req.body;
  try {
    await db.query(
      'INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = $2',
      [key, JSON.stringify(value)]
    );
    res.json({ key, value });
  } catch (err) {
    console.error('PUT /api/settings error:', err);
    res.status(500).json({ error: 'Failed to save setting', code: 'DB_ERROR' });
  }
});

app.put('/api/settings', async (req, res) => {
  const updates = req.body;
  // Must be a { key: value } object. A list used to save junk keys "0", "1"...
  if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
    return res.status(400).json({ error: 'Send an object of { key: value }', code: 'VALIDATION_ERROR' });
  }
  const client = await db.getClient();
  try {
    await client.query('BEGIN');
    for (const [key, value] of Object.entries(updates)) {
      await client.query(
        'INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = $2',
        [key, JSON.stringify(value)]
      );
    }
    await client.query('COMMIT');
    res.json({ updated: Object.keys(updates).length });
  } catch (err) {
    // .catch on the ROLLBACK, matching every other transaction in the app. On
    // Express 4 an async handler that rejects never reaches the error handler,
    // so a ROLLBACK that itself throws (dead connection) left the request
    // hanging forever instead of returning a 500.
    await client.query('ROLLBACK').catch(() => {});
    console.error('PUT /api/settings bulk error:', err);
    res.status(500).json({ error: 'Failed to save settings', code: 'DB_ERROR' });
  } finally {
    client.release();
  }
});

// Export routes
app.get('/api/export/json', async (req, res) => {
  try {
    const [entries, people, mentions, memories] = await Promise.all([
      db.query('SELECT * FROM entries ORDER BY date DESC'),
      db.query('SELECT * FROM people ORDER BY name'),
      db.query('SELECT * FROM person_mentions ORDER BY mentioned_at DESC'),
      db.query('SELECT * FROM memories ORDER BY date DESC, created_at DESC'),
    ]);
    res.json({
      exported_at: new Date().toISOString(),
      entries: entries.rows,
      people: people.rows,
      person_mentions: mentions.rows,
      memories: memories.rows,
    });
  } catch (err) {
    console.error('Export JSON error:', err);
    res.status(500).json({ error: 'Export failed', code: 'EXPORT_ERROR' });
  }
});

app.get('/api/export/pdf', (req, res) => {
  res.status(501).json({
    error: 'PDF export is coming soon',
    code: 'NOT_IMPLEMENTED',
    message: 'This feature is on the roadmap. Use JSON export for now.',
  });
});

// API routes
app.use('/api/entries', entriesRouter);
app.use('/api/ai', aiRouter);
app.use('/api/insights', insightsRouter);
app.use('/api/people', peopleRouter);
app.use('/api/tags', tagsRouter);
app.use('/api/memories', memoriesRouter);
app.use('/api/io', ioRouter);               // I.O.'s own key: create journal + read people (routes/io.js)
app.use('/api/orbit', orbitPeopleRouter);   // people-cards: Orbit's key, read-only (routes/orbit-people.js)

// ─── Orbit integration ──────────────────────────────────────────────
// PART 2 — Public live-data summary for the Orbit hub.
// Returns Nook's most useful current stat: journal streak + freshness.
// Registered BEFORE the SPA catch-all so it returns JSON, not index.html.
app.get('/api/orbit-summary', async (req, res) => {
  try {
    const todayStr = serverToday();

    // Latest journal entry OR quick memory — for freshness only, matching
    // what counts toward the streak. Text is deliberately not selected: this
    // endpoint is public (see the stat line below).
    const lastEntry = await db.query(`
      SELECT date, created_at FROM entries
      UNION ALL
      SELECT date, created_at FROM memories
      ORDER BY date DESC, created_at DESC
      LIMIT 1
    `);
    // Distinct journaled days, for streak calculation. Shares the one
    // implementation with /api/insights/streaks — this used to be a third
    // hand-rolled copy that mixed local and UTC date getters.
    const distinctDates = await db.query(ACTIVE_DATES_SQL);
    const { current: streak } = computeStreak(distinctDates.rows.map(r => r.date), todayStr);

    if (!lastEntry.rows.length) {
      return res.json({
        label: 'Journal',
        stat: 'No entries yet',
        status: 'paused',
        updatedAt: new Date().toISOString(),
      });
    }

    const last = lastEntry.rows[0];
    const lastStr = toDateStr(last.date);
    const daysSince = Math.floor((new Date(todayStr) - new Date(lastStr)) / 86400000);

    // Status: today/yesterday = active, 2-3 days = warning, older = paused
    const status = daysSince <= 1 ? 'active' : daysSince <= 3 ? 'warning' : 'paused';

    const streakLabel = streak > 0 ? `🔥 ${streak}-day streak` : 'No streak';
    const freshness = daysSince === 0 ? 'today' : daysSince === 1 ? 'yesterday' : `${daysSince} days ago`;
    // Deliberately no entry text here. This endpoint is exempt from the auth
    // gate so Orbit's widget can poll it, which meant the snippet — a line of
    // the latest entry, names and all — was world-readable to anyone who
    // found the URL. Streak and freshness convey the same "am I keeping up?"
    // signal without publishing any journal content.
    const stat = `${streakLabel} · last logged ${freshness}`;

    res.json({
      label: 'Journal',
      stat,
      status,
      updatedAt: (last.created_at || new Date()).toISOString(),
    });
  } catch (err) {
    console.error('GET /api/orbit-summary error:', err);
    // Even on failure, return a valid shape so Orbit's widget doesn't break
    res.json({
      label: 'Journal',
      stat: 'unavailable',
      status: 'paused',
      updatedAt: new Date().toISOString(),
    });
  }
});

// PART 3 — On-demand bulk resync of all Nook people to Orbit.
// Useful when first connecting, or after a re-deploy with new ORBIT_* env vars.
app.post('/api/sync-orbit', async (req, res) => {
  try {
    const result = await syncAllPeople();
    res.json(result);
  } catch (err) {
    console.error('POST /api/sync-orbit error:', err);
    res.status(500).json({ error: 'Sync failed', code: 'ORBIT_ERROR' });
  }
});

// Diff Orbit's node list against Nook's people. Read-only — it reports what
// disagrees, it never archives anything, because the match is by name (Orbit's
// list returns its own node ids, not the externalId Nook sent) and a name
// collision is not enough evidence to remove someone's contact automatically.
app.get('/api/orbit/reconcile', async (req, res) => {
  try {
    const result = await reconcileOrbitNodes();
    if (result.skipped) return res.json(result);
    if (!result.ok) {
      return res.status(502).json({
        error: `Could not read Orbit's node list${result.status ? ` (HTTP ${result.status})` : ''}`,
        code: 'ORBIT_ERROR',
        detail: result.error || result.body,
      });
    }
    res.json(result);
  } catch (err) {
    console.error('GET /api/orbit/reconcile error:', err);
    res.status(500).json({ error: 'Reconcile failed', code: 'ORBIT_ERROR' });
  }
});

// Every id must be a real UUID. This validated nothing before, so pasting the
// snippet without substituting the placeholder pushed a node with externalId
// "nook-person-<uuid-from-externalId>" to Orbit — creating a junk node instead
// of archiving the intended one, and still answering ok:true. An id that isn't
// a person UUID cannot match any node Nook ever created, so it can only ever
// do damage; reject it rather than forward it.
// Mark an array of Orbit external IDs as DONE (archived). Used to clean up
// stale nodes that were deleted from the DB before Orbit was notified.
// Body: { ids: ["uuid1", "uuid2", ...], name: "Latte" }
app.post('/api/orbit/mark-deleted', async (req, res) => {
  const { ids, name = '(deleted)' } = req.body || {};
  if (!Array.isArray(ids) || !ids.length) {
    return res.status(400).json({ error: 'ids must be a non-empty array', code: 'VALIDATION_ERROR' });
  }
  const bad = ids.filter(id => !UUID_RE.test(String(id)));
  if (bad.length) {
    return res.status(400).json({
      error: `Not a person UUID: ${bad.map(b => JSON.stringify(b)).join(', ')}. Use the uuid from the node's externalId (nook-person-<uuid>).`,
      code: 'VALIDATION_ERROR',
    });
  }
  const results = await Promise.all(ids.map(id => markPersonDeleted(id, name).catch(e => ({ ok: false, error: e.message }))));
  // ok reflects what actually happened. Reporting ok:true for a batch where
  // every push failed is how a no-op reads as a success.
  res.json({ ok: results.every(r => r.ok), results });
});

// SPA fallback — serve index.html for any unknown route
// Unknown API routes return JSON 404 instead of the SPA shell (clearer errors).
app.all('/api/*', (req, res) => {
  res.status(404).json({ error: 'Not found', code: 'NOT_FOUND' });
});

// /remember — the same app, dressed as a second home-screen app ("Remember")
// that opens straight onto the quick-memory screen. "Add to Home Screen" takes
// its name, icon and start page from whatever page you add it from, so this is
// index.html with the manifest, title and icon swapped. app.js sees the
// /remember path and routes to #remember.
let rememberHtml = null;
app.get('/remember', (req, res) => {
  if (!rememberHtml) {
    rememberHtml = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8')
      .replace('href="/manifest.json"', 'href="/manifest-remember.json"')
      .replace('<meta name="apple-mobile-web-app-title" content="Nook">', '<meta name="apple-mobile-web-app-title" content="Remember">')
      .replace('<title>Nook</title>', '<title>Remember · Nook</title>')
      .replace('<link rel="apple-touch-icon" href="/icons/icon-180.png">', '<link rel="apple-touch-icon" href="/icons/remember-180.png">');
  }
  res.type('html').send(rememberHtml);
});

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Global error handler — anything that reaches here is a "shouldn't happen"
// error worth capturing (with the route that produced it).
app.use((err, req, res, next) => {
  console.error('Unhandled error:', err);
  res.locals._reported = true; // full stack here; skip the finish-hook duplicate
  reportHandled(err, { method: req.method, path: req.originalUrl });
  res.status(500).json({ error: 'Internal server error', code: 'SERVER_ERROR' });
});

// Start server — init DB first, then re-forward any unsent reports and re-push
// any people whose Orbit node is behind their row, then listen.
// Only when run directly (`node server.js`). Tests `require('./server')` to
// get the app with all its middleware and routes, without a port or a DB init.
if (require.main === module) initDB().then(() => {
  flushUnsent().catch(() => {});
  // People sync is fire-and-forget at the point of the edit, so a push that
  // failed (Orbit down, mid-deploy, a blip) used to be lost silently and Nook
  // and Orbit would disagree forever. Retry the stale ones at boot and on an
  // interval; both no-op cheaply when nothing is stale.
  flushUnsyncedPeople().catch(() => {});
  setInterval(() => { flushUnsyncedPeople().catch(() => {}); }, 10 * 60 * 1000).unref();
  app.listen(PORT, () => {
    console.log(`🌿 Nook is running at http://localhost:${PORT}`);
  });
});

module.exports = app;

const express = require('express');
const router = express.Router();
const multer = require('multer');
const FormData = require('form-data');
const fetch = require('node-fetch');
const crypto = require('crypto');
const db = require('../db/db');
const { reportHandled } = require('../lib/reports');
const {
  PRIMARY_MODEL, FALLBACK_MODEL, FATAL_STATUSES, sleep,
  getGroqKey, hasOwnGroqKey, groqChat, groqChatRetrying, sendIfRateLimited,
} = require('../lib/groq');
const { aigwConfigured, aigwTranscribe } = require('../lib/aigwClient');
const { localAiEnabled, ollamaChat } = require('../lib/ollama');

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });

// Escape a string so it can be used safely inside a RegExp pattern
function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Fixed activity vocabulary — used both in the analyze prompt and to validate
// what comes back. Keep in sync with the client's components/activities.js.
const ACTIVITY_KEYS = ['work','gym','social','family','food','shopping','chores','travel','hobby','rest','health','study','date','outdoors'];

// Resilient analysis: try the primary model, a short backoff retry, then a
// leaner request against the fallback model. Confirmed via a real captured
// error (413 from Groq): llama-3.1-8b-instant caps at 6000 tokens/minute on
// this tier — a long voice entry plus the full enrichment context (known
// people, person memory, existing tags, recent entries) plus a 4000-token
// output reservation adds up past that easily. That's a hard per-request
// ceiling, not a transient rate limit — retrying the SAME oversized payload
// against the fallback model fails identically every time, no backoff helps.
// So fallback steps get the lean message set (messagesLean — same core
// instructions, enrichment context dropped, content capped) and a smaller
// max_tokens, trading a bit of personalization/detail for actually completing
// instead of guaranteed-failing.
async function analyzeResilient(apiKey, messagesFull, messagesLean) {
  const plan = [
    { model: PRIMARY_MODEL,  wait: 0,    messages: messagesFull, max_tokens: 4000 },
    { model: PRIMARY_MODEL,  wait: 3500, messages: messagesFull, max_tokens: 4000 },   // brief backoff for a transient/rate blip
    { model: FALLBACK_MODEL, wait: 0,    messages: messagesLean, max_tokens: 2000 },
    { model: FALLBACK_MODEL, wait: 2500, messages: messagesLean, max_tokens: 1500 },
  ];
  let lastErr;
  const failures = [];
  const deadModels = new Set();
  for (let i = 0; i < plan.length; i++) {
    const step = plan[i];
    // A model Groq has retired answers model_not_found every time, so skip its
    // remaining steps — but keep going, because the fallback is a DIFFERENT
    // model and may well be fine. (Aborting entirely would be wrong here.)
    if (deadModels.has(step.model)) continue;
    if (step.wait) await sleep(step.wait);
    try {
      return await groqChat(apiKey, step.messages, { max_tokens: step.max_tokens, model: step.model });
    } catch (err) {
      lastErr = err;
      // Budget is part of the story for a truncation, so name it.
      failures.push(`${step.model}@${step.max_tokens} → ${err.status || '?'} ${err.groqCode || err.message}`);
      console.warn(`[analyze] ${step.model} failed (${err.status || '?'}): ${err.message}`);
      if (err.groqCode === 'model_not_found' || err.status === 404) deadModels.add(step.model);
      // An answer that didn't fit will not fit in less room. The plan's budgets
      // only shrink, so continuing spent four Groq calls and six seconds of
      // backoff arriving at a guaranteed failure — measured, not assumed. Same
      // reasoning the plan already applies to an oversized payload above; the
      // check reads the remaining steps rather than assuming the shape, so it
      // stays right if the plan is ever reordered.
      if (err.truncated && !plan.slice(i + 1).some(s => s.max_tokens > step.max_tokens)) break;
      // A rejected key fails identically on every model, so working through
      // the rest of the plan just spends 6s of sleeps to arrive at the same
      // error — and delays telling the user their key is wrong. Bail out, the
      // same way groqChatRetrying does.
      if (FATAL_STATUSES.has(err.status)) break;
      // aigw unreachable and no Groq key of Nook's own (29/11/2026): every step would ask the same
      // missing gateway again, so hand over to the local AI now instead of after four tries.
      if (err.noOwnKey && !err.status) break;
    }
  }
  // Report what EVERY step did, not just the last one. Throwing only lastErr
  // is what made the model shutdown so hard to read: both models were retired,
  // but the report showed the fallback's 404 and said nothing at all about the
  // primary — which had failed first, for the same reason, invisibly.
  const agg = new Error(`analyze failed — ${[...new Set(failures)].join(' | ')}`);
  agg.status = lastErr?.status;
  agg.retryAfter = lastErr?.retryAfter;
  agg.groqCode = lastErr?.groqCode;
  throw agg;
}

// Check and tidy whatever the model returned before it reaches the client.
// Shared by the Groq path and the local-AI job, so both give the same shape.
function cleanAnalysis(analysis) {
  // Safeguard for SUB-dimensions only: Llama gravitates to 5 when uncertain, so
  // null out smells-like-default sub-dimension values and mark them uncertain.
  // "overall" is intentionally exempt — it's always a best guess the user confirms.
  // Normalize first: the fallback model (smaller, tighter token budget) can omit
  // the whole "mood" key rather than emit it with nulls. Without this, the block
  // below never runs and the "overall is never null" guarantee silently breaks.
  if (!analysis.mood || typeof analysis.mood !== 'object') analysis.mood = {};
  {
    const subKeys = ['energy','happiness','anxiety','confidence','motivation','social_battery','physical','focus'];
    const numeric = subKeys
      .map(k => ({ k, v: analysis.mood[k] }))
      .filter(x => typeof x.v === 'number');
    const fives = numeric.filter(x => x.v === 5);
    const distinct = new Set(numeric.map(x => x.v)).size;
    const uncertain = new Set((analysis.mood.uncertain_dimensions || []).filter(d => d !== 'overall'));

    // 3+ sub-dimensions returned exactly 5 (or all identical) → treat as defaulted.
    const looksDefaulted =
      (numeric.length >= 3 && fives.length >= 3) ||
      (numeric.length >= 4 && distinct === 1);
    if (looksDefaulted) {
      for (const { k, v } of numeric) {
        if (v === 5 || distinct === 1) {
          analysis.mood[k] = null;
          uncertain.add(k);
        }
      }
    }

    // overall is never null — fall back to a neutral 5 the user can adjust.
    if (typeof analysis.mood.overall !== 'number') analysis.mood.overall = 5;

    analysis.mood.uncertain_dimensions = [...uncertain];
  }

  // Keep only valid, de-duplicated activity keys (the AI is told to use this set).
  if (Array.isArray(analysis.activities)) {
    const seen = new Set();
    analysis.activities = analysis.activities
      .map(a => String(a || '').toLowerCase().trim())
      .filter(a => ACTIVITY_KEYS.includes(a) && !seen.has(a) && seen.add(a))
      .slice(0, 6);
  } else {
    analysis.activities = [];
  }

  // sleep_hours: only trust a plausible number, discard anything else the
  // model might hallucinate (a string, a huge number, negative, etc).
  const sh = analysis.sleep_hours;
  analysis.sleep_hours = (typeof sh === 'number' && isFinite(sh) && sh >= 0 && sh <= 24)
    ? Math.round(sh * 2) / 2  // nearest half-hour — matches the manual stepper
    : null;

  // Same class of guard as activities/sleep_hours above, for the remaining
  // free-text array fields: a malformed LLM response (e.g. a string instead
  // of an array) would otherwise flow straight to the client and, once
  // saved, break every jsonb_array_elements_text aggregate query for that
  // entry (routes/tags.js, routes/insights.js) — not just this request.
  analysis.key_themes = Array.isArray(analysis.key_themes) ? analysis.key_themes.filter(t => typeof t === 'string') : [];
  analysis.life_areas = Array.isArray(analysis.life_areas) ? analysis.life_areas.filter(t => typeof t === 'string') : [];
  analysis.suggested_tags = Array.isArray(analysis.suggested_tags) ? analysis.suggested_tags.filter(t => typeof t === 'string') : [];
  analysis.people_mentioned = Array.isArray(analysis.people_mentioned)
    ? analysis.people_mentioned.filter(p => p && typeof p === 'object' && typeof p.name === 'string' && p.name.trim())
    : [];

  return analysis;
}

// ── Local-AI analysis jobs ──────────────────────────────────────────────
// Kept in memory: a job only lives for the minute or two the client is
// waiting, and if the server restarts mid-job the client just sees "not
// found", and the entry stays saved for the usual self-heal to retry later.
const localJobs = new Map(); // id → { status: 'pending'|'done'|'error', result, createdAt }
const JOB_TTL_MS = 15 * 60_000;

function startLocalAnalysis(messages, groqErr, req) {
  // Forget finished jobs nobody came back for.
  for (const [id, job] of localJobs) {
    if (Date.now() - job.createdAt > JOB_TTL_MS) localJobs.delete(id);
  }
  const id = crypto.randomUUID();
  const job = { status: 'pending', result: null, createdAt: Date.now() };
  localJobs.set(id, job);
  const t0 = Date.now();
  ollamaChat(messages, { max_tokens: 4000 })
    .then(raw => {
      job.result = cleanAnalysis(raw);
      job.status = 'done';
      console.log(`[analyze] local AI finished in ${Math.round((Date.now() - t0) / 1000)}s`);
    })
    .catch(err => {
      job.status = 'error';
      console.error('[analyze] local AI failed too:', err.message);
      // Both AIs failed: that IS worth a report, with both causes in it.
      reportHandled(new Error(`analyze failed on Groq AND local AI. Groq: ${groqErr.message} | local: ${err.message}`),
        { method: req.method, path: req.originalUrl, groqStatus: groqErr.status });
    });
  return id;
}

// POST /api/ai/transcribe — audio blob → text
router.post('/transcribe', upload.single('audio'), async (req, res) => {
  try {
    const apiKey = await getGroqKey();
    if (!apiKey) {
      return res.status(400).json({
        error: 'Groq API key not configured. Add it in Settings.',
        code: 'NO_API_KEY',
      });
    }

    if (!req.file) {
      return res.status(400).json({ error: 'No audio file provided', code: 'MISSING_FILE' });
    }

    // A blob too small to hold any audio frames is a bare container header and
    // nothing else — a stray tap on the mic, or a recorder that started and
    // produced no data. The client only rejects size === 0, so these got
    // uploaded; Groq answers with a generic 400, which surfaced as a 502
    // "Transcription failed" and filed a bug report with no cause in it.
    // 1 KB is well under a second of Opus (~3 KB) but above any header alone,
    // so this can't reject real speech.
    const MIN_AUDIO_BYTES = 1024;
    if (req.file.size < MIN_AUDIO_BYTES) {
      return res.status(400).json({
        error: 'That recording was too short to transcribe — try holding the mic a moment longer.',
        code: 'AUDIO_TOO_SHORT',
      });
    }

    // Pick the right extension so Whisper knows the format
    const mime = req.file.mimetype || '';
    let fileExt = 'webm';
    if (mime.includes('mp4') || mime.includes('m4a')) fileExt = 'm4a';
    else if (mime.includes('ogg')) fileExt = 'ogg';

    // Bias Whisper toward correctly spelling the names of people the user tracks,
    // so it stops inventing phonetic spellings (e.g. "Vinnie" for a real name).
    // Whisper treats the prompt as a vocabulary/spelling hint (~224-token budget),
    // so cap the list.
    let namePrompt = '';
    try {
      const people = await db.query('SELECT name, aliases FROM people ORDER BY updated_at DESC LIMIT 60');
      const names = [];
      for (const p of people.rows) {
        if (p.name) names.push(p.name);
        if (Array.isArray(p.aliases)) names.push(...p.aliases);
      }
      const unique = [...new Set(names.filter(Boolean))].slice(0, 60);
      // Phrased like the speech itself: Whisper reads the prompt as "the text
      // that came just before", so a natural sentence steers spelling (and
      // keeps punctuation on) better than a label-style list.
      if (unique.length) namePrompt = `Today I talked about my day, including ${unique.join(', ')}.`;
    } catch { /* non-fatal — transcription still works without the hint */ }

    // Transcription language. 'auto' lets Whisper detect (better for Thai or
    // mixed speech); a specific code forces that language. Default 'en'.
    let lang = 'en';
    try {
      const row = await db.query("SELECT value FROM settings WHERE key = 'transcribe_language'");
      const v = row.rows[0]?.value;
      if (typeof v === 'string') lang = v.replace(/^"|"$/g, '') || 'en';
    } catch { /* non-fatal — default to English */ }

    // Rebuilt per attempt: a form-data stream is single-use, so a retry can't
    // reuse the one that was already consumed by the failed request.
    const buildForm = () => {
      const f = new FormData();
      f.append('file', req.file.buffer, {
        filename: `audio.${fileExt}`,
        contentType: mime || 'audio/webm',
      });
      f.append('model', 'whisper-large-v3');
      if (lang && lang !== 'auto') f.append('language', lang);
      f.append('response_format', 'json');
      // 0 = always pick the most likely words. Higher values let Whisper
      // "get creative" on unclear audio, which is where invented words come from.
      f.append('temperature', '0');
      if (namePrompt) f.append('prompt', namePrompt);
      return f;
    };

    // 1. The shared gateway aigw first (29/11/2026): it holds the Groq key, so Nook doesn't need one. Same
    //    Whisper model, language, name hint and temperature as the direct call below.
    // `failed` = { status, errorBody, retryAfter } once we know this recording can't be transcribed.
    let failed = null;
    if (aigwConfigured()) {
      const out = await aigwTranscribe({
        app: 'nook', audio: req.file.buffer, filename: `audio.${fileExt}`, contentType: mime || 'audio/webm',
        language: lang, prompt: namePrompt || undefined, temperature: 0,
      });
      if (out.ok) return res.json({ transcript: out.data.text || '' });
      const direct = hasOwnGroqKey(apiKey);
      console.warn(`[transcribe] ${out.reason}${direct ? ', trying Groq directly' : ''}`);
      // Busy, too long or rejected audio would fail the same way at Groq directly, so explain it now. With no
      // key of Nook's own there is nothing else to try either.
      if (!direct || [400, 413, 429].includes(out.status)) {
        const ra = Number(out.detail?.retry_after);
        failed = { status: out.status || 502, errorBody: `aigw: ${JSON.stringify(out.detail ?? out.reason)}`,
                   retryAfter: Number.isFinite(ra) ? ra : NaN, fromAigw: true };
      }
    }

    // 2. Groq directly with Nook's own key (the original path; only when aigw is off or couldn't be reached).
    if (!failed) {
      let groqRes;
      let errorBody = '';
      for (let attempt = 0; attempt < 2; attempt++) {
        if (attempt) await sleep(1500);
        const form = buildForm();
        groqRes = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${apiKey}`,
            ...form.getHeaders(),
          },
          body: form,
        });
        if (groqRes.ok) break;
        errorBody = await groqRes.text();
        // Only a 5xx is worth re-uploading the audio for. A rejected key, an
        // oversized file or a rate limit fail identically on a second attempt.
        if (groqRes.status < 500) break;
        if (attempt === 0) console.warn(`[transcribe] Groq ${groqRes.status} — retrying once`);
      }
      if (groqRes.ok) {
        const data = await groqRes.json();
        return res.json({ transcript: data.text || '' });
      }
      failed = { status: groqRes.status, errorBody, retryAfter: parseFloat(groqRes.headers.get('retry-after')) };
    }

    // 3. Explain the failure (same answers as before aigw existed).
    {
      const { status, errorBody } = failed;
      console.error(`Groq transcription error ${status}:`, errorBody);

      // A rate limit here is load, not a fault. 502 would be funnelled into
      // the bug inbox as a crash (the reporter files anything >= 500); the
      // recording is kept locally either way, so retrying actually works.
      if (status === 429) {
        const ra = failed.retryAfter;
        return res.status(429).json({
          error: "Nook's AI is busy right now — your recording is saved, try again in a moment.",
          code: 'AI_RATE_LIMIT',
          retry_after: Math.ceil(Number.isFinite(ra) ? ra : 30),
        });
      }
      // A rejected key and an oversized recording are both things only the
      // user can fix, and neither is a crash. Answer 4xx so they stay out of
      // the >= 500 report funnel, and say what to actually do about it
      // instead of the catch-all "Transcription failed".
      // (Only for Nook's OWN key: aigw refusing Nook's AIGW_KEY is a server fault, reported below.)
      if ((status === 401 || status === 403) && !failed.fromAigw) {
        return res.status(400).json({
          error: 'Groq rejected the API key. Check it in Settings.',
          code: 'AI_KEY_REJECTED',
        });
      }
      if (status === 413) {
        return res.status(413).json({
          error: 'That recording is too long to transcribe. Try splitting it into shorter entries.',
          code: 'AUDIO_TOO_LARGE',
        });
      }

      // Anything else is a genuine upstream failure worth knowing about — so
      // report the ACTUAL status and Groq's own message, not the generic line
      // the user sees. Without this the finish-hook in server.js files
      // "Transcription failed. Your entry is saved without AI analysis." as
      // the entire report, which is exactly why the last one of these could
      // not be diagnosed: the cause was read into a local, logged, and
      // dropped. Same treatment the catch block below already applies.
      res.locals._reported = true;
      reportHandled(
        new Error(`Groq transcription ${status}: ${String(errorBody).slice(0, 300)}`),
        { method: req.method, path: req.originalUrl, groqStatus: status }
      );
      return res.status(502).json({
        error: 'Transcription failed. Your entry is saved without AI analysis.',
        code: 'TRANSCRIPTION_FAILED',
      });
    }
  } catch (err) {
    console.error('POST /api/ai/transcribe error:', err);
    // Capture the REAL error (Groq status/message) here — the generic
    // response body below is what the finish-hook middleware in server.js
    // would otherwise save as the report's message, which told us nothing
    // useful across dozens of recurring "AI analysis unavailable" reports.
    res.locals._reported = true;
    reportHandled(err, { method: req.method, path: req.originalUrl, groqStatus: err.status });
    res.status(500).json({
      error: 'Transcription service unavailable. Your entry is saved.',
      code: 'SERVER_ERROR',
    });
  }
});

// POST /api/ai/analyze — full entry analysis
router.post('/analyze', async (req, res) => {
  try {
    const apiKey = await getGroqKey();
    // No Groq key is only a dead end when there's no local AI to use instead.
    if (!apiKey && !localAiEnabled()) {
      return res.status(400).json({
        error: 'Groq API key not configured. Add it in Settings.',
        code: 'NO_API_KEY',
      });
    }

    const { content, context, conversation_history = [] } = req.body;
    if (!content && !context) {
      return res.status(400).json({ error: 'content is required', code: 'VALIDATION_ERROR' });
    }

    // Fetch known people so AI can recognise aliases and resolve ambiguous names
    let knownPeopleContext = '';
    let allPeople = [];
    try {
      const peopleResult = await db.query('SELECT id, name, relationship_type, aliases FROM people ORDER BY name');
      allPeople = peopleResult.rows;
      if (allPeople.length) {
        const list = allPeople.map(p => {
          const aliases = Array.isArray(p.aliases) && p.aliases.length ? p.aliases : [];
          const akaStr  = aliases.length ? ` (also known as: ${aliases.join(', ')})` : '';
          const relStr  = p.relationship_type ? ` [${p.relationship_type}]` : '';
          return `• ${p.name}${akaStr}${relStr}`;
        }).join('\n');
        knownPeopleContext = `\n\nPeople already tracked in this journal:\n${list}\nIMPORTANT: If the entry mentions any of these people by any name or alias, always use their PRIMARY name (the bullet-point name) in people_mentioned[].name.`;
      }
    } catch { /* non-fatal — analysis still works */ }

    // Person-specific memory: pre-scan the entry text for known people, then
    // pull recent mentions of each so the AI knows context like "Sarah seemed
    // distant last week" and can connect it to today's entry.
    let personMemoryContext = '';
    try {
      const entryText = (content || context || '').toLowerCase();
      // \b only recognises ASCII word chars, so it never anchors around Thai or
      // other non-Latin names — fall back to a plain substring check for those.
      const matchesName = (name) => {
        const n = (name || '').toLowerCase();
        if (!n) return false;
        return /^[\x00-\x7f]*$/.test(n)
          ? new RegExp(`\\b${escapeRegex(n)}\\b`).test(entryText)
          : entryText.includes(n);
      };
      const hits = new Set();
      for (const p of allPeople) {
        const names = [p.name, ...(Array.isArray(p.aliases) ? p.aliases : [])];
        if (names.some(matchesName)) hits.add(p.id);
      }
      if (hits.size > 0 && hits.size <= 5) {
        const memorySections = [];
        for (const pid of hits) {
          const person = allPeople.find(p => p.id === pid);
          const memories = await db.query(`
            SELECT pm.context, pm.emotion_toward, pm.sentiment_score, e.date, e.ai_summary
            FROM person_mentions pm
            JOIN entries e ON e.id = pm.entry_id
            WHERE pm.person_id = $1
            ORDER BY e.date DESC, pm.mentioned_at DESC
            LIMIT 4
          `, [pid]);
          if (memories.rows.length) {
            const lines = memories.rows.map(m => {
              const d = String(m.date).split('T')[0];
              const emo = m.emotion_toward ? ` [${m.emotion_toward}]` : '';
              return `  - ${d}${emo}: ${m.context || m.ai_summary || ''}`;
            }).join('\n');
            memorySections.push(`${person.name}:\n${lines}`);
          }
        }
        if (memorySections.length) {
          personMemoryContext = `\n\nRecent context about people you mentioned today (use this to make connections, e.g. "you said Sarah was distant last week — did that come up today?"):\n${memorySections.join('\n\n')}`;
        }
      }
    } catch { /* non-fatal */ }

    // Fetch existing themes and tags so AI reuses them instead of creating duplicates.
    // Without this, "work stress" and "stress at work" become separate tags forever.
    let existingTagsContext = '';
    try {
      const tagsResult = await db.query(`
        SELECT 'theme' as kind, t.value, COUNT(*)::int as cnt
        FROM entries e, jsonb_array_elements_text(e.key_themes) t(value)
        WHERE e.date >= CURRENT_DATE - INTERVAL '90 days'
        GROUP BY t.value
        UNION ALL
        SELECT 'tag' as kind, t.value, COUNT(*)::int as cnt
        FROM entries e, jsonb_array_elements_text(e.tags) t(value)
        WHERE e.date >= CURRENT_DATE - INTERVAL '90 days'
        GROUP BY t.value
        ORDER BY cnt DESC LIMIT 40
      `);
      if (tagsResult.rows.length) {
        const themes = tagsResult.rows.filter(r => r.kind === 'theme').map(r => r.value);
        const tags   = tagsResult.rows.filter(r => r.kind === 'tag').map(r => r.value);
        const blocks = [];
        if (themes.length) blocks.push(`Existing themes: ${themes.join(', ')}`);
        if (tags.length)   blocks.push(`Existing tags: ${tags.join(', ')}`);
        existingTagsContext = `\n\n${blocks.join('\n')}\nIMPORTANT: If a theme or tag in the entry matches or is similar to one above (e.g. "work-stress" vs "work stress" vs "stress at work"), REUSE the exact existing wording. Only invent new themes/tags for genuinely new topics.`;
      }
    } catch { /* non-fatal */ }

    // Fetch last 7 days of entries for pattern detection
    let recentContext = '';
    try {
      const recentResult = await db.query(`
        SELECT date, ai_summary, key_themes, mood_overall
        FROM entries
        WHERE date >= CURRENT_DATE - INTERVAL '7 days'
        ORDER BY date DESC, created_at DESC
        LIMIT 10
      `);
      if (recentResult.rows.length) {
        const lines = recentResult.rows.map(e => {
          const d = String(e.date).split('T')[0];
          const themes = Array.isArray(e.key_themes) && e.key_themes.length ? ` [${e.key_themes.join(', ')}]` : '';
          const mood = e.mood_overall != null ? ` (mood ${e.mood_overall}/10)` : '';
          return `${d}: ${e.ai_summary || '(no summary)'}${themes}${mood}`;
        }).join('\n');
        recentContext = `\n\nRecent entries (last 7 days, for spotting patterns):\n${lines}\nIf this new entry continues a pattern from above (recurring theme, same mood dip, same person/situation coming up again), set followup_question to gently name the pattern — like a friend who noticed.`;
      }
    } catch { /* non-fatal */ }

    const systemPrompt = `You are Nook, a warm and insightful personal journal assistant.
Analyze the user's journal entry and return a JSON object with EXACTLY this structure.
The entry is often a voice transcript, so it can contain speech-recognition slips: a misheard word that doesn't fit the sentence, a name spelled phonetically, or a sentence cut off mid-way. In everything you write, use the word the user clearly meant (and the known spelling of any person's name) rather than repeating the slip — but never invent content that isn't there.

{
  "first_person_summary": "A diary-style narrative of the day in FIRST PERSON ('Today I...', 'I felt...', 'I'm thinking about...'). Cover EVERYTHING meaningful the user said — every person, event, plan, worry, and unresolved thread (e.g. 'the thing with Luke'). Do NOT compress the day into a few lines or drop details to be brief: let the length match how much they shared, so a long entry gets a long summary. Fix grammar and remove filler, but keep all the substance. It should read like the user's own complete diary entry in their voice, not a short report or highlight reel. Light markdown for structure, used sparingly: if the entry covers several distinct events or topics (e.g. work, then gym, then a call with a friend), separate them into short paragraphs (blank line between) or a '- ' bullet per event so it's scannable at a glance — don't force structure on a single continuous thought. **Bold** only a genuinely standout fact or number (a time, a duration, an amount) here and there, not every sentence.",
  "ai_summary": "2-3 sentence outside-view summary (third-person OK here — this is the brief overview shown in lists).",
  "key_themes": ["theme1", "theme2"],
  "action_items": ["thing to do 1"],
  "important_today": "The single most important thing from this entry",
  "mood": {
    "energy": null,
    "happiness": null,
    "anxiety": null,
    "confidence": null,
    "motivation": null,
    "social_battery": null,
    "physical": null,
    "focus": null,
    "overall": null,
    "uncertain_dimensions": []
  },
  "life_areas": [],
  "suggested_tags": [],
  "activities": [],
  "sleep_hours": null,
  "has_love_life_content": false,
  "love_life_content": null,
  "love_life_emotion_intensity": null,
  "people_mentioned": [],
  "missing_fields": [],
  "followup_question": null
}

CRITICAL VOICE RULES:
- first_person_summary must be in the user's voice ("I"), as if they wrote it themselves.
- NEVER write "The user is feeling..." or "The user mentions..." there. Only ai_summary can be third-person.

MOOD RULES (read carefully — this matters):
- "overall" must ALWAYS be your best-guess 0-10 read of how the day felt. It is shown to
  the user as a one-tap suggestion they confirm or adjust, so a sensible guess beats null.
  Use the full range and lean with the evidence; use 5 only for a genuinely flat day.
  NEVER set overall to null and NEVER put "overall" in uncertain_dimensions.
- The SUB-dimensions (energy, happiness, anxiety, confidence, motivation, social_battery,
  physical, focus) are optional detail. Only give one a 0-10 score when the entry has
  DIRECT evidence for it. If you'd be guessing, set that sub-dimension to null AND add its
  name to uncertain_dimensions[]. It's fine for all sub-dimensions to be null.
- Avoid 5 as a lazy default for sub-dimensions — use it only if the user explicitly
  described that dimension as neutral.
- "overall" is a holistic read — do NOT just average the sub-dimensions.

Life areas should be from: Health & Fitness, Work & Career, Relationships & Social, Personal Growth, Creativity, Finance, Travel & Adventure, Mental Health, Family, Love Life, Hobbies, Home & Lifestyle.
"activities" is a glanceable list of WHAT THE USER ACTUALLY DID that day, chosen ONLY from this exact set (use the lowercase keys): ${ACTIVITY_KEYS.join(', ')}. Include only the ones clearly present in the entry (0-6), most prominent first. Guidance: gym = any exercise/workout/sport; social = hanging out with friends/people; food = cooking, eating out, a notable meal; chores = cleaning, errands, laundry, home tasks; hobby = games, reading, music, making things; rest = relaxing, napping, doing nothing; health = appointments, self-care, being unwell; study = learning/studying; date = romantic/love-life time; outdoors = nature, walks, being outside. Do NOT invent keys outside this set.
"sleep_hours" — ONLY set this when the entry directly states or clearly implies how long they slept (e.g. "only got 5 hours of sleep", "slept great, a full 8 hours", "went to bed at 2am and up at 7" -> 5). A number, decimals allowed (e.g. 6.5). Leave null if sleep isn't mentioned — do NOT guess or infer from mood/tiredness alone.
For people_mentioned, each item: { "name": string, "context": string, "facts_extracted": [], "sentiment": -5 to 5, "emotion_toward": string, "inferred_relationship": one of: "friend" | "family" | "crush" | "partner" | "colleague" | "pet" | "group" | "acquaintance" | "unknown", "uncertain": boolean }
  - inferred_relationship: best guess based on how the user talks about them. "my friend", "mum", "boss", "colleague" are strong signals. Use "pet" for animals the user names (dogs, cats, etc.) and "group" for collective entities ("the team", "the friend group"). Use "unknown" only when there's no clue.
  - BE THOROUGH: include EVERYONE the user refers to, even briefly or only by role ("my boss", "a girl at the gym", "my landlord") — give them the best name/label you can. It's better to surface a person and let the user confirm than to silently miss them.
  - uncertain: set to true ONLY when you genuinely cannot tell whether a name refers to a PERSON or to something else (a place, brand, app, object, or a possibly mis-transcribed word that might be a name). Still include the item, set inferred_relationship to "unknown", and the app will ask the user "Is this a person?". For clear people/pets, set uncertain to false.
  - CRITICAL: If the user explicitly names their pets (e.g. "my cats Yuzu, Shogun, Mocha and Latte"), include EACH named pet as a separate entry in people_mentioned with inferred_relationship="pet". Never skip named pets — they matter just as much as named people.
missing_fields should list important fields that couldn't be determined.
followup_question should be ONE warm, natural follow-up question. Ask one whenever the entry leaves something unfinished, vague, or emotionally open — a person or event named without detail ("the thing with Luke"), a feeling mentioned but not explained, or a situation left hanging. Phrase it like a friend gently checking in. Only use null when the entry is genuinely complete and self-contained with nothing worth following up on.
TENSE MATTERS: if the open thread is something PLANNED FOR THE FUTURE relative to today (a next session, an upcoming call, "I'll deal with it tomorrow", "meeting them on Monday"), the question must stay forward-looking — how they're feeling about it, what they're expecting, anything on their mind about it. NEVER phrase it as if the event already happened ("How did it go?", "How was it?") when the entry itself describes it as still ahead — that reads as asking the user to predict the future.`;

    const enrichment = `${knownPeopleContext}${personMemoryContext}${existingTagsContext}${recentContext}`;
    const systemPromptFull = systemPrompt + enrichment;

    // Lean path for the fallback model — see analyzeResilient's comment.
    // Enrichment (known people, memory, tags, recent entries) is dropped
    // entirely rather than trimmed, since keeping it partial risks the AI
    // treating it as complete (e.g. missing someone from a truncated known-
    // people list). Content is hard-capped as a last resort for the rare
    // very-long entry; ~4 chars/token is a safe-enough estimate here since
    // going over costs a guaranteed 413, going under just costs a bit of
    // unused budget.
    const rawContent = content || context;
    const FALLBACK_CONTENT_CHAR_CAP = 6000;
    const leanContent = rawContent.length > FALLBACK_CONTENT_CHAR_CAP
      ? rawContent.slice(0, FALLBACK_CONTENT_CHAR_CAP) + '\n\n[entry truncated for length in this fallback pass]'
      : rawContent;

    const messagesFull = [
      { role: 'system', content: systemPromptFull },
      ...conversation_history,
      { role: 'user', content: rawContent },
    ];
    const messagesLean = [
      { role: 'system', content: systemPrompt },
      ...conversation_history,
      { role: 'user', content: leanContent },
    ];

    // Groq first (fast). If every Groq attempt fails and the local AI is on,
    // hand the entry to it as a background job: it takes ~1-2 minutes, which
    // is longer than the app's 60s wait and Cloudflare's 100s limit, so the
    // client gets a job id now and checks back (GET /analyze/jobs/:id).
    let analysis;
    try {
      if (!apiKey) throw Object.assign(new Error('No Groq key configured'), { code: 'NO_API_KEY' });
      analysis = await analyzeResilient(apiKey, messagesFull, messagesLean);
    } catch (groqErr) {
      if (!localAiEnabled()) throw groqErr;
      console.warn(`[analyze] Groq unavailable, handing over to local AI: ${groqErr.message}`);
      const jobId = startLocalAnalysis(messagesFull, groqErr, req);
      return res.status(202).json({ job_id: jobId, status: 'pending', provider: 'local' });
    }

    res.json(cleanAnalysis(analysis));
  } catch (err) {
    console.error('POST /api/ai/analyze error:', err);
    // Same reasoning as /transcribe above — capture the real Groq
    // status/message (rate limit, invalid key, malformed JSON, etc.) instead
    // of letting the generic client-facing message become the report body.
    res.locals._reported = true;
    // Same as /reflect: a 429 that outlived analyzeResilient's whole retry
    // plan is load, not a defect. 429 (not 500) keeps it out of the crash
    // funnel, and the entry itself is already saved either way.
    if (sendIfRateLimited(res, err, "Nook's AI is busy right now — your entry is saved, analysis will retry later.")) return;
    reportHandled(err, { method: req.method, path: req.originalUrl, groqStatus: err.status });
    res.status(500).json({
      error: 'AI analysis unavailable — your entry is saved. We\'ll try again later.',
      code: 'AI_ERROR',
    });
  }
});

// GET /api/ai/analyze/jobs/:id: check on a local-AI analysis handed off by
// POST /analyze (202). 'pending' → ask again in a few seconds.
router.get('/analyze/jobs/:id', (req, res) => {
  const job = localJobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Analysis job not found (it may have expired)', code: 'JOB_NOT_FOUND' });
  if (job.status === 'done') {
    localJobs.delete(req.params.id); // handed over, no need to keep it
    return res.json({ status: 'done', result: job.result });
  }
  res.json({ status: job.status });
});

// POST /api/ai/followup — generate next follow-up question
router.post('/followup', async (req, res) => {
  try {
    const apiKey = await getGroqKey();
    if (!apiKey) {
      return res.status(400).json({ error: 'Groq API key not configured', code: 'NO_API_KEY' });
    }

    const { entry_so_far, conversation_history = [], round = 1 } = req.body;

    if (round > 3) {
      return res.json({ question: null, done: true });
    }

    const systemPrompt = `You are Nook, a warm journal companion. Based on what the user has shared so far and any missing information, generate ONE warm, natural follow-up question to help fill in gaps or deepen understanding. Keep it conversational, not clinical. Return JSON: { "question": "...", "done": false } or { "question": null, "done": true } if nothing important is missing.`;

    const messages = [
      { role: 'system', content: systemPrompt },
      ...conversation_history,
      { role: 'user', content: `Entry so far: ${JSON.stringify(entry_so_far)}\nRound: ${round}` },
    ];

    // Sized for the answer alone. Room for the model's hidden reasoning is
    // added by lib/groq.js (REASONING_HEADROOM), so this stays a statement
    // about how long a reply we want rather than a number to re-tune every
    // time the model changes.
    const result = await groqChat(apiKey, messages, { max_tokens: 256 });
    res.json(result);
  } catch (err) {
    console.error('POST /api/ai/followup error:', err);
    res.json({ question: null, done: true });
  }
});

// POST /api/ai/reflect — generate warm reflection questions for a past entry
router.post('/reflect', async (req, res) => {
  try {
    const { entry_id } = req.body;
    if (!entry_id) return res.status(400).json({ error: 'entry_id required' });

    const apiKey = await getGroqKey();
    if (!apiKey) return res.status(400).json({ error: 'No AI key configured', code: 'NO_KEY' });

    const entryResult = await db.query('SELECT * FROM entries WHERE id = $1', [entry_id]);
    if (!entryResult.rows.length) return res.status(404).json({ error: 'Entry not found' });
    const entry = entryResult.rows[0];

    // Recent entries for pattern context. Deliberately small: this asks for
    // two questions, and the key's token-per-minute budget is shared with
    // /analyze — 15 full summaries plus a long entry was enough to 429 on its
    // own. Six trimmed summaries still surface a recurring theme.
    const recentResult = await db.query(`
      SELECT date, ai_summary, key_themes, mood_overall
      FROM entries WHERE id != $1
      ORDER BY date DESC LIMIT 6
    `, [entry_id]);

    const recentContext = recentResult.rows.length
      ? recentResult.rows.map(e =>
          `${String(e.date).split('T')[0]}: ${(e.ai_summary || '(no summary)').slice(0, 200)} [themes: ${(e.key_themes || []).slice(0, 4).join(', ')}]`
        ).join('\n')
      : 'No other entries yet.';

    const entryDate = String(entry.date).split('T')[0];
    // Cap the entry itself too — a long voice entry is the other half of the
    // token bill, and the tail rarely changes which questions are worth asking.
    const content = (entry.cleaned_content || entry.raw_transcript || '').slice(0, 4000);

    const result = await groqChatRetrying(apiKey, [
      {
        role: 'system',
        content: `You are a warm, caring close friend who has been reading this person's journal for a while. You ask follow-up questions that feel natural and genuine — like a friend who actually listened and remembered.

Pick 2 questions from these angles (choose the ones that fit the entry best):
1. The "why" — dig into what's underneath something they mentioned but didn't explain ("you said it was fine, but...")
2. What happens next — follow up on open threads, unresolved decisions, or people they're unsure about
3. The unsaid — gently notice what they seem to be avoiding or not saying about how THEY feel (not just what happened)
4. Small wins / gratitude — name a good moment they mentioned and ask them to sit with it
5. Pattern check — if the same theme (work stress, someone, a feeling) keeps appearing in recent entries, name it directly but kindly. This is the one place you can be a little more direct if it's clearly a recurring thing.

Tone: warm and casual, mostly soft. But if you spot a clear pattern across multiple entries, you can be gently direct — like a good friend who finally says "okay but you've mentioned this every week, what's really going on?"

Return JSON: { "questions": ["q1", "q2"] } — 2 questions max, 1-2 sentences each.`,
      },
      {
        role: 'user',
        content: `Entry from ${entryDate}${entry.time_of_day ? ' (' + entry.time_of_day + ')' : ''}:\n\n${content}\n\n---\nRecent context (for spotting patterns):\n${recentContext}`,
      },
    ], { temperature: 0.8, max_tokens: 300 });

    res.json({ questions: Array.isArray(result.questions) ? result.questions : [] });
  } catch (err) {
    console.error('POST /api/ai/reflect error:', err);
    res.locals._reported = true;
    // A rate limit that survived the retries isn't a bug — it's load, and it
    // clears on its own. Returning 500 made the frontend's auto-reporter
    // (which funnels status >= 500) file it as a crash, so the bug inbox
    // filled with identical "Groq 429" reports. Answer 429 and say when to
    // come back instead; don't report it.
    if (sendIfRateLimited(res, err, "Nook's AI is busy right now — try again in a moment.")) return;
    reportHandled(err, { method: req.method, path: req.originalUrl, groqStatus: err.status });
    res.status(500).json({ error: 'Could not generate questions', code: 'AI_ERROR' });
  }
});

module.exports = router;

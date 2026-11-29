// One place for talking to Groq.
//
// This started as a private helper inside routes/ai.js, and routes/insights.js
// grew its own hand-rolled copy of the same fetch. The copy drifted: it never
// read `retry-after`, never retried, and turned every rate limit into a 500 —
// which the frontend reporter funnels as a crash. So the exact "Groq 429 filed
// as a bug report" problem that was fixed in /reflect was still live on
// /insights/weekly-summary, because the fix only ever touched one of the two
// implementations. Both now go through here.

const fetch = require('node-fetch');
const { aigwConfigured, aigwComplete } = require('./aigwClient');
const db = require('../db/db');

// Primary model is higher quality; fallback is far cheaper with much higher
// rate limits, so analysis still completes when the primary is throttled.
//
// Groq retires models on a published schedule, and both previous choices
// (llama-3.3-70b-versatile and llama-3.1-8b-instant) were shut down on
// 2026-08-16 — which silently took every AI feature in Nook with them, since
// each one calls a model by id. Overridable by env so the next deprecation is
// a Railway variable away rather than a redeploy.
const PRIMARY_MODEL = process.env.GROQ_MODEL || 'openai/gpt-oss-120b';
const FALLBACK_MODEL = process.env.GROQ_FALLBACK_MODEL || 'openai/gpt-oss-20b';

const sleep = ms => new Promise(r => setTimeout(r, ms));

// Groq's token-per-minute budget is shared across every endpoint on the key,
// so a burst — analysing an entry and then asking for reflection questions
// moments later — can 429 with nothing actually wrong. Those are transient by
// definition. Anything that isn't (bad key, malformed request) must fail
// immediately rather than burn retries on a request that can never succeed.
const TRANSIENT_STATUSES = new Set([429, 500, 502, 503, 504]);

// Reasoning models generate hidden reasoning tokens out of the SAME max_tokens
// budget as the answer, so every budget in this app silently became a smaller
// *answer* budget the day we moved to gpt-oss. That is not a soft failure:
// groqChat treats an overflow as a hard error, so a ceiling that used to yield
// a shorter answer now yields a 500 and a bug report.
//
// Two call sites were raised by hand for this and a third (insights.js
// weekly-summary, the one asking for the LONGEST output) was missed — the same
// partial-fix drift that has bitten the Groq client, escHtml and the streak.
// So it is handled here instead: callers size max_tokens for the ANSWER they
// want and this is added on top, which makes the next call site correct without
// anyone remembering. max_tokens is a ceiling rather than an allocation and
// unused tokens are not billed, so the headroom is close to free.
const REASONING_HEADROOM = 700;

// The opposite end: statuses where no retry, no backoff and no smaller
// payload against a different model can ever help, because the request was
// rejected before the model was even reached. Worth naming separately from
// "not transient" — a 413 is also not transient, but switching to the lean
// fallback payload genuinely does fix it.
const FATAL_STATUSES = new Set([401, 403]);

// Stand-in "key" (29/11/2026) for when Nook has NO Groq key of its own but the shared gateway aigw is on:
// aigw holds the Groq key now. Every "is the AI set up?" check (`if (!apiKey)`) still passes, and
// groqChat / the transcribe route know to skip the direct-Groq step instead of sending this as a key.
const AIGW_ONLY = 'aigw-only';

// Resolve the API key: env var (Railway secret) first, then the DB setting, then "aigw only".
async function getGroqKey() {
  if (process.env.GROQ_API_KEY && process.env.GROQ_API_KEY !== 'your_groq_api_key_here') {
    return process.env.GROQ_API_KEY;
  }
  const row = await db.query("SELECT value FROM settings WHERE key = 'groq_api_key'");
  const val = row.rows[0]?.value;
  if (val && val !== 'null' && val !== '"null"') {
    const own = String(val).replace(/^"|"$/g, '');
    if (own) return own;
  }
  return aigwConfigured() ? AIGW_ONLY : null;
}

// True when `apiKey` is a real Groq key Nook can call Groq with directly (not the aigw stand-in).
function hasOwnGroqKey(apiKey) {
  return Boolean(apiKey) && apiKey !== AIGW_ONLY;
}

// Free backups for when Groq can't answer (07/11/2026: Groq's free plan also
// caps every model at 200,000 tokens a DAY, which a busy day can use up).
// Same OpenAI-style API, so the same request goes to them. Env only; a
// missing key skips that provider. (Cerebras was first here until 29/11/2026:
// paid and unused, Pat dropped it.)
const BACKUPS = [
  // gemini-2.5-flash is closed to new accounts; the newest Flash models gave
  // "high demand" 503s when tested (07/11/2026). 3.5 Flash worked; Flash-Lite
  // is its own free allowance.
  { name: 'Gemini', url: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
    keyEnv: 'GEMINI_API_KEY', model: process.env.GEMINI_MODEL || 'gemini-3.5-flash' },
  { name: 'Gemini lite', url: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
    keyEnv: 'GEMINI_API_KEY', model: process.env.GEMINI_LITE_MODEL || 'gemini-flash-lite-latest' },
];
// Groq failures a backup can genuinely fix: out of tokens (429, 413 "request
// too large" for the per-minute budget) or Groq itself down (5xx). A bad key
// or a malformed request would fail the same way everywhere, so those don't.
const BACKUP_ON = new Set([413, 429, 500, 502, 503, 504]);

// The shared AI gateway on the Mac (aigw, 28/11/2026). When AIGW_URL is set,
// every chat goes there FIRST; if aigw is off, down, slow or every AI behind
// it fails, the original Groq -> backups code below runs exactly as before, so
// callers' error handling (429s, truncation, model fallbacks) is unchanged.
//
// Flags: private = never the paid tier (journal entries are personal, Pat:
// keep Nook free); no_local = skip the Mac's model inside aigw, because Nook
// already has its own local fallback (lib/ollama.js) and a person may be
// waiting on this answer.
// The request goes through the ONE shared aigw client (lib/aigwClient.js, generated from
// mac-server/clients/aigwClient.ts, 29/11/2026): same key, time limit and "never throws" rule as the
// other apps. It reads AIGW_URL / AIGW_KEY from the environment on every call.
// aigw tries Groq then Gemini (up to ~60s each); past this, give up on it
// and let Nook's own chain answer.
const AIGW_TIMEOUT_MS = 90_000;

// Returns the parsed JSON answer, or undefined to mean "aigw couldn't help,
// use the normal path". Never throws.
// `why` (optional): filled with the shared client's failure ({ reason, status, allFailed }) when it returns undefined.
async function aigwChat(messages, opts = {}, why = {}) {
  if (!aigwConfigured()) return undefined;
  // aigw takes one system text + one user prompt. Every Nook call is shaped
  // like that; anything else (a multi-turn chat) just uses the normal path.
  const system = messages.filter(m => m.role === 'system').map(m => m.content);
  const users = messages.filter(m => m.role === 'user');
  if (users.length !== 1 || system.length + users.length !== messages.length
      || typeof users[0].content !== 'string' || system.some(c => typeof c !== 'string')) {
    return undefined;
  }
  // Same answer budget as the direct call: the caller's size plus the
  // reasoning headroom (gpt-oss thinks out of the same budget). aigw caps 8000.
  const maxTokens = Math.min((opts.max_tokens ?? 2048) + REASONING_HEADROOM, 8000);
  const out = await aigwComplete({
    app: 'nook',
    system: system.length ? system.join('\n\n') : undefined,
    prompt: users[0].content,
    json: true,
    private: true,      // never the paid tier
    no_local: true,     // Nook has its own local fallback
    temperature: opts.temperature ?? 0.3,
    max_tokens: maxTokens,
  }, { timeoutMs: AIGW_TIMEOUT_MS });
  if (!out.ok) {
    Object.assign(why, { reason: out.reason, status: out.status, allFailed: out.allFailed });
    console.warn(`[ai] ${out.reason}, using Nook's own AI chain`);
    return undefined;
  }
  const result = out.data.result;
  if (!result || typeof result !== 'object') return undefined;
  return result;
}

// One chat completion: aigw first (when set up), then Groq, then the backups.
// Throws Groq's own error (with `.status` and `.retryAfter`) when nothing
// could answer, so callers' existing rate-limit handling keeps working unchanged.
async function groqChat(apiKey, messages, opts = {}) {
  const why = {};
  const viaGateway = await aigwChat(messages, opts, why);
  if (viaGateway !== undefined) return viaGateway;
  if (!hasOwnGroqKey(apiKey)) {
    // No Groq key of Nook's own (aigw holds it): nothing to try directly. Callers' local-AI fallbacks
    // still run. "Every AI behind aigw failed" is almost always rate limits, so it looks like a Groq 429
    // (callers already turn that into "Nook's AI is busy, try again"); aigw unreachable has no status.
    const err = new Error(`aigw couldn't answer (${why.reason || 'not set up'}) and Nook has no Groq key of its own`);
    if (why.allFailed) { err.status = 429; err.retryAfter = 30; }
    err.noOwnKey = true;          // lets a multi-step caller stop early when aigw is simply unreachable
    throw err;
  }
  try {
    return await chatOnce('Groq', 'https://api.groq.com/openai/v1/chat/completions', apiKey, messages,
      { ...opts, groqOnly: true });
  } catch (groqErr) {
    if (!BACKUP_ON.has(groqErr.status)) throw groqErr;
    for (const b of BACKUPS) {
      const key = process.env[b.keyEnv];
      if (!key) continue;
      try {
        const out = await chatOnce(b.name, b.url, key, messages, { ...opts, model: b.model });
        console.warn(`[ai] Groq ${groqErr.status}, answered by ${b.name}`);
        return out;
      } catch (err) {
        console.warn(`[ai] ${b.name} backup failed: ${err.status || ''} ${err.message.slice(0, 120)}`);
      }
    }
    throw groqErr;
  }
}

async function chatOnce(label, url, apiKey, messages,
                        { temperature = 0.3, max_tokens = 2048, model = PRIMARY_MODEL, groqOnly = false } = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model,
      messages,
      temperature,
      max_tokens: max_tokens + REASONING_HEADROOM,
      response_format: { type: 'json_object' },
      // The gpt-oss models are reasoning models. Groq requires reasoning_format
      // to be 'parsed' or 'hidden' whenever JSON mode is on — 'raw' is
      // incompatible and would fail every call here, since every call sets
      // response_format. 'low' effort because these are summarise/extract
      // tasks rather than hard reasoning, and reasoning tokens are generated
      // out of the same max_tokens budget as the answer.
      // (If GROQ_MODEL is overridden to a non-reasoning model that rejects
      // these, they're the two fields to drop.)
      // Groq-only fields: other providers reject or ignore them.
      ...(groqOnly ? { reasoning_format: 'hidden', reasoning_effort: 'low' } : {}),
    }),
  });
  if (!res.ok) {
    const body = await res.text();
    const err = new Error(`${label} API error ${res.status}: ${body.slice(0, 200)}`);
    err.status = res.status;
    // Groq's own error code, e.g. 'model_not_found' — the difference between
    // "retry might help" and "this model is gone, stop asking for it".
    try { err.groqCode = JSON.parse(body)?.error?.code || null; } catch { err.groqCode = null; }
    // Groq sends retry-after on a 429; it knows when the token bucket refills
    // better than any backoff we'd guess at.
    const ra = parseFloat(res.headers.get('retry-after'));
    err.retryAfter = Number.isFinite(ra) ? ra : null;
    throw err;
  }
  const data = await res.json();
  const choice = data.choices?.[0];
  if (!choice) throw new Error(`${label} returned no choices`);
  // finish_reason 'length' means the JSON was cut off mid-stream — parsing it
  // would throw anyway, but flag it explicitly so the caller/logs are clear.
  if (choice.finish_reason === 'length') {
    // Its own failure class. It carries no HTTP status, so without this flag
    // every caller sees an untyped error and cannot tell "needs more room"
    // apart from any other fault — analyzeResilient was retrying into steps
    // with SMALLER budgets because of exactly that.
    const err = new Error(`${label} response truncated at ${max_tokens + REASONING_HEADROOM} tokens — raise max_tokens`);
    err.truncated = true;
    throw err;
  }
  try {
    return JSON.parse(choice.message.content);
  } catch {
    throw new Error(`${label} returned malformed JSON`);
  }
}

// groqChat plus bounded backoff for transient statuses only.
async function groqChatRetrying(apiKey, messages, opts = {}, maxAttempts = 3) {
  let lastErr;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return await groqChat(apiKey, messages, opts);
    } catch (err) {
      lastErr = err;
      if (!TRANSIENT_STATUSES.has(err.status) || attempt === maxAttempts - 1) throw err;
      const waitMs = err.retryAfter != null
        ? Math.min(err.retryAfter * 1000 + 250, 12000)
        : 1500 * (attempt + 1);
      console.warn(`[groq] ${err.status} — retrying in ${waitMs}ms (attempt ${attempt + 1}/${maxAttempts})`);
      await sleep(waitMs);
    }
  }
  throw lastErr;
}

// A rate limit that outlived the retries is load, not a defect. Answering 429
// (rather than 500) is what keeps it out of the frontend's crash funnel —
// report.js funnels anything >= 500 straight into the bug inbox.
// Returns true if it handled the response, so callers can `if (...) return;`.
function sendIfRateLimited(res, err, message) {
  if (err?.status !== 429) return false;
  res.status(429).json({
    error: message,
    code: 'AI_RATE_LIMIT',
    retry_after: Math.ceil(err.retryAfter || 30),
  });
  return true;
}

module.exports = {
  REASONING_HEADROOM,
  PRIMARY_MODEL,
  FALLBACK_MODEL,
  TRANSIENT_STATUSES,
  FATAL_STATUSES,
  sleep,
  getGroqKey,
  hasOwnGroqKey,
  AIGW_ONLY,
  aigwChat,
  groqChat,
  groqChatRetrying,
  sendIfRateLimited,
};

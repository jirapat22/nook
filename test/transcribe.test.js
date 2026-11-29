// Voice notes through the shared gateway aigw (29/11/2026): aigw first; Nook's own Groq key only as a
// fallback; with NO key of Nook's own, aigw alone does it and failures still get the friendly answers.
// No network: a fake aigw on a local port, a fake database, and fetch to Groq is never reached.
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const path = require('node:path');

// Fake database (people + language settings) and report sink, loaded before the route.
const reports = [];
require.cache[path.resolve(__dirname, '../db/db.js')] = {
  exports: { query: async (sql) => (sql.includes('FROM people') ? { rows: [{ name: 'Tom', aliases: [] }] } : { rows: [] }) },
};
require.cache[path.resolve(__dirname, '../lib/reports.js')] = { exports: { reportHandled: (e) => reports.push(e.message) } };

let reply = () => [200, { text: 'hello Tom', provider: 'Groq' }];
const seen = [];
const gw = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', () => {
    seen.push({ url: req.url, auth: req.headers.authorization, body: Buffer.concat(chunks).toString('latin1') });
    const [status, json] = reply();
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(json));
  });
});

let base, app;
test.before(async () => {
  await new Promise(r => gw.listen(0, '127.0.0.1', r));
  process.env.AIGW_URL = `http://127.0.0.1:${gw.address().port}`;
  process.env.AIGW_KEY = 'test-key';
  delete process.env.GROQ_API_KEY;                       // Nook holds NO Groq key of its own
  const express = require('express');
  const e = express();
  e.use('/api/ai', require('../routes/ai'));
  app = e.listen(0, '127.0.0.1');
  await new Promise(r => app.once('listening', r));
  base = `http://127.0.0.1:${app.address().port}`;
});
test.after(() => { gw.close(); app.close(); });

async function upload(bytes = 4000) {
  const form = new FormData();
  form.append('audio', new Blob([Buffer.alloc(bytes, 1)], { type: 'audio/mp4' }), 'rec.m4a');
  const r = await fetch(`${base}/api/ai/transcribe`, { method: 'POST', body: form });
  return [r.status, await r.json()];
}

test('no Groq key of its own: the voice note is transcribed by aigw', async () => {
  seen.length = 0; reply = () => [200, { text: 'hello Tom', provider: 'Groq' }];
  const [status, body] = await upload();
  assert.deepStrictEqual([status, body], [200, { transcript: 'hello Tom' }]);
  assert.strictEqual(seen[0].url, '/v1/transcribe');
  assert.strictEqual(seen[0].auth, 'Bearer test-key');
  for (const part of ['name="app"', 'nook', 'audio.m4a', 'Tom', 'name="language"', 'en']) {
    assert.ok(seen[0].body.includes(part), `form should include ${part}`);
  }
});

test('aigw busy: friendly 429 with its retry time (not a crash report)', async () => {
  reports.length = 0; reply = () => [429, { error: 'Groq is busy', retry_after: 12 }];
  const [status, body] = await upload();
  assert.strictEqual(status, 429); assert.strictEqual(body.code, 'AI_RATE_LIMIT'); assert.strictEqual(body.retry_after, 12);
  assert.strictEqual(reports.length, 0);
});

test('too long stays a 413; aigw refusing our key is a server fault, not "check your key"', async () => {
  reply = () => [413, { error: 'the recording is too long' }];
  assert.strictEqual((await upload())[1].code, 'AUDIO_TOO_LARGE');
  reports.length = 0; reply = () => [401, { error: 'unauthorised' }];
  const [status, body] = await upload();
  assert.strictEqual(status, 502); assert.strictEqual(body.code, 'TRANSCRIPTION_FAILED');
  assert.match(reports[0], /aigw/);
});

test('too-short recordings are still refused before any AI call', async () => {
  seen.length = 0;
  const [status, body] = await upload(10);
  assert.strictEqual(status, 400); assert.strictEqual(body.code, 'AUDIO_TOO_SHORT'); assert.strictEqual(seen.length, 0);
});

test('text AI with no Groq key of its own: aigw answers; aigw all-failed looks like a rate limit', async () => {
  const groq = require('../lib/groq');
  const key = await groq.getGroqKey();
  assert.strictEqual(key, groq.AIGW_ONLY); assert.strictEqual(groq.hasOwnGroqKey(key), false);
  reply = () => [200, { result: { mood: 'calm' }, provider: 'Groq' }];
  const msgs = [{ role: 'user', content: 'hi' }];
  assert.deepStrictEqual(await groq.groqChat(key, msgs), { mood: 'calm' });
  reply = () => [502, { error: 'all providers failed' }];
  await assert.rejects(groq.groqChat(key, msgs), e => e.status === 429 && e.noOwnKey === true);
  reply = () => [500, {}];
  await assert.rejects(groq.groqChat(key, msgs), e => e.status === undefined && e.noOwnKey === true);
});

// The other half of voice notes via aigw (29/11/2026): if Nook DOES still have its own Groq key and aigw
// can't be reached, the original direct Groq call runs (same Whisper settings). No network: aigw points at a
// closed port and node-fetch (Nook's Groq client) is a fake.
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const groqCalls = [];
require.cache[require.resolve('node-fetch')] = {
  exports: async (url, init) => {
    groqCalls.push({ url, auth: init.headers.Authorization });
    return { ok: true, status: 200, json: async () => ({ text: 'direct groq' }), headers: { get: () => null } };
  },
};
require.cache[path.resolve(__dirname, '../db/db.js')] = { exports: { query: async () => ({ rows: [] }) } };
require.cache[path.resolve(__dirname, '../lib/reports.js')] = { exports: { reportHandled: () => {} } };

let base, app;
test.before(async () => {
  process.env.AIGW_URL = 'http://127.0.0.1:9';          // nothing listens on port 9: "aigw is down"
  process.env.AIGW_KEY = 'test-key';
  process.env.GROQ_API_KEY = 'own-groq-key';
  const express = require('express');
  const e = express();
  e.use('/api/ai', require('../routes/ai'));
  app = e.listen(0, '127.0.0.1');
  await new Promise(r => app.once('listening', r));
  base = `http://127.0.0.1:${app.address().port}`;
});
test.after(() => { app.close(); delete process.env.GROQ_API_KEY; });

test('aigw down + own Groq key: the direct Groq call transcribes it', async () => {
  const form = new FormData();
  form.append('audio', new Blob([Buffer.alloc(4000, 1)], { type: 'audio/webm' }), 'rec.webm');
  const r = await fetch(`${base}/api/ai/transcribe`, { method: 'POST', body: form });
  assert.deepStrictEqual([r.status, await r.json()], [200, { transcript: 'direct groq' }]);
  assert.strictEqual(groqCalls.length, 1);
  assert.match(groqCalls[0].url, /api\.groq\.com\/openai\/v1\/audio\/transcriptions/);
  assert.strictEqual(groqCalls[0].auth, 'Bearer own-groq-key');
});

// Login tokens that expire (07/12/2026).
//
// Before: the token was sha256(password). It never expired, so a token copied
// off one phone worked forever, and it was the same on every device.
//
// Now a token is  n1.<issued-at seconds>.<signature>
//   - the signature is an HMAC (a keyed fingerprint) of the issued-at time, made
//     with a key only the server knows. Change one digit of the time and the
//     signature no longer matches, so nobody can fake or extend a token.
//   - after MAX_AGE it's refused and Nook shows the password screen again.
//   - a token older than REFRESH_AFTER gets swapped for a fresh one on the next
//     request (server sends it back in the x-new-token header). So a device you
//     use keeps working; one you stop using (or a leaked token) dies in 90 days.
//
// Analogy: the old token was a copy of the house key. This one is a dated
// visitor pass, stamped by the front desk, and renewed each time you come in.
const crypto = require('crypto');

const MAX_AGE_S = 90 * 24 * 60 * 60;      // 90 days without using Nook = log in again
const REFRESH_AFTER_S = 24 * 60 * 60;     // hand out a fresh token at most once a day

// The signing key comes from the password plus an optional extra secret
// (TOKEN_SECRET in env/nook.env). Changing either one logs every device out,
// which is exactly what you want if the password ever leaks.
function signingKey(password, extraSecret = '') {
  return crypto.createHash('sha256').update(`nook-token-v1:${password}:${extraSecret}`).digest();
}

function sign(key, issued) {
  return crypto.createHmac('sha256', key).update(`n1.${issued}`).digest('hex');
}

function makeToken(key, nowMs = Date.now()) {
  const issued = Math.floor(nowMs / 1000);
  return `n1.${issued}.${sign(key, issued)}`;
}

// Returns { ok: false } or { ok: true, refresh: true|false }.
function checkToken(token, key, nowMs = Date.now()) {
  const m = /^n1\.(\d{1,12})\.([0-9a-f]{64})$/.exec(String(token || ''));
  if (!m) return { ok: false };
  const issued = Number(m[1]);
  const given = Buffer.from(m[2], 'hex');
  const wanted = Buffer.from(sign(key, issued), 'hex');
  if (!crypto.timingSafeEqual(given, wanted)) return { ok: false };   // constant time, see lib/keys.js
  const age = Math.floor(nowMs / 1000) - issued;
  if (age < -300 || age > MAX_AGE_S) return { ok: false };           // expired (or from the future)
  return { ok: true, refresh: age > REFRESH_AFTER_S };
}

module.exports = { signingKey, makeToken, checkToken, MAX_AGE_S, REFRESH_AFTER_S };

// One shared "is this key right?" check for every door into Nook
// (the app token, Orbit's key, I.O.'s key).
//
// Why not just `given === wanted`? A plain === stops at the first wrong
// character, so in theory someone could time thousands of guesses and learn
// the key one character at a time. Hashing both sides to the same length and
// comparing with timingSafeEqual takes the same time whatever was sent.
const crypto = require('crypto');

function sameKey(given, wanted) {
  if (!wanted) return false;                 // no key configured = nobody gets in
  const a = crypto.createHash('sha256').update(String(given || '')).digest();
  const b = crypto.createHash('sha256').update(String(wanted)).digest();
  return crypto.timingSafeEqual(a, b);
}

module.exports = { sameKey };

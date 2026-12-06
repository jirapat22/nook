// Every row in Nook has a UUID id (db/schema.sql). A URL with anything else in
// the id spot (/api/entries/abc) used to reach Postgres, which threw
// "invalid input syntax for type uuid": a 500 error, and the 5xx hook in
// server.js then filed it as a bug report to Orbit. Checking the shape first
// turns that into a plain 400 "Invalid id".
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// For router.param('id', checkUuidParam): Express runs it before any route
// with :id in its path, so one line guards every such route in a router.
function checkUuidParam(req, res, next, id) {
  if (!UUID_RE.test(String(id))) return res.status(400).json({ error: 'Invalid id', code: 'BAD_ID' });
  next();
}

module.exports = { UUID_RE, checkUuidParam };

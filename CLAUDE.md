# CLAUDE.md

Guidance for Claude Code working in the Nook repo.

## Hosting (since 22/10/2026): read this first

Production runs on Pat's home **Mac mini** (at Lily's), **not Railway**: Docker Compose in `~/Projects/mac-server`
(repo jirapat22/mac-server, compose service `nook`), public at https://nook.jirapat.dev through a Cloudflare tunnel.

- **Deploy:** push to `master`, then on the Mac run `cd ~/Projects/mac-server && bash scripts/update.sh`
  (or `docker compose up -d --build nook`). **Pushing alone no longer deploys anything.**
- **Settings/secrets:** `~/Projects/mac-server/env/nook.env` (never committed). **Data:** Postgres database `nook` in the shared Postgres 18 container (`docker compose exec postgres psql -U apps -d nook`).
- **Logs:** `docker compose logs -f nook`. Server health: https://status.jirapat.dev
- **Railway** is a stopped cold backup (deployment removed, GitHub auto-deploy disconnected). Railway-specific
  notes elsewhere in this file are history; App Sleeping no longer applies, so the app is always on.
- Full runbook: `~/Projects/mac-server/README.md`.

## Bug inbox (from Discord)

Pat reports bugs by posting `bug: <what's wrong>` + screenshots in his Discord channel for this app.
I.O. (his Discord bot) saves each one to **`.bugs/<date_time>/`** in this repo: `note.md` (his words, time,
link to the Discord message) and the screenshot files. `.bugs/` is gitignored and stays on the Mac.

When Pat says **"check new bugs"** (or similar):
1. List the folders in `.bugs/` (not `.bugs/done/`), oldest first.
2. For each: read `note.md` and open every image with the Read tool (it shows images), then find the cause in the code.
3. Fix, test, commit, push and deploy as usual (see Hosting above), and explain the cause in a line or two.
4. Set `Status:` in `note.md` to `fixed (<commit>)` or `won't fix: <reason>`, then move the folder to `.bugs/done/`.
If a screenshot is unclear, ask Pat rather than guessing.

## AI backups

`lib/groq.js` `groqChat` (every JSON AI call) tries Groq, and when Groq is rate-limited, too busy or down
(413/429/5xx) the same request goes to **Gemini** (`GEMINI_API_KEY`, then Gemini lite) before Groq's own error is thrown, so callers' rate-limit handling is unchanged. Added 07/11/2026
because Groq's free plan also caps each model at 200,000 tokens a day. Groq-only fields (`reasoning_format`,
`reasoning_effort`) are only sent to Groq. Voice transcription stays Groq-only. A missing key skips that backup.
(Cerebras was a backup too until 29/11/2026; Pat dropped it: paid and unused.)
Keys (29/11/2026): `GEMINI_API_KEY` was removed from `env/nook.env` (cloud keys live in aigw). Voice notes go to
aigw's `/v1/transcribe` FIRST (Groq Whisper, same model/language/name hint, `aigwTranscribe` in `lib/aigwClient.js`);
Nook's own Groq key is only a fallback when aigw can't be reached. With NO Groq key of Nook's own, `getGroqKey()`
returns the stand-in `AIGW_ONLY` so every "is AI set up?" check passes, and `groqChat` skips the direct-Groq step
(aigw all-failed throws like a 429; aigw unreachable throws with no status, so the local-AI fallbacks run).
Tests: `test/transcribe.test.js`.

## Shared AI gateway (aigw, since 28/11/2026)

When `AIGW_URL` is set (mac-server compose, key from `env/aigw-client.env`), `groqChat` asks aigw FIRST
(`aigwChat` in `lib/groq.js`: system + one user message, `private: true` = never the paid tier, `no_local: true` =
aigw skips the Mac's model since Nook has its own `lib/ollama.js` fallback, 90 s timeout, same max_tokens +
reasoning headroom). Any aigw problem (off, down, 502, odd answer, multi-turn chat) returns undefined and the
Groq -> Gemini code runs exactly as before, so 429/truncation handling is unchanged. All of Nook's AI is
server-side. Tests: `test/aigw.test.js`.

The HTTP call itself is `lib/aigwClient.js` (29/11/2026), GENERATED from the one shared client in
`mac-server/clients/aigwClient.ts`. Don't edit it here: change the source and run
`bash scripts/sync-aigw-clients.sh` in mac-server (`--check` shows drift).

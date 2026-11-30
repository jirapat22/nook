// GENERATED from mac-server/clients/aigwClient.ts by scripts/sync-aigw-clients.sh. Do not edit here.
"use strict";
// The ONE JavaScript/TypeScript client for the shared AI gateway (aigw), 29/11/2026.
//
// SOURCE OF TRUTH: ~/Projects/mac-server/clients/aigwClient.ts. Apps get a copy, never edit the copy:
//   TaskTime  lib/aigwClient.ts  (this file, as-is)
//   Nook      lib/aigwClient.js  (this file compiled to plain CommonJS JavaScript)
//   Orbit     lib/aigwClient.ts  (this file, as-is; 30/11/2026)
// After changing this file run `bash scripts/sync-aigw-clients.sh` in mac-server (it rewrites both copies;
// `--check` only reports drift). The real long-term fix is a shared npm package; there is no monorepo yet.
//
// What it does: sends one request to aigw with the shared key, a time limit, and the same flags every app
// uses. It NEVER throws: you always get back either { ok: true, data } or { ok: false, reason, ... }, so the
// app can fall back to its own AI path exactly like before (aigw is a helper, never a hard dependency).
//
// Config comes from the app's environment, read on every call (so tests can change it):
//   AIGW_URL  e.g. http://aigw:3000 (unset = aigw is off, every call returns ok:false at once)
//   AIGW_KEY  the shared secret (mac-server env/aigw-client.env)
Object.defineProperty(exports, "__esModule", { value: true });
exports.aigwConfigured = aigwConfigured;
exports.aigwPost = aigwPost;
exports.aigwComplete = aigwComplete;
exports.aigwChat = aigwChat;
exports.aigwGeminiTools = aigwGeminiTools;
exports.aigwTranscribe = aigwTranscribe;
const DEFAULT_TIMEOUT_MS = 60_000;
/** Is aigw switched on for this app (AIGW_URL set)? */
function aigwConfigured() {
    return Boolean(process.env.AIGW_URL);
}
function fail(status, reason, timedOut = false) {
    return { ok: false, status, reason, allFailed: status === 502, timedOut };
}
/** Low-level: POST a JSON body to an aigw path. Used by the helpers below; apps normally call those. */
async function aigwPost(path, body, opts = {}) {
    return send(path, JSON.stringify(body), { "Content-Type": "application/json" }, opts);
}
/** Sends one request (JSON or a multipart form) and turns every outcome into an AigwResult. */
async function send(path, body, headers, opts) {
    const url = process.env.AIGW_URL;
    if (!url)
        return fail(null, "aigw not configured");
    const key = process.env.AIGW_KEY;
    let res;
    try {
        res = await fetch(`${url}${path}`, {
            method: "POST",
            headers: { ...headers, ...(key ? { Authorization: `Bearer ${key}` } : {}) },
            body,
            signal: AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS),
        });
    }
    catch (err) {
        // Network error (aigw down or restarting) or our time limit ran out.
        const name = err instanceof Error ? err.name : "error";
        return fail(null, `aigw unavailable (${name})`, name === "TimeoutError" || name === "AbortError");
    }
    if (!res.ok) {
        // Keep aigw's error body (e.g. {"error", "retry_after"} on a 429) so the app can explain it.
        const detail = await res.json().catch(() => null);
        return { ...fail(res.status, `aigw ${res.status}`), detail };
    }
    try {
        return { ok: true, status: res.status, data: (await res.json()) };
    }
    catch {
        return fail(res.status, "aigw gave a reply that isn't JSON");
    }
}
/** One prompt, one answer (POST /v1/complete). A reply without a `result` counts as a failure. */
async function aigwComplete(req, opts = {}) {
    const out = await aigwPost("/v1/complete", req, opts);
    if (out.ok && (out.data == null || !("result" in out.data)))
        return fail(out.status, "aigw gave no result");
    return out;
}
/** One round of an OpenAI-style chat with tools (POST /v1/chat). */
async function aigwChat(req, opts = {}) {
    const out = await aigwPost("/v1/chat", req, opts);
    if (out.ok && (out.data == null || typeof out.data.message !== "object"))
        return fail(out.status, "aigw gave an odd chat reply");
    return out;
}
/** Gemini's native generateContent body, passed through unchanged (POST /v1/gemini-tools, for TaskTime).
 *  The reply is Gemini's own raw JSON. */
async function aigwGeminiTools(body, opts = {}) {
    return aigwPost("/v1/gemini-tools", body, opts);
}
/** Speech to text (POST /v1/transcribe, multipart). 429 = busy (detail.retry_after), 413 = too long,
 *  400 = the audio was rejected, 502 = transcription failed. Default time limit 2 minutes. */
async function aigwTranscribe(req, opts = {}) {
    const form = new FormData();
    // Copy into a plain ArrayBuffer-backed array so Blob accepts any Buffer/Uint8Array.
    form.append("file", new Blob([new Uint8Array(req.audio)], { type: req.contentType || "audio/webm" }), req.filename || "audio.webm");
    form.append("app", req.app);
    if (req.language)
        form.append("language", req.language);
    if (req.prompt)
        form.append("prompt", req.prompt);
    if (req.temperature != null)
        form.append("temperature", String(req.temperature));
    // No Content-Type header here: fetch sets the multipart boundary itself.
    const out = await send("/v1/transcribe", form, {}, { timeoutMs: 120_000, ...opts });
    if (out.ok && typeof out.data?.text !== "string")
        return fail(out.status, "aigw gave no transcript");
    return out;
}

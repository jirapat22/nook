// ============================================================
// Nook — App Shell & Router
// ============================================================

import { HomeView }     from './views/home.js';
import { EntryView }    from './views/entry.js';
import { CalendarView } from './views/calendar.js';
import { InsightsView } from './views/insights.js';
import { PeopleView }   from './views/people.js';
import { PersonView }   from './views/person.js';
import { SettingsView } from './views/settings.js';
import { SearchView }   from './views/search.js';
import { DayView }      from './views/day.js';
import { OnboardingView } from './views/onboarding.js';
import { MemoryView }   from './views/memory.js';
import { anyRecording } from './components/voiceRecorder.js';
import { installReporting, reportApiError, reportHandled } from './report.js';
import { healMissingEntries } from './analyze-helpers.js';

// ── Global state ───────────────────────────────────────────
export const AppState = {
  theme: 'light',
  ttsEnabled: true,
  ttsSpeed: 1,
  streakCount: 0,
  initialized: false,
};

// Local calendar date as YYYY-MM-DD. Use this anywhere a "today" or entry date
// is needed — never new Date().toISOString() (that is UTC, which lands entries
// on the wrong day for users far from UTC, e.g. an Auckland UTC+12 morning reads
// as the previous UTC day).
export function todayStr(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// ── API helper ─────────────────────────────────────────────
// Single request core so the auth header + error reporting hook live in one
// place: attaches the unlock token, shows the unlock screen on 401, and flags
// server 5xx / write-request network failures (see report.js for the policy).
function authToken() { try { return localStorage.getItem('nook_auth_token') || ''; } catch { return ''; } }

// Auth headers for the handful of call sites that need a raw fetch (abort
// signals, streaming, custom error handling) instead of the api wrapper.
// Those sites used to send no token at all, which was invisible while
// APP_PASSWORD was unset and turned into a hard 401 the moment it was set —
// audio upload and AI analysis both broke. Pass extra headers through; for
// FormData bodies call it with no arguments so the browser still sets its
// own multipart Content-Type (with the boundary).
export function authHeaders(extra = {}) {
  const token = authToken();
  return token ? { ...extra, 'x-app-token': token } : { ...extra };
}

// `quiet` suppresses bug-report funnelling for work the app already retries on
// its own. A failure there is a deferral, not a defect — see quietApi below.
async function request(method, path, opts = {}, { quiet = false } = {}) {
  const headers = { ...(opts.headers || {}) };
  const token = authToken();
  if (token) headers['x-app-token'] = token;
  let res;
  try {
    res = await fetch(path, { ...opts, headers });
  } catch (err) {
    if (!quiet) reportApiError({ method, path, status: null, error: err.message });
    throw err;
  }
  // The server swaps in a fresh login token about once a day (see lib/authToken.js
  // on the server). Save it so this device never hits the 90-day expiry while in use.
  const fresh = res.headers.get('x-new-token');
  if (fresh) { try { localStorage.setItem('nook_auth_token', fresh); } catch {} }
  if (res.status === 401) {
    showUnlock();
    throw Object.assign(new Error('Unauthorized'), { code: 'UNAUTHORIZED' });
  }
  if (!res.ok) {
    // Parse the body BEFORE reporting so the report can carry the server's
    // own code/message instead of just a bare status — this was previously
    // discarded even though the server always sends one.
    const e = await res.json().catch(() => ({}));
    // The service worker synthesizes a 503 { offline: true } itself (see
    // sw.js handleApi) when a request can't reach the network at all — no
    // backend route ever sets this flag. That's an expected client-side
    // fallback the view's catch-branch already handles, not a server error,
    // so reporting it here was flooding the bug inbox with "API 503" noise
    // every time a user's connection blipped or a deploy briefly dropped a request.
    if (!e.offline && !quiet) reportApiError({ method, path, status: res.status, code: e.code, serverError: e.error });
    throw Object.assign(new Error(e.error || `HTTP ${res.status}`), e);
  }
  return res.json();
}

// Full-screen password gate, shown when the server returns 401. No-op if the
// server has no APP_PASSWORD set (nothing 401s, so this never fires).
let _unlockShown = false;
function showUnlock() {
  if (_unlockShown) return;
  _unlockShown = true;
  const el = document.createElement('div');
  el.className = 'unlock-overlay';
  el.innerHTML = `
    <div class="unlock-box">
      <div class="unlock-logo">🌿</div>
      <h2>Nook is locked</h2>
      <p class="text-sm text-muted">Enter the password to continue.</p>
      <input type="password" id="unlock-input" class="input" placeholder="Password" autocomplete="current-password">
      <button class="btn btn-primary" id="unlock-btn" style="width:100%">Unlock</button>
      <p class="unlock-error" id="unlock-error" hidden></p>
    </div>`;
  document.body.appendChild(el);
  const input = el.querySelector('#unlock-input');
  const errEl = el.querySelector('#unlock-error');
  const submit = async () => {
    const password = input.value;
    if (!password) return;
    try {
      const res = await fetch('/api/login', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.token) {
        try { localStorage.setItem('nook_auth_token', data.token); } catch {}
        location.reload();
      } else {
        errEl.hidden = false; errEl.textContent = data.error || 'Wrong password';
      }
    } catch {
      errEl.hidden = false; errEl.textContent = 'Network error — try again';
    }
  };
  el.querySelector('#unlock-btn').addEventListener('click', submit);
  input.addEventListener('keydown', e => { if (e.key === 'Enter') submit(); });
  input.focus();
}

const JSON_HEADERS = { 'Content-Type': 'application/json' };
// One definition, two reporting policies — built from a factory rather than
// written out twice, because a second hand-maintained copy of this surface is
// exactly how escHtml reached eleven versions and the Groq client reached two.
function makeApi(quiet) {
  return {
    get:      (path)       => request('GET', path, {}, { quiet }),
    post:     (path, data) => request('POST', path, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(data) }, { quiet }),
    postForm: (path, fd)   => request('POST', path, { method: 'POST', body: fd }, { quiet }),
    put:      (path, data) => request('PUT', path, { method: 'PUT', headers: JSON_HEADERS, body: JSON.stringify(data) }, { quiet }),
    delete:   (path)       => request('DELETE', path, { method: 'DELETE' }, { quiet }),
  };
}
export const api = makeApi(false);

// Same surface, but failures never reach the bug inbox. For background work the
// app retries by itself, where a failure means "later", not "broken".
//
// report.js funnels any failed write because a lost write is usually data loss.
// It cannot see that healMissingEntries re-queries and re-picks the same
// entries on the next load, so a single network blip during that backfill filed
// a crash report — up to `cap` of them per load — for something that fixes
// itself. Same shape as the Groq 429s that used to fill the inbox: expected,
// self-healing, and not a defect. Deliberately NOT used by the manual backfill
// in settings.js, where the user asked for it and is owed a real report.
export const quietApi = makeApi(true);

// ── Toast notifications ─────────────────────────────────────
export function showToast(message, type = '') {
  let container = document.getElementById('toast-container');
  if (!container) {
    container = document.createElement('div');
    container.id = 'toast-container';
    container.className = 'toast-container';
    document.body.appendChild(container);
  }
  const toast = document.createElement('div');
  toast.className = `toast${type ? ' toast-' + type : ''}`;
  toast.textContent = message;
  container.appendChild(toast);
  setTimeout(() => toast.remove(), 3200);
}

// ── TTS helper ──────────────────────────────────────────────
// Mobile browsers (iOS especially) are picky about speech synthesis:
//   - Voices may not be loaded yet on first call
//   - cancel() before speak() sometimes leaves engine in a bad state on iOS
//   - speak() only works if there was a recent user gesture (see primeTTS())
// We wait for voices to load (briefly) and avoid the eager cancel.
let _voicesReady = null;
function waitForVoices(timeoutMs = 800) {
  if (_voicesReady) return _voicesReady;
  _voicesReady = new Promise(resolve => {
    if (!window.speechSynthesis) return resolve(false);
    const v = window.speechSynthesis.getVoices();
    if (v && v.length) return resolve(true);
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(true); } };
    window.speechSynthesis.addEventListener('voiceschanged', finish, { once: true });
    setTimeout(finish, timeoutMs); // hard timeout — speak anyway
  });
  return _voicesReady;
}

export async function speak(text, rate = null) {
  if (!AppState.ttsEnabled) return;
  if (!window.speechSynthesis || !text) return;
  await waitForVoices();
  // Don't cancel pre-existing utterances on iOS — that can desync the engine.
  // If something's actively speaking, just queue ours after it.
  const utter = new SpeechSynthesisUtterance(text);
  utter.rate = rate ?? AppState.ttsSpeed ?? 1;
  utter.pitch = 1;
  utter.volume = 1;
  try {
    window.speechSynthesis.speak(utter);
  } catch (err) {
    console.warn('TTS failed:', err.message);
  }
}

// ── Theme ───────────────────────────────────────────────────
// One brand, two brightness levels. Old installs may still have one of the
// three retired preset names saved — map those to the closest surviving mode
// instead of a DB migration.
const LEGACY_THEME_MAP = { 'warm-earthy': 'light', 'clean-minimal': 'light', 'dark-intimate': 'dark' };

export function applyTheme(theme) {
  const resolved = LEGACY_THEME_MAP[theme] || (theme === 'dark' ? 'dark' : 'light');
  document.documentElement.setAttribute('data-theme', resolved);
  AppState.theme = resolved;
  const themeColors = { light: '#efe8df', dark: '#1c1722' };
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', themeColors[resolved]);
}

function themeIconSvg(theme) {
  return theme === 'dark'
    // Moon — tap to switch to light
    ? `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width:18px;height:18px">
        <path d="M21 12.79A9 9 0 1111.21 3 7 7 0 0021 12.79z"/>
      </svg>`
    // Sun — tap to switch to dark
    : `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width:18px;height:18px">
        <circle cx="12" cy="12" r="5"/>
        <path d="M12 1v2M12 21v2M4.22 4.22l1.42 1.42M18.36 18.36l1.42 1.42M1 12h2M21 12h2M4.22 19.78l1.42-1.42M18.36 5.64l1.42-1.42"/>
      </svg>`;
}

// ── Daily reminder ──────────────────────────────────────────
let _swReg = null;

// ── Automatic updates ────────────────────────────────────────
// A new version used to wait behind a "Refresh" banner, and in practice it was
// easy to keep running a stale copy for days without noticing. Now a waiting
// version is switched in by itself — but only at a moment when a reload can't
// lose anything:
//   - right after the app opens (nothing has been done yet),
//   - when you move to another screen (you're leaving the old one anyway),
//   - when the app goes into the background (you're not looking).
// Never while a voice recording is running, and never in the background while
// a text box holds unsent words. Switching = telling the waiting worker to take
// over; the 'controllerchange' listener below then reloads the page.
let _updatePending = false;
const BOOT_WINDOW_MS = 10000; // "just opened" — how long after launch counts
const _bootedAt = Date.now();

// Typed-but-unsaved words anywhere on screen (e.g. the Remember box). Journal
// drafts are kept in storage by the entry view, but checking every box is the
// simple, safe rule.
function hasUnsavedText() {
  return [...document.querySelectorAll('#app-content textarea, #app-content input[type="text"]')]
    .some(el => el.value.trim());
}

function applyUpdate() {
  if (!_swReg?.waiting) { _updatePending = false; return; }
  _swReg.waiting.postMessage({ type: 'SKIP_WAITING' });
}

// A new version finished downloading. Switch now if we've only just opened;
// otherwise wait for the next safe moment (see listeners in init).
function onUpdateReady() {
  _updatePending = true;
  if (Date.now() - _bootedAt < BOOT_WINDOW_MS && !anyRecording() && !hasUnsavedText()) applyUpdate();
}

export async function showLocalNotification(title, body) {
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  const opts = { body, icon: '/icons/icon.svg', badge: '/icons/icon.svg', tag: 'nook-reminder' };
  if (_swReg) { await _swReg.showNotification(title, opts); }
  else { new Notification(title, opts); }
}

export async function scheduleReminder(settings) {
  if (!settings) return;
  const enabled = settings.reminder_enabled === 'true' || settings.reminder_enabled === true;
  if (!enabled) return;
  if (!('Notification' in window) || Notification.permission !== 'granted') return;

  const reminderTime = (settings.reminder_time || '21:00').replace(/"/g, '');
  const [h, m] = reminderTime.split(':').map(Number);
  const now = new Date();
  const trigger = new Date(now);
  trigger.setHours(h, m, 0, 0);

  if (now >= trigger) {
    // Past today's trigger — check if they've journaled today
    try {
      const today = todayStr(now);
      const entries = await api.get('/api/entries?limit=5').catch(() => []);
      const done = entries.some(e => String(e.date).split('T')[0] === today);
      if (!done) await showLocalNotification('Nook 🌿', "Time to write in your nook — how was your day?");
    } catch {}
  } else {
    // Schedule for later today
    setTimeout(() => scheduleReminder(settings), trigger - now);
  }
}

// ── Streak display ───────────────────────────────────────────
export function updateStreakDisplay(count) {
  AppState.streakCount = count;
  const num = document.getElementById('streak-number');
  if (!num) return;
  if (num.textContent !== String(count)) {
    num.textContent = count;
    num.classList.add('bump');
    setTimeout(() => num.classList.remove('bump'), 600);
  }
  const counter = document.getElementById('streak-counter');
  if (counter) counter.classList.toggle('streak-active', count > 0);
}

// ── Router ──────────────────────────────────────────────────
const routes = {
  'home':     HomeView,
  'new-entry': EntryView,
  'calendar': CalendarView,
  'insights': InsightsView,
  'people':   PeopleView,
  'person':   PersonView,
  'settings': SettingsView,
  'search':   SearchView,
  'day':      DayView,
  'onboarding': OnboardingView,
  'remember': MemoryView,
};

let currentView = null;

// Redirects to onboarding on first launch (only once).
// Bounded by a hard 3s timeout — without it, a slow settings fetch would
// block route handling entirely (white screen behind shell). If the check
// times out we err on "not fresh" so the user gets the app, not a forced flow.
let _onboardingChecked = false;
async function maybeRedirectToOnboarding() {
  if (_onboardingChecked) return false;
  _onboardingChecked = true;
  try {
    const s = await Promise.race([
      api.get('/api/settings'),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 3000)),
    ]);
    const done = s.onboarding_complete === true || s.onboarding_complete === 'true';
    if (done) return false;
    const name = (typeof s.user_name === 'string' ? s.user_name : '').replace(/^"|"$/g, '');
    const key  = (typeof s.groq_api_key === 'string' ? s.groq_api_key : '').replace(/^"|"$/g, '');
    const isFresh = (!name || name === 'there') && (!key || key === 'null');
    if (isFresh) {
      location.hash = '#onboarding';
      return true;
    }
  } catch {}
  return false;
}

async function handleRoute() {
  const hash = location.hash.slice(1) || 'home';
  const parts = hash.split('/');
  const viewName = parts[0];
  const params = parts.slice(1);

  // First-launch check (only runs once per page load)
  if (viewName !== 'onboarding' && await maybeRedirectToOnboarding()) return;

  const ViewClass = routes[viewName];
  if (!ViewClass) {
    location.hash = '#home';
    return;
  }

  if (currentView && typeof currentView.destroy === 'function') {
    currentView.destroy();
  }

  const container = document.getElementById('app-content');
  // Inline style on the text fallback so it's visible even when CSS variables
  // haven't resolved yet (which makes the spinner white-on-white = blank).
  container.innerHTML = `
    <div style="display:flex;flex-direction:column;align-items:center;padding:60px 20px;gap:12px">
      <div class="loading-spinner"></div>
      <p style="font-size:0.875rem;color:#888;margin:0">Loading…</p>
    </div>`;
  container.scrollTop = 0;

  // Watchdog: if mount stalls (hung fetch, infinite await), show a recoverable
  // error after 6s instead of leaving the user staring at the spinner / blank.
  let watchdogFired = false;
  const watchdog = setTimeout(() => {
    watchdogFired = true;
    container.innerHTML = `
      <div class="empty-state">
        <div class="empty-state-icon">⏱️</div>
        <h3>Taking longer than expected</h3>
        <p>Server might be waking up — usually takes 10-20s on first load.</p>
        <button class="btn btn-primary btn-sm mt-12" onclick="location.reload()">Try again</button>
        <a href="#home" class="btn btn-ghost btn-sm mt-12">Go home</a>
      </div>`;
  }, 6000);

  try {
    currentView = new ViewClass(params);
    await currentView.mount(container);
    clearTimeout(watchdog);
  } catch (err) {
    clearTimeout(watchdog);
    if (watchdogFired) return; // user already sees the watchdog UI
    console.error('View mount error:', err);
    container.innerHTML = `
      <div class="empty-state">
        <div class="empty-state-icon">😕</div>
        <h3>Something went wrong</h3>
        <p>${err.message || 'Could not load this view.'}</p>
        <button class="btn btn-primary btn-sm mt-12" onclick="location.reload()">Reload</button>
        <a href="#home" class="btn btn-ghost btn-sm mt-12">Go home</a>
      </div>`;
  }

  updateNav(viewName);
}

function updateNav(viewName) {
  document.querySelectorAll('.nav-item').forEach(item => {
    item.classList.toggle('active', item.dataset.view === viewName);
  });
}

// ── Online status ────────────────────────────────────────────
function updateOnlineStatus() {
  const banner = document.getElementById('offline-banner');
  if (banner) banner.hidden = navigator.onLine;
}

// ── Shell render ─────────────────────────────────────────────
function renderShell() {
  document.getElementById('app-shell').innerHTML = `
    <header class="top-bar">
      <a href="#home" class="top-bar-logo" title="Home" aria-label="Nook — go to Home">
        <svg viewBox="0 0 28 28" fill="none" xmlns="http://www.w3.org/2000/svg">
          <path d="M 7 21 L 7 9 L 19 9" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>
          <circle cx="7" cy="9" r="3" fill="currentColor"/>
          <circle cx="7" cy="9" r="5" fill="currentColor" opacity="0.15"/>
        </svg>
        <span>Nook</span>
      </a>
      <div class="top-bar-actions">
        <div class="streak-counter" id="streak-counter">
          <svg viewBox="0 0 24 24" fill="currentColor" style="width:16px;height:16px;color:#e85d04">
            <path d="M12 2c0 0-5 5-5 10a5 5 0 0010 0C17 7 12 2 12 2zm0 14a3 3 0 01-3-3c0-2.5 3-6 3-6s3 3.5 3 6a3 3 0 01-3 3z"/>
          </svg>
          <span id="streak-number">0</span>
        </div>
        <a href="#search" class="top-bar-icon-btn" aria-label="Search">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" style="width:18px;height:18px">
            <circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>
          </svg>
        </a>
        <button class="theme-toggle" id="theme-toggle" title="Switch to ${AppState.theme === 'dark' ? 'light' : 'dark'}" aria-label="Toggle light/dark">
          ${themeIconSvg(AppState.theme)}
        </button>
        <a href="#settings" class="top-bar-icon-btn" aria-label="Settings" title="Settings">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width:18px;height:18px">
            <circle cx="12" cy="12" r="3"/>
            <path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 01-2.83 2.83l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-4 0v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 01-2.83-2.83l.06-.06a1.65 1.65 0 00.33-1.82 1.65 1.65 0 00-1.51-1H3a2 2 0 010-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 012.83-2.83l.06.06a1.65 1.65 0 001.82.33H9a1.65 1.65 0 001-1.51V3a2 2 0 014 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 012.83 2.83l-.06.06a1.65 1.65 0 00-.33 1.82V9a1.65 1.65 0 001.51 1H21a2 2 0 010 4h-.09a1.65 1.65 0 00-1.51 1z"/>
          </svg>
        </a>
      </div>
    </header>

    <div class="offline-banner" id="offline-banner" hidden>
      📡 You're offline — entries will sync when you reconnect
    </div>

    <main id="app-content" class="app-content"></main>

    <nav class="bottom-nav" role="navigation">
      <!-- Desktop only (hidden on phones by style.css): on a wide screen this
           bar becomes a side nav, like Plated's, and the brand sits at its top. -->
      <a class="side-brand" href="#home" aria-label="Nook, go to Home">
        <span class="side-logo">
          <svg viewBox="0 0 28 28" fill="none" xmlns="http://www.w3.org/2000/svg">
            <path d="M 7 21 L 7 9 L 19 9" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>
            <circle cx="7" cy="9" r="3" fill="currentColor"/>
          </svg>
        </span>
        <span>Nook</span>
      </a>
      <a class="nav-item" href="#home" data-view="home" aria-label="Home">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M3 9l9-7 9 7v11a2 2 0 01-2 2H5a2 2 0 01-2-2z"/>
          <polyline points="9 22 9 12 15 12 15 22"/>
        </svg>
        <span>Home</span>
      </a>
      <a class="nav-item" href="#calendar" data-view="calendar" aria-label="Calendar">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <rect x="3" y="4" width="18" height="18" rx="2"/>
          <line x1="16" y1="2" x2="16" y2="6"/>
          <line x1="8" y1="2" x2="8" y2="6"/>
          <line x1="3" y1="10" x2="21" y2="10"/>
        </svg>
        <span>Calendar</span>
      </a>
      <a class="nav-item nav-item--new" href="#new-entry" data-view="new-entry" aria-label="New entry">
        <div class="nav-new-btn">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round">
            <line x1="12" y1="5" x2="12" y2="19"/>
            <line x1="5" y1="12" x2="19" y2="12"/>
          </svg>
        </div>
        <!-- Only shown in the desktop side nav, where the round + becomes a
             labelled "New entry" button (a bare + is unclear in a list). -->
        <span class="nav-new-label">New entry</span>
      </a>
      <a class="nav-item" href="#insights" data-view="insights" aria-label="Insights">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <line x1="18" y1="20" x2="18" y2="10"/>
          <line x1="12" y1="20" x2="12" y2="4"/>
          <line x1="6"  y1="20" x2="6"  y2="14"/>
        </svg>
        <span>Insights</span>
      </a>
      <a class="nav-item" href="#people" data-view="people" aria-label="People">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M17 21v-2a4 4 0 00-4-4H5a4 4 0 00-4 4v2"/>
          <circle cx="9" cy="7" r="4"/>
          <path d="M23 21v-2a4 4 0 00-3-3.87"/>
          <path d="M16 3.13a4 4 0 010 7.75"/>
        </svg>
        <span>People</span>
      </a>
    </nav>
  `;

  // Theme toggle — light/dark only now (one brand, two brightness levels)
  document.getElementById('theme-toggle').addEventListener('click', async () => {
    const next = AppState.theme === 'dark' ? 'light' : 'dark';
    applyTheme(next);
    const btn = document.getElementById('theme-toggle');
    btn.innerHTML = themeIconSvg(next);
    btn.title = `Switch to ${next === 'dark' ? 'light' : 'dark'}`;
    try { await api.put('/api/settings/theme', { value: next }); } catch {}
  });
}

// ── Init ─────────────────────────────────────────────────────
async function init() {
  // Install error/feedback capture first so failures during boot are caught.
  installReporting();

  // Register SW first — this lets the browser start fetching the new SW
  // in parallel with the settings load rather than sequentially after it.
  // A new SW is never force-activated: swapping the running code out from
  // under a mid-recording user would be much worse than a stale cache for a
  // few minutes. Instead we surface a banner and let them choose when.
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').then(reg => {
      _swReg = reg;
      // A waiting worker already exists at boot — a tab was left open across
      // a deploy. navigator.serviceWorker.controller being set is what tells
      // us this is an update to an already-running app, not the first install
      // (a first install has no controller yet and never enters "waiting").
      if (reg.waiting && navigator.serviceWorker.controller) onUpdateReady();
      reg.addEventListener('updatefound', () => {
        const nw = reg.installing;
        nw?.addEventListener('statechange', () => {
          if (nw.state === 'installed' && navigator.serviceWorker.controller) {
            onUpdateReady();
          }
        });
      });
    }).catch(err => { console.warn('SW registration failed:', err); reportHandled(err, { where: 'sw-register' }); });

    // Safe moments to switch to a waiting version (see "Automatic updates").
    // Moving to another screen: the reload lands on the screen you picked.
    // This listener is added before the router's, so it runs first.
    window.addEventListener('hashchange', () => {
      if (_updatePending && !anyRecording()) applyUpdate();
    });
    // Leaving the app: update unseen, unless words are still in a text box.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden' && _updatePending && !anyRecording() && !hasUnsavedText()) applyUpdate();
    });

    // Reload once the new version actually takes control (after applyUpdate).
    let reloading = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!reloading) { reloading = true; location.reload(); }
    });

    // register() only checks for a new SW once, at registration time — it
    // does NOT re-check when the user reopens an already-installed PWA from
    // their home screen (no fresh navigation happens, so the browser's
    // automatic ~24h background check is the only other trigger). That's
    // why the update banner could take a very long time to show up, or not
    // show up during a session at all. Force a check whenever the app
    // becomes visible again — the common "left it backgrounded, came back"
    // case — plus a periodic check as a backstop for long-lived sessions.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') _swReg?.update().catch(() => {});
    });
    setInterval(() => { _swReg?.update().catch(() => {}); }, 30 * 60 * 1000);

    // Drain any mutations the service worker queued while offline. Nothing
    // used to trigger this: the SW only listened for a Background Sync event
    // that no code ever registered — and that Firefox/Safari never fire
    // anyway — so an entry saved during a network blip was written to
    // IndexedDB and never sent. Ask on startup and whenever we come back
    // online; the SW no-ops when the queue is empty.
    const flushQueued = () => navigator.serviceWorker.ready
      .then(reg => reg.active?.postMessage({ type: 'FLUSH_QUEUE' }))
      .catch(() => {});
    flushQueued();
    window.addEventListener('online', flushQueued);
    navigator.serviceWorker.addEventListener('message', e => {
      if (e.data?.type !== 'QUEUE_SYNCED') return;
      const n = e.data.count;
      showToast(`Synced ${n} change${n === 1 ? '' : 's'} saved while offline`, 'success');
      handleRoute(); // re-render so the synced entry actually shows up
    });
  }

  // Timeout settings fetch — without this, a slow API on first load blocks
  // everything: shell doesn't render, page stays blank.
  let settings = {};
  try {
    settings = await Promise.race([
      api.get('/api/settings'),
      new Promise((_, r) => setTimeout(() => r(new Error('timeout')), 5000)),
    ]);
    if (settings.theme) applyTheme(settings.theme);
    AppState.ttsEnabled = settings.tts_enabled !== false;
    AppState.ttsSpeed = parseFloat(settings.tts_speed) || 1;
  } catch (err) {
    console.warn('Could not load settings:', err.message);
    // settings stays {} — app still runs with defaults
  }

  renderShell();
  // The streak is derived from real entry dates, server-side, on every read —
  // there is no cached counter to seed from any more. That counter only ever
  // grew, so after a missed day the badge kept showing the old number (68)
  // while every other view said the streak was broken. Renders 0 for the one
  // round-trip it takes to arrive, which beats rendering a wrong number.
  api.get(`/api/insights/streaks?today=${todayStr()}`)
    .then(s => { if (typeof s?.current === 'number') updateStreakDisplay(s.current); })
    .catch(() => {});
  updateOnlineStatus();

  window.addEventListener('online',  updateOnlineStatus);
  window.addEventListener('offline', updateOnlineStatus);
  window.addEventListener('hashchange', handleRoute);

  // Guard: scheduleReminder needs reminder_enabled in settings; skip if blank.
  if (settings.reminder_enabled) scheduleReminder(settings).catch(() => {});

  // Opened from the separate "Remember" home-screen icon (/remember): land on
  // the quick-memory screen. Only on a bare launch — a hash means the user has
  // already navigated somewhere inside it.
  if (location.pathname === '/remember' && !location.hash) {
    history.replaceState(null, '', '/remember#remember');
  }

  // Initial route
  await handleRoute();
  AppState.initialized = true;

  // Best-effort: quietly fill in any entries saved without AI analysis (capped
  // + paced; server falls back to a faster model when Groq is busy). Runs once
  // per load, online only, and silent unless it actually heals something.
  if (navigator.onLine) {
    healMissingEntries(quietApi, { cap: 5, delay: 1000 }).then(({ done }) => {
      if (done > 0) {
        showToast(`Caught up on ${done} entr${done === 1 ? 'y' : 'ies'} ✨`, 'success');
        // Refresh any view that could be showing a now-stale (just-healed) entry —
        // not just Home — so the toast's claim matches what's on screen.
        const view = (location.hash.replace(/^#/, '').split('/')[0]) || 'home';
        if (['home', 'day', 'new-entry'].includes(view)) handleRoute();
      }
    }).catch(() => {});
  }
}

// Wait for DOM
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}

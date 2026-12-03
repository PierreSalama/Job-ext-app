// JAT v11 — Workday account prep (3 Dec 2026, Pierre's flow).
//
// Under his standing OK the app hands one Workday job per employer out with
// context.workday = { mode: 'prepare-account', step: 'create' | 'sign-in', tenant, label, email }.
// This module walks the posting to the employer's Create Account page (or Sign In page when the
// account already exists), fills ONLY the email, renames the tab so BotView / Nexus Pulse shows it
// to him, and then watches. He does three clicks from Pulse:
//   1. the password field -> Chrome's own "Use suggested password" (Chrome generates and saves it);
//   2. the "I agree" box;
//   3. Create Account.
// When the page turns into a signed-in application the watcher tells the app, which re-queues
// every held job at that employer.
//
// HARD LIMITS (tested): never types into, focuses or reads a password field; never ticks the terms
// box; never clicks Create Account or Sign In; never reads an email. The only clicks it makes are
// the navigation ones Workday puts in front of that page: Apply, Apply Manually, Create Account LINK.

import { qs, qsa } from './dom.js';

export const TITLE_PREFIX = 'JAT account: ';
export const SESSION_KEY = 'jat11.wdAccount';
const WATCH_MAX_MS = 2 * 3600e3;        // a watcher never outlives two hours (PC-health rule: bounded work)

// NOT 'utilityMenuButton': measured 3 Dec 2026 on a live, signed-OUT bmo.wd3 posting, that menu button is on
// every public page (next to 'utilityButtonSignIn'), so it read the job page as signed in and the prepare
// step quit silently. 'utilityButtonSignIn' on the page means signed out, whatever else is there.
const SIGNED_IN_IDS = ['accountSettingsButton', 'utilityButtonAccountSettings', 'candidateHomeLink', 'signOutLink'];
const SIGNED_OUT_IDS = ['utilityButtonSignIn'];
const SESSION_FORM_IDS = ['formField-firstName', 'legalNameSection_firstName', 'quickApplyTitle', 'applyFlowMyInfoPage', 'contactInformationPage'];
const VERIFY_RX = /\b(verify your (email|account)|verification (email|link|code)|check your (email|inbox)|we('ve| have) sent (you )?an? (email|verification))/i;

function byId(id, root) { return qs(`[data-automation-id="${id}"]`, root); }
function anyId(ids, root) { for (const id of ids) { const el = byId(id, root); if (el) return el; } return null; }
function visible(el) {
  try { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; } catch { return false; }
}

// Where are we? Pure DOM read.
//   create-account . the Create Account form (email + password + verify + terms + Create)
//   sign-in ........ the Sign In form (it carries a "Create Account" link)
//   apply-choice ... Autofill with Resume / Apply Manually
//   job ............ the posting with its Apply button
//   signed-in ...... an application form, or an account menu, with no account form on the page
//   verify ......... Workday says it sent a verification email
//   unknown
export function accountPageState(root = document) {
  const body = (() => { try { const b = root.body || root; return String(b.innerText || b.textContent || ''); } catch { return ''; } })();
  const createForm = byId('createAccountSubmitButton', root) || byId('verifyPassword', root);
  const signInForm = byId('signInSubmitButton', root);
  if (!createForm && !signInForm && VERIFY_RX.test(body)) return 'verify';
  if (createForm) return 'create-account';
  if (signInForm) return 'sign-in';
  const signedOut = !!anyId(SIGNED_OUT_IDS, root);
  if (anyId(SESSION_FORM_IDS, root) || (!signedOut && anyId(SIGNED_IN_IDS, root))) {
    const wall = byId('createAccountLink', root) || byId('signInLink', root) || qs('input[type="password"]', root);
    if (!wall) return 'signed-in';
  }
  if (byId('applyManually', root) || byId('autofillWithResume', root)) return 'apply-choice';
  if (byId('adventureButton', root)) return 'job';
  return 'unknown';
}

// The single navigation click for this state, or null. Never a submit, never a checkbox.
export function navigationTarget(state, step, root = document) {
  if (state === 'job') return byId('adventureButton', root);
  if (state === 'apply-choice') return byId('applyManually', root);
  if (state === 'sign-in' && step !== 'sign-in') return byId('createAccountLink', root);
  if (state === 'create-account' && step === 'sign-in') return byId('signInLink', root);
  return null;
}

// The email input on the account form, never a password field.
export function emailInput(root = document) {
  const el = qs('input[data-automation-id="email"]', root) || qs('[data-automation-id="email"] input', root);
  if (!el) return null;
  const type = String(el.getAttribute('type') || el.type || '').toLowerCase();
  if (type === 'password') return null;
  return el;
}

// Fill the email the React way (native setter + input/change), then blur so Workday validates it.
export function fillEmail(el, email) {
  if (!el || !email) return false;
  if (String(el.type || '').toLowerCase() === 'password') return false;
  try {
    const proto = Object.getPrototypeOf(el);
    const desc = Object.getOwnPropertyDescriptor(proto, 'value') || Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
    if (desc && desc.set) desc.set.call(el, email); else el.value = email;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.dispatchEvent(new Event('blur', { bubbles: true }));
  } catch { return false; }
  return el.value === email;
}

export function markerTitle(label, step) {
  return `${TITLE_PREFIX}${label} - ${step === 'sign-in' ? 'Sign In (Chrome fills the password)' : '3 clicks to create your account'}`;
}

// Keep the tab named for Nexus Pulse while the page waits on him. Workday re-titles on its own
// navigation, so a small observer puts it back. Returns a stop function.
export function holdTitle(doc, title) {
  const put = () => { if (doc.title !== title) doc.title = title; };
  put();
  let mo = null;
  try {
    mo = new MutationObserver(put);
    mo.observe(doc.head || doc.documentElement, { childList: true, subtree: true, characterData: true });
  } catch { mo = null; }
  return () => { try { mo && mo.disconnect(); } catch {} };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Walk to the account page and fill the email. Returns
//   { ok: true, state: 'prepared' }            page ready, email filled, tab renamed
//   { ok: true, state: 'signed-in' }           already signed in: drive the application as usual
//   { ok: false, why }                         could not reach the page
export async function prepareAccountPage(wd, { root = document, log = () => {}, timeoutMs = 45000, clickPause = 1500 } = {}) {
  const step = wd && wd.step === 'sign-in' ? 'sign-in' : 'create';
  const deadline = Date.now() + timeoutMs;
  let clicks = 0;
  while (Date.now() < deadline) {
    const state = accountPageState(root);
    if (state === 'signed-in') return { ok: true, state: 'signed-in' };
    if (state === 'verify') return { ok: true, state: 'verify' };
    const want = step === 'sign-in' ? 'sign-in' : 'create-account';
    if (state === want) {
      const input = emailInput(root);
      if (!input) return { ok: false, why: `${want} page has no email field` };
      if (wd.email && !fillEmail(input, wd.email)) return { ok: false, why: 'the email did not stay in the field' };
      log(`workday: ${want} page ready, email ${wd.email ? 'filled' : 'left for Chrome'}`);
      return { ok: true, state: 'prepared' };
    }
    const target = navigationTarget(state, step, root);
    if (target && visible(target) && clicks < 6) {
      clicks++;
      log(`workday: ${state} -> clicking ${target.getAttribute('data-automation-id')}`);
      try { target.click(); } catch {}
      await sleep(clickPause);
      continue;
    }
    await sleep(700);
  }
  return { ok: false, why: `no ${step === 'sign-in' ? 'Sign In' : 'Create Account'} page within ${Math.round(timeoutMs / 1000)} s (last seen: ${accountPageState(root)})` };
}

// Watch the prepared page until he finishes. send(msg) is the content-script channel to the
// background (api-call). Reports signed-in or verify ONCE, then stops.
export function watchAccountPage(wd, { doc = document, send, intervalMs = 2000, log = () => {}, now = Date.now, startedAt = 0 } = {}) {
  const started = Number(startedAt) || now();
  const stopTitle = holdTitle(doc, markerTitle(wd.label, wd.step));
  try { sessionStorage.setItem(SESSION_KEY, JSON.stringify({ tenant: wd.tenant, label: wd.label, step: wd.step, at: started })); } catch {}
  let done = false;
  const finish = (why) => {
    if (done) return; done = true;
    clearInterval(timer); stopTitle();
    try { sessionStorage.removeItem(SESSION_KEY); } catch {}
    log(`workday: watcher stopped (${why})`);
  };
  const tick = async () => {
    if (done) return;
    if (now() - started > WATCH_MAX_MS) return finish('two hours passed');
    const state = accountPageState(doc);
    if (state === 'signed-in') {
      finish('signed in');
      try { doc.title = `${wd.label} - signed in`; } catch {}
      const ids = qsa('[data-automation-id]', doc).slice(0, 400).map((e) => e.getAttribute('data-automation-id'));
      const evidence = (ids.find((i) => SIGNED_IN_IDS.includes(i) || SESSION_FORM_IDS.includes(i)) || 'session form').slice(0, 80);
      try { await send({ type: 'api-call', method: 'POST', path: `/workday/employers/${wd.tenant}/signed-in`, body: { evidence, requeue: true } }); } catch {}
      try { await send({ type: 'workday-account-finished' }); } catch {}
    } else if (state === 'verify') {
      finish('verification email');
      try { doc.title = `${wd.label} - check your email`; } catch {}
      try { await send({ type: 'api-call', method: 'POST', path: `/workday/employers/${wd.tenant}/verify`, body: {} }); } catch {}
    }
  };
  const timer = setInterval(() => { tick().catch(() => {}); }, intervalMs);
  return { stop: () => finish('stopped'), tick };
}

// After a full page load in the same tab (Workday sometimes reloads on Create Account), the loader
// calls this: carry on watching if a prepare left its note in sessionStorage.
export function resumeIfPending({ send, log } = {}) {
  let note = null;
  try { note = JSON.parse(sessionStorage.getItem(SESSION_KEY) || 'null'); } catch { note = null; }
  if (!note || !note.tenant) return null;
  if (Date.now() - (Number(note.at) || 0) > WATCH_MAX_MS) { try { sessionStorage.removeItem(SESSION_KEY); } catch {} return null; }
  return watchAccountPage({ tenant: note.tenant, label: note.label || note.tenant, step: note.step }, { send, log, startedAt: note.at });
}

// Signed-in employer (mode 'apply'): open the application itself (Apply, then Apply Manually) so
// the walled pack sees the session form and the executor drives it. A sign-in or account page here
// means the session expired: { ok: false, state: 'signed-out' } and the caller reports it.
export async function openSignedInApplication({ root = document, log = () => {}, timeoutMs = 30000, clickPause = 1500 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let clicks = 0;
  while (Date.now() < deadline) {
    const state = accountPageState(root);
    if (state === 'signed-in') return { ok: true, state };
    if (state === 'create-account' || state === 'sign-in') return { ok: false, state: 'signed-out' };
    const target = state === 'job' ? byId('adventureButton', root) : state === 'apply-choice' ? byId('applyManually', root) : null;
    if (target && visible(target) && clicks < 4) {
      clicks++;
      log(`workday: ${state} -> clicking ${target.getAttribute('data-automation-id')}`);
      try { target.click(); } catch {}
      await sleep(clickPause);
      continue;
    }
    await sleep(700);
  }
  return { ok: false, state: accountPageState(root) };
}

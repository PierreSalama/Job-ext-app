'use strict';

// JAT v11 — the Workday employer gate.
//
// Every Workday application needs an account WITH THAT EMPLOYER. Pierre's rules:
//   - passwords and verification codes are his alone: agents never type, generate or store them;
//   - the account is created by HIS click, never by an agent.
//
// 1 Dec 2026: one OK per employer, and he signed in himself. 3 Dec 2026 (coordinator relay of his own
// words, "I click on my icon ... all I gotta do is just click the button"): a STANDING OK. The agent
// now prepares the account for him: it opens the employer's Create Account page in the applier's
// Chrome with only the email filled in, and Nexus Pulse shows him that page. He does three clicks:
//   1. the password field -> Chrome's own "Use suggested password" (Chrome generates and saves it to
//      his Google Password Manager; the agent never sees it);
//   2. the "I agree" box;
//   3. Create Account.
// Then the applier sees the signed-in session and applies to every held job at that employer.
//
//   none ........ nothing yet          -> hold (or prepare-account under the standing OK)
//   approved .... per-employer OK       -> prepare-account
//   prepared .... Create Account page open with the email filled, waiting on his 3 clicks -> hold
//   verify ...... Workday asked for an email code or link -> hold for him, counted
//   signed_in ... session seen          -> apply
//
// State lives in settings (autoApply.workday) so it travels with the person's profile and needs no
// schema change. Every transition is a pure function here, so the rules are tested without a database.

const STATES = ['none', 'approved', 'prepared', 'verify', 'signed_in'];
// A prepared page he never finished goes back to prepare-account after this long (the tab may be gone).
const PREPARED_STALE_HOURS = 24;
// One prepare dispatch per employer at a time: a second Workday job there waits this long for the first.
const PREPARE_INFLIGHT_MINUTES = 30;

function text(v) { return v == null ? '' : String(v).trim(); }
function ms(iso) { const t = Date.parse(text(iso)); return Number.isFinite(t) ? t : 0; }

// The Workday tenant a job URL belongs to: "ledcor" for
// https://ledcor.wd3.myworkdayjobs.com/Ledcor_External/job/..., also the myworkdaysite.com form
// (https://wd3.myworkdaysite.com/recruiting/ledcor/...). '' for anything that is not Workday.
function workdayTenantOf(url) {
  let u;
  try { u = new URL(text(url)); } catch { return ''; }
  const host = u.hostname.toLowerCase();
  let m = host.match(/^([a-z0-9-]+)\.wd\d+\.myworkdayjobs\.com$/);
  if (m) return m[1];
  m = host.match(/^([a-z0-9-]+)\.myworkdayjobs\.com$/);
  if (m && !/^wd\d+$/.test(m[1])) return m[1];
  if (/^wd\d+\.myworkdaysite\.com$/.test(host)) {
    const seg = u.pathname.split('/').filter(Boolean);
    if (seg[0] === 'recruiting' && seg[1]) return seg[1].toLowerCase();
    if (seg[0] && seg[0] !== 'recruiting') return seg[0].toLowerCase();
  }
  return '';
}

function workdayOf(settings) {
  const w = settings && settings.autoApply && settings.autoApply.workday;
  return (w && typeof w === 'object') ? w : {};
}

function employersOf(settings) {
  const e = workdayOf(settings).employers;
  return (e && typeof e === 'object') ? e : {};
}

// Pierre's standing OK for account prep at any Workday employer: { by, at } or null. Without a `by`
// it does not count, so no code path can switch it on silently.
function standingOk(settings) {
  const s = workdayOf(settings).standingOk;
  if (!s || typeof s !== 'object' || !text(s.by)) return null;
  return { by: text(s.by), at: text(s.at) };
}

function employerState(settings, tenant) {
  const rec = employersOf(settings)[text(tenant).toLowerCase()];
  const st = rec && STATES.includes(rec.state) ? rec.state : 'none';
  return { ...(rec || {}), tenant: text(tenant).toLowerCase(), state: st };
}

// What to do with this job now. Non-Workday jobs always get { action: 'none' } so the gate can never
// hold anything else.
//   apply ........... the employer is signed in; dispatch as a normal application
//   prepare-account . dispatch it to the extension to open Create Account and fill the email only
//   hold ............ keep it queued (never skipped: it is a good job waiting on a person)
function decide(job, settings, nowMs = Date.now()) {
  const tenant = workdayTenantOf(job && job.jobUrl);
  if (!tenant) return { action: 'none', tenant: '' };
  const e = employerState(settings, tenant);
  const label = text(e.label) || text(job && job.company) || tenant;
  const standing = standingOk(settings);
  if (e.state === 'signed_in') return { action: 'apply', tenant, label };
  if (e.state === 'verify') {
    return { action: 'hold', tenant, label, reason: `workday-verify: ${label} sent a verification email; Pierre opens it once` };
  }
  if (e.state === 'prepared' && nowMs - ms(e.preparedAt) < PREPARED_STALE_HOURS * 3600e3) {
    return { action: 'hold', tenant, label, reason: `workday-create: ${label} Create Account page is open in Nexus Pulse, waiting on Pierre's 3 clicks` };
  }
  if (e.state === 'approved' || e.state === 'prepared' || standing) {
    if (nowMs - ms(e.prepareDispatchedAt) < PREPARE_INFLIGHT_MINUTES * 60e3) {
      return { action: 'hold', tenant, label, reason: `workday-create: ${label} account page is being prepared by another task` };
    }
    // An account that already exists (his session expired) gets the Sign In page instead, where Chrome fills
    // the password it saved; he clicks Sign In.
    return { action: 'prepare-account', step: e.hasAccount ? 'sign-in' : 'create', tenant, label };
  }
  return { action: 'hold', tenant, label, reason: `workday-account: ${label} needs Pierre's OK for a Workday account before any application` };
}

// Why this job must wait, or null when it may be dispatched (to apply or to prepare the account).
function holdReason(job, settings, nowMs = Date.now()) {
  const d = decide(job, settings, nowMs);
  return d.action === 'hold' ? d.reason : null;
}

function patchFor(t, rec) { return { autoApply: { workday: { employers: { [t]: rec } } } }; }
function validTenant(t) { return /^[a-z0-9-]{2,}$/.test(t); }

// Pierre's standing OK. `by` must name who gave it.
function standingOkPatch(settings, { by = '', at = new Date().toISOString(), on = true } = {}) {
  if (!on) return { ok: true, patch: { autoApply: { workday: { standingOk: null } } } };
  if (!text(by)) return { ok: false, error: 'an OK must say who gave it' };
  const cur = standingOk(settings);
  if (cur) return { ok: true, unchanged: true, patch: null, standingOk: cur };
  const rec = { by: text(by), at };
  return { ok: true, standingOk: rec, patch: { autoApply: { workday: { standingOk: rec } } } };
}

// The settings patch that records Pierre's OK for ONE employer (the 1 Dec per-employer path).
function approvePatch(settings, tenant, { label = '', by = '', at = new Date().toISOString() } = {}) {
  const t = text(tenant).toLowerCase();
  if (!validTenant(t)) return { ok: false, error: 'not a Workday tenant' };
  if (!text(by)) return { ok: false, error: 'an OK must say who gave it' };
  const cur = employerState(settings, t);
  if (cur.state !== 'none') return { ok: true, unchanged: true, patch: null, employer: cur };
  const rec = { state: 'approved', label: text(label) || cur.label || t, approvedAt: at, approvedBy: text(by) };
  return { ok: true, employer: { tenant: t, ...rec }, patch: patchFor(t, rec) };
}

// A prepare-account task is being handed out now: no second one for this employer for a while.
function prepareDispatchPatch(settings, tenant, { at = new Date().toISOString(), label = '' } = {}) {
  const t = text(tenant).toLowerCase();
  if (!validTenant(t)) return { ok: false, error: 'not a Workday tenant' };
  const rec = { ...employersOf(settings)[t], prepareDispatchedAt: at };
  if (!rec.label && text(label)) rec.label = text(label);
  if (!rec.state) rec.state = 'none';
  return { ok: true, patch: patchFor(t, rec) };
}

// The extension opened Create Account and filled ONLY the email. Allowed under the standing OK or a
// per-employer OK. Records the account email for the tracker; the password lives in Chrome, never here.
function preparedPatch(settings, tenant, { email = '', at = new Date().toISOString(), label = '' } = {}) {
  const t = text(tenant).toLowerCase();
  if (!validTenant(t)) return { ok: false, error: 'not a Workday tenant' };
  const cur = employerState(settings, t);
  if (cur.state === 'none' && !standingOk(settings)) return { ok: false, error: `${t} has no OK from Pierre` };
  if (cur.state === 'signed_in') return { ok: true, unchanged: true, patch: null, employer: cur };
  const em = text(email);
  if (em && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(em)) return { ok: false, error: 'not an email address' };
  const rec = {
    ...employersOf(settings)[t],
    state: 'prepared', preparedAt: at, prepareDispatchedAt: null,
    accountEmail: em || text(cur.accountEmail), passwordIn: 'chrome',
  };
  if (!rec.label) rec.label = text(label) || t;
  return { ok: true, employer: { tenant: t, ...rec }, patch: patchFor(t, rec) };
}

// The prepare task failed before the page was ready (no Create Account link, page error): clear the
// in-flight mark so the next job there can try again. Never changes the state itself.
function prepareFailedPatch(settings, tenant, { at = new Date().toISOString(), why = '' } = {}) {
  const t = text(tenant).toLowerCase();
  if (!validTenant(t)) return { ok: false, error: 'not a Workday tenant' };
  const prev = employersOf(settings)[t] || {};
  const rec = { ...prev, state: prev.state || 'none', prepareDispatchedAt: null, prepareFailedAt: at, prepareFailedWhy: text(why).slice(0, 200), prepareFailures: (Number(prev.prepareFailures) || 0) + 1 };
  return { ok: true, patch: patchFor(t, rec) };
}

// Workday asked for an email verification code or link after Create Account: park it for Pierre and
// count it (chunk 4 wires the detection; the rule lives here).
function verifyPatch(settings, tenant, { at = new Date().toISOString() } = {}) {
  const t = text(tenant).toLowerCase();
  if (!validTenant(t)) return { ok: false, error: 'not a Workday tenant' };
  const prev = employersOf(settings)[t] || {};
  if (prev.state === 'signed_in') return { ok: true, unchanged: true, patch: null, employer: employerState(settings, t) };
  const rec = { ...prev, state: 'verify', verifySeenAt: at, verifyCount: (Number(prev.verifyCount) || 0) + 1 };
  return { ok: true, employer: { tenant: t, ...rec }, patch: patchFor(t, rec) };
}

// The applier saw the employer's signed-in account menu. Only an employer Pierre OK'd (per employer
// or standing) can become signed_in: a session seen elsewhere is reported, not acted on.
function signedInPatch(settings, tenant, { at = new Date().toISOString(), evidence = '' } = {}) {
  const t = text(tenant).toLowerCase();
  const cur = employerState(settings, t);
  if (cur.state === 'none' && !standingOk(settings)) return { ok: false, error: `${t} has no OK from Pierre; a signed-in session there is not used` };
  const prev = employersOf(settings)[t] || {};
  const rec = { ...prev, state: 'signed_in', signedInSeenAt: at, signedInEvidence: text(evidence).slice(0, 200), prepareDispatchedAt: null };
  if (prev.state === 'prepared' || prev.state === 'verify') rec.accountCreatedAt = rec.accountCreatedAt || at;
  return { ok: true, employer: { tenant: t, ...rec }, patch: patchFor(t, rec) };
}

// The session expired (the applier met the sign-in page again): back to approved, never to none,
// because Pierre's OK still stands and the account exists.
function signedOutPatch(settings, tenant, { at = new Date().toISOString() } = {}) {
  const t = text(tenant).toLowerCase();
  const cur = employerState(settings, t);
  if (cur.state !== 'signed_in') return { ok: true, unchanged: true, patch: null, employer: cur };
  const rec = { ...employersOf(settings)[t], state: 'approved', signedOutSeenAt: at, hasAccount: true };
  return { ok: true, employer: { tenant: t, ...rec }, patch: patchFor(t, rec) };
}

// ONE card per employer with held work. rows: queued tasks with their job ({job:{jobUrl, company,
// title}}). Employers already signed in produce no card.
function employerCards(rows, settings, nowMs = Date.now()) {
  const standing = !!standingOk(settings);
  const by = new Map();
  for (const t of rows || []) {
    const job = (t && t.job) || {};
    const tenant = workdayTenantOf(job.jobUrl);
    if (!tenant) continue;
    const e = employerState(settings, tenant);
    if (e.state === 'signed_in') continue;
    const c = by.get(tenant) || {
      tenant, label: text(e.label) || text(job.company) || tenant, state: e.state, jobs: 0, examples: [],
      accountEmail: text(e.accountEmail), passwordIn: e.passwordIn === 'chrome' ? 'chrome' : '',
    };
    c.jobs++;
    if (c.examples.length < 3 && job.title) c.examples.push(text(job.title));
    by.set(tenant, c);
  }
  return [...by.values()].map((c) => {
    const e = employerState(settings, c.tenant);
    const preparedLive = c.state === 'prepared' && nowMs - ms(e.preparedAt) < PREPARED_STALE_HOURS * 3600e3;
    let action, prompt;
    if (c.state === 'verify') {
      action = 'verify';
      prompt = `${c.label} sent a verification email${c.accountEmail ? ` to ${c.accountEmail}` : ''}. Open it once; ${c.jobs} job(s) wait on it.`;
    } else if (preparedLive) {
      action = 'finish-account';
      prompt = `Your ${c.label} Create Account page is open in Nexus Pulse. 3 clicks: password field -> Chrome's "Use suggested password", tick "I agree", Create Account. ${c.jobs} job(s) wait on it.`;
    } else if (e.hasAccount && (c.state === 'approved' || c.state === 'prepared')) {
      action = 'sign-in';
      prompt = `Your ${c.label} session expired. Preparing its Sign In page; Chrome fills the saved password. ${c.jobs} job(s) wait on it.`;
    } else if (c.state === 'approved' || c.state === 'prepared' || standing) {
      action = 'create-account';
      prompt = `Preparing your ${c.label} Create Account page (email filled in). ${c.jobs} job(s) wait on it.`;
    } else {
      action = 'ok-account';
      prompt = `OK a Workday account at ${c.label}? ${c.jobs} job(s) wait on it. You create the account and Chrome saves the password.`;
    }
    return { ...c, action, prompt };
  }).sort((a, b) => b.jobs - a.jobs);
}

// The account email for the Create Account page. Pierre's profile keeps it at data.email (the
// profile row is {id, name, data: {...}}); older shapes had it at the top. Never a password.
function profileEmail(profile) {
  const p = profile || {};
  const v = String((p.data && p.data.email) || p.email || '').trim();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) ? v : '';
}

module.exports = {
  profileEmail,
  STATES,
  PREPARED_STALE_HOURS,
  PREPARE_INFLIGHT_MINUTES,
  workdayTenantOf,
  standingOk,
  employerState,
  decide,
  holdReason,
  standingOkPatch,
  approvePatch,
  prepareDispatchPatch,
  preparedPatch,
  prepareFailedPatch,
  verifyPatch,
  signedInPatch,
  signedOutPatch,
  employerCards,
};

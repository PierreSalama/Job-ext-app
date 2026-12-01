'use strict';

// JAT v11 — the Workday employer gate (chunk 2 of the Workday plan).
//
// Every Workday application needs an account WITH THAT EMPLOYER. Pierre's rules (2026-12-01):
//   - no Workday account is created without his OK for that specific employer;
//   - passwords and verification codes are his alone, agents never type or store them;
//   - he signs in once per employer himself, in the applier's own Chrome profile.
// So a Workday job may only be handed to an applier once its employer is SIGNED IN. Until then the
// job stays queued (never skipped: it is a good job waiting on a person) and the app shows ONE card
// per employer, never one per job.
//
//   none ........ no OK yet          -> hold; card "OK a Workday account at <employer>?"
//   approved .... OK, not signed in  -> hold; card "sign in at <employer> once"
//   signed_in ... session seen       -> dispatch
//
// State lives in settings (autoApply.workday.employers, keyed by Workday tenant) so it travels with
// the person's profile and needs no schema change. Every transition is a pure function here, so
// the rules are tested without a database.

const STATES = ['none', 'approved', 'signed_in'];

function text(v) { return v == null ? '' : String(v).trim(); }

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

function employersOf(settings) {
  const e = settings && settings.autoApply && settings.autoApply.workday && settings.autoApply.workday.employers;
  return (e && typeof e === 'object') ? e : {};
}

function employerState(settings, tenant) {
  const rec = employersOf(settings)[text(tenant).toLowerCase()];
  const st = rec && STATES.includes(rec.state) ? rec.state : 'none';
  return { ...(rec || {}), tenant: text(tenant).toLowerCase(), state: st };
}

// Why this job must wait, or null when it may be dispatched. Non-Workday jobs always return null,
// so the gate can never hold anything else.
function holdReason(job, settings) {
  const tenant = workdayTenantOf(job && job.jobUrl);
  if (!tenant) return null;
  const e = employerState(settings, tenant);
  const label = text(e.label) || tenant;
  if (e.state === 'signed_in') return null;
  if (e.state === 'approved') return `workday-signin: ${label} is OK'd but not signed in yet (Pierre signs in once in the applier's Chrome)`;
  return `workday-account: ${label} needs Pierre's OK for a Workday account before any application`;
}

// The settings patch that records Pierre's OK for ONE employer. `by` must name who gave it: the app
// only calls this from his own click, and a missing `by` is refused so no code path can approve
// silently.
function approvePatch(settings, tenant, { label = '', by = '', at = new Date().toISOString() } = {}) {
  const t = text(tenant).toLowerCase();
  if (!/^[a-z0-9-]{2,}$/.test(t)) return { ok: false, error: 'not a Workday tenant' };
  if (!text(by)) return { ok: false, error: 'an OK must say who gave it' };
  const cur = employerState(settings, t);
  if (cur.state === 'signed_in') return { ok: true, unchanged: true, patch: null, employer: cur };
  if (cur.state === 'approved') return { ok: true, unchanged: true, patch: null, employer: cur };
  const rec = { state: 'approved', label: text(label) || cur.label || t, approvedAt: at, approvedBy: text(by) };
  return { ok: true, employer: { tenant: t, ...rec }, patch: { autoApply: { workday: { employers: { [t]: rec } } } } };
}

// The applier saw the employer's signed-in account menu. Only an employer Pierre OK'd can become
// signed_in: a session seen at an employer he never OK'd is reported, not acted on.
function signedInPatch(settings, tenant, { at = new Date().toISOString(), evidence = '' } = {}) {
  const t = text(tenant).toLowerCase();
  const cur = employerState(settings, t);
  if (cur.state === 'none') return { ok: false, error: `${t} has no OK from Pierre; a signed-in session there is not used` };
  const rec = { ...employersOf(settings)[t], state: 'signed_in', signedInSeenAt: at, signedInEvidence: text(evidence).slice(0, 200) };
  return { ok: true, employer: { tenant: t, ...rec }, patch: { autoApply: { workday: { employers: { [t]: rec } } } } };
}

// The session expired (the applier met the sign-in page again): back to approved, never to none,
// because Pierre's OK still stands.
function signedOutPatch(settings, tenant, { at = new Date().toISOString() } = {}) {
  const t = text(tenant).toLowerCase();
  const cur = employerState(settings, t);
  if (cur.state !== 'signed_in') return { ok: true, unchanged: true, patch: null, employer: cur };
  const rec = { ...employersOf(settings)[t], state: 'approved', signedOutSeenAt: at };
  return { ok: true, employer: { tenant: t, ...rec }, patch: { autoApply: { workday: { employers: { [t]: rec } } } } };
}

// ONE card per employer with held work. rows: queued tasks with their job ({job:{jobUrl, company,
// title}}). Employers already signed in produce no card.
function employerCards(rows, settings) {
  const by = new Map();
  for (const t of rows || []) {
    const job = (t && t.job) || {};
    const tenant = workdayTenantOf(job.jobUrl);
    if (!tenant) continue;
    const e = employerState(settings, tenant);
    if (e.state === 'signed_in') continue;
    const c = by.get(tenant) || { tenant, label: text(e.label) || text(job.company) || tenant, state: e.state, jobs: 0, examples: [] };
    c.jobs++;
    if (c.examples.length < 3 && job.title) c.examples.push(text(job.title));
    by.set(tenant, c);
  }
  return [...by.values()].map((c) => ({
    ...c,
    action: c.state === 'none' ? 'ok-account' : 'sign-in',
    prompt: c.state === 'none'
      ? `OK a Workday account at ${c.label}? ${c.jobs} job(s) wait on it. You create the account and type the password yourself.`
      : `Sign in at ${c.label} once in the applier's Chrome. ${c.jobs} job(s) wait on it.`,
  })).sort((a, b) => b.jobs - a.jobs);
}

module.exports = {
  STATES,
  workdayTenantOf,
  employerState,
  holdReason,
  approvePatch,
  signedInPatch,
  signedOutPatch,
  employerCards,
};

// Workday account flow (3 Dec 2026): standing OK, prepare-account dispatch, Pierre's 3 clicks, verify park.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const g = require(path.join(here, '..', 'app', 'src', 'workday-gate.js'));

const LEDCOR = 'https://ledcor.wd3.myworkdayjobs.com/Ledcor_External/job/Whitby-ON/Project-Manager--Infrastructure_R31906';
const LEDCOR2 = 'https://ledcor.wd3.myworkdayjobs.com/Ledcor_External/job/Milton-ON/CM_R31417';
const NOW = Date.parse('2026-12-03T20:00:00Z');
const iso = (offMin) => new Date(NOW + offMin * 60e3).toISOString();

// Deep-merge a settings patch the way db.setSettings does (objects merge, null clears).
function merge(target, patch) {
  const out = JSON.parse(JSON.stringify(target || {}));
  (function m(o, p) {
    for (const [k, v] of Object.entries(p)) {
      if (v && typeof v === 'object' && !Array.isArray(v)) { o[k] = (o[k] && typeof o[k] === 'object') ? o[k] : {}; m(o[k], v); }
      else o[k] = v;
    }
  })(out, patch);
  return out;
}
const standing = () => merge({}, g.standingOkPatch({}, { by: 'Pierre (coordinator relay 2026-12-03)', at: iso(-60) }).patch);

test('standing OK needs a name, and switching it on twice changes nothing', () => {
  assert.equal(g.standingOkPatch({}, {}).ok, false);
  assert.equal(g.standingOk({ autoApply: { workday: { standingOk: { at: 'x' } } } }), null, 'no by = no OK');
  const s = standing();
  assert.equal(g.standingOk(s).by, 'Pierre (coordinator relay 2026-12-03)');
  assert.equal(g.standingOkPatch(s, { by: 'Pierre' }).unchanged, true);
  const off = merge(s, g.standingOkPatch(s, { on: false }).patch);
  assert.equal(g.standingOk(off), null);
});

test('without any OK a Workday job is still held exactly as before', () => {
  const d = g.decide({ jobUrl: LEDCOR }, {}, NOW);
  assert.equal(d.action, 'hold');
  assert.match(d.reason, /^workday-account: ledcor needs Pierre's OK/);
});

test('non-Workday jobs are never touched, with or without the standing OK', () => {
  for (const s of [{}, standing()]) {
    assert.equal(g.decide({ jobUrl: 'https://job-boards.greenhouse.io/okta/jobs/1' }, s, NOW).action, 'none');
    assert.equal(g.holdReason({ jobUrl: 'https://www.indeed.com/viewjob?jk=1' }, s, NOW), null);
  }
});

test('the whole flow: standing OK -> prepare -> held while he clicks -> signed in -> apply', () => {
  let s = standing();
  let d = g.decide({ jobUrl: LEDCOR, company: 'Ledcor' }, s, NOW);
  assert.deepEqual([d.action, d.step, d.tenant, d.label], ['prepare-account', 'create', 'ledcor', 'Ledcor']);
  assert.equal(g.holdReason({ jobUrl: LEDCOR }, s, NOW), null, 'a prepare task is dispatchable');

  // handing out the prepare task holds every other Ledcor job for a while
  s = merge(s, g.prepareDispatchPatch(s, 'ledcor', { at: iso(0), label: 'Ledcor' }).patch);
  d = g.decide({ jobUrl: LEDCOR2 }, s, NOW + 60e3);
  assert.equal(d.action, 'hold');
  assert.match(d.reason, /being prepared by another task/);
  assert.equal(g.decide({ jobUrl: LEDCOR2 }, s, NOW + 31 * 60e3).action, 'prepare-account', 'a lost prepare task frees up after 30 min');

  // the extension filled the email and parked: hold everything for his 3 clicks
  const p = g.preparedPatch(s, 'ledcor', { email: 'pierre@example.com', at: iso(2) });
  assert.equal(p.ok, true);
  s = merge(s, p.patch);
  const e = g.employerState(s, 'ledcor');
  assert.deepEqual([e.state, e.accountEmail, e.passwordIn, e.prepareDispatchedAt], ['prepared', 'pierre@example.com', 'chrome', null]);
  d = g.decide({ jobUrl: LEDCOR2 }, s, NOW + 5 * 60e3);
  assert.equal(d.action, 'hold');
  assert.match(d.reason, /^workday-create: Ledcor Create Account page is open in Nexus Pulse, waiting on Pierre's 3 clicks/);

  // he clicked Create Account; the applier sees the signed-in menu
  s = merge(s, g.signedInPatch(s, 'ledcor', { at: iso(10), evidence: 'accountSettingsButton' }).patch);
  const after = g.employerState(s, 'ledcor');
  assert.equal(after.state, 'signed_in');
  assert.equal(after.accountCreatedAt, iso(10));
  assert.equal(after.accountEmail, 'pierre@example.com', 'the email stays for the tracker');
  assert.equal(g.decide({ jobUrl: LEDCOR2 }, s, NOW + 11 * 60e3).action, 'apply');
});

test('a prepared page he never finished is prepared again after 24 h', () => {
  let s = standing();
  s = merge(s, g.preparedPatch(s, 'ledcor', { email: 'p@example.com', at: iso(0) }).patch);
  assert.equal(g.decide({ jobUrl: LEDCOR }, s, NOW + 23 * 3600e3).action, 'hold');
  assert.equal(g.decide({ jobUrl: LEDCOR }, s, NOW + 25 * 3600e3).action, 'prepare-account');
});

test('a failed prepare clears the in-flight mark and counts, without changing the state', () => {
  let s = standing();
  s = merge(s, g.prepareDispatchPatch(s, 'ledcor', { at: iso(0) }).patch);
  s = merge(s, g.prepareFailedPatch(s, 'ledcor', { at: iso(1), why: 'no Create Account link' }).patch);
  const e = g.employerState(s, 'ledcor');
  assert.deepEqual([e.state, e.prepareDispatchedAt, e.prepareFailures, e.prepareFailedWhy], ['none', null, 1, 'no Create Account link']);
  assert.equal(g.decide({ jobUrl: LEDCOR }, s, NOW + 2 * 60e3).action, 'prepare-account');
});

test('profileEmail reads data.email (Pierre\'s profile shape), then the old top-level email, never junk', () => {
  assert.equal(g.profileEmail({ id: 'p', data: { email: ' pierre@example.com ' } }), 'pierre@example.com');
  assert.equal(g.profileEmail({ email: 'old@example.com' }), 'old@example.com');
  assert.equal(g.profileEmail({ data: { email: 'not-an-email' } }), '');
  assert.equal(g.profileEmail(null), '');
});

test('preparedPatch: refused without an OK, refuses a bad email, and never downgrades signed_in', () => {
  assert.equal(g.preparedPatch({}, 'ledcor', { email: 'p@example.com' }).ok, false);
  assert.equal(g.preparedPatch(standing(), 'ledcor', { email: 'not-an-email' }).ok, false);
  assert.equal(g.preparedPatch(standing(), 'a b', { email: 'p@example.com' }).ok, false);
  const s = merge(standing(), { autoApply: { workday: { employers: { ledcor: { state: 'signed_in' } } } } });
  assert.equal(g.preparedPatch(s, 'ledcor', { email: 'p@example.com' }).unchanged, true);
});

test('a per-employer OK (1 Dec path) also prepares, without the standing OK', () => {
  const s = merge({}, g.approvePatch({}, 'ledcor', { by: 'Pierre', label: 'Ledcor' }).patch);
  assert.equal(g.decide({ jobUrl: LEDCOR }, s, NOW).action, 'prepare-account');
  assert.equal(g.preparedPatch(s, 'ledcor', { email: 'p@example.com' }).ok, true);
  assert.equal(g.decide({ jobUrl: 'https://slihrms.wd3.myworkdayjobs.com/Careers/job/x_R1' }, s, NOW).action, 'hold', 'only that employer');
});

test('the standing OK lets a seen session count; without it a stray session is still refused', () => {
  assert.equal(g.signedInPatch({}, 'slihrms', {}).ok, false);
  assert.equal(g.signedInPatch(standing(), 'slihrms', {}).ok, true);
});

test('verification email: parked for him and counted, cleared by sign-in', () => {
  let s = standing();
  s = merge(s, g.preparedPatch(s, 'ledcor', { email: 'p@example.com', at: iso(0) }).patch);
  s = merge(s, g.verifyPatch(s, 'ledcor', { at: iso(5) }).patch);
  let d = g.decide({ jobUrl: LEDCOR }, s, NOW + 6 * 60e3);
  assert.equal(d.action, 'hold');
  assert.match(d.reason, /^workday-verify:/);
  s = merge(s, g.verifyPatch(s, 'ledcor', { at: iso(6) }).patch);
  assert.equal(g.employerState(s, 'ledcor').verifyCount, 2);
  s = merge(s, g.signedInPatch(s, 'ledcor', { at: iso(20) }).patch);
  assert.equal(g.decide({ jobUrl: LEDCOR }, s, NOW + 21 * 60e3).action, 'apply');
  assert.equal(g.verifyPatch(s, 'ledcor').unchanged, true, 'never downgrades a signed-in employer');
});

test('an expired session asks for the Sign In page, not a second account', () => {
  let s = merge(standing(), { autoApply: { workday: { employers: { ledcor: { state: 'signed_in', accountEmail: 'p@example.com' } } } } });
  s = merge(s, g.signedOutPatch(s, 'ledcor', { at: iso(0) }).patch);
  const d = g.decide({ jobUrl: LEDCOR }, s, NOW);
  assert.deepEqual([d.action, d.step], ['prepare-account', 'sign-in']);
  const [card] = g.employerCards([{ job: { jobUrl: LEDCOR, title: 'PM' } }], s, NOW);
  assert.equal(card.action, 'sign-in');
});

test('cards follow the flow: create-account, finish-account (3 clicks), verify', () => {
  const rows = [
    { job: { jobUrl: LEDCOR, company: 'Ledcor', title: 'PM' } },
    { job: { jobUrl: 'https://slihrms.wd3.myworkdayjobs.com/Careers/job/T/PM_R1', company: 'AtkinsRealis', title: 'PM' } },
    { job: { jobUrl: 'https://gipi.wd3.myworkdayjobs.com/Careers/job/T/PM_R2', company: 'GIPI', title: 'PM' } },
  ];
  let s = standing();
  s = merge(s, g.preparedPatch(s, 'slihrms', { email: 'p@example.com', at: iso(0) }).patch);
  s = merge(s, g.verifyPatch(s, 'gipi', { at: iso(0) }).patch);
  const cards = Object.fromEntries(g.employerCards(rows, s, NOW + 60e3).map((c) => [c.tenant, c]));
  assert.equal(cards.ledcor.action, 'create-account');
  assert.equal(cards.slihrms.action, 'finish-account');
  assert.match(cards.slihrms.prompt, /Use suggested password.*I agree.*Create Account/);
  assert.equal(cards.slihrms.accountEmail, 'p@example.com');
  assert.equal(cards.slihrms.passwordIn, 'chrome');
  assert.equal(cards.gipi.action, 'verify');
});

test('nothing in the gate ever holds a password field', () => {
  let s = standing();
  s = merge(s, g.preparedPatch(s, 'ledcor', { email: 'p@example.com', at: iso(0), password: 'x' }).patch);
  s = merge(s, g.signedInPatch(s, 'ledcor', { at: iso(1), password: 'x' }).patch);
  assert.doesNotMatch(JSON.stringify(s), /password"\s*:/i, 'no "password" key anywhere in stored settings');
});

test('ext-ATS intake keeps Workday postings only when asked (the standing OK), as source workday', () => {
  const extAts = require(path.join(here, '..', 'app', 'src', 'ext-ats.js'));
  const classify = (u) => (/myworkdayjobs/.test(u) ? { ats: 'workday', companyKey: 'acme' } : /greenhouse/.test(u) ? { ats: 'greenhouse', companyKey: 'okta' } : null);
  const recs = [
    { title: 'Developer', directJobUrl: 'https://acme.wd3.myworkdayjobs.com/en-US/External/job/Toronto/Dev_R1', jobUrl: 'https://ca.indeed.com/viewjob?jk=1' },
    { title: 'Engineer', directJobUrl: 'https://job-boards.greenhouse.io/okta/jobs/1', jobUrl: 'https://ca.indeed.com/viewjob?jk=2' },
  ];
  assert.deepEqual(extAts.toAtsJobs(recs, classify).map((j) => j.source), ['greenhouse'], 'default: never Workday');
  const on = extAts.toAtsJobs(recs, classify, { workday: true });
  assert.deepEqual(on.map((j) => j.source), ['workday', 'greenhouse']);
  assert.equal(on[0].jobUrl, recs[0].directJobUrl, 'the Workday posting itself, not the board page');
});

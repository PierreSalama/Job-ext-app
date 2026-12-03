// Workday employer gate (chunk 2): pure rules, no database.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const g = require(path.join(here, '..', 'app', 'src', 'workday-gate.js'));

const LEDCOR = 'https://ledcor.wd3.myworkdayjobs.com/Ledcor_External/job/Whitby-ON/Project-Manager--Infrastructure_R31906';
const withEmployers = (employers) => ({ autoApply: { workday: { employers } } });
const merge = (settings, patch) => {
  const out = JSON.parse(JSON.stringify(settings || {}));
  const e = patch.autoApply.workday.employers;
  out.autoApply = out.autoApply || {}; out.autoApply.workday = out.autoApply.workday || {}; out.autoApply.workday.employers = out.autoApply.workday.employers || {};
  for (const [k, v] of Object.entries(e)) out.autoApply.workday.employers[k] = { ...(out.autoApply.workday.employers[k] || {}), ...v };
  return out;
};

test('workdayTenantOf reads both Workday URL shapes and nothing else', () => {
  assert.equal(g.workdayTenantOf(LEDCOR), 'ledcor');
  assert.equal(g.workdayTenantOf('https://slihrms.wd3.myworkdayjobs.com/en-US/Careers'), 'slihrms');
  assert.equal(g.workdayTenantOf('https://wd3.myworkdaysite.com/recruiting/ledcor/Ledcor_External/job/x'), 'ledcor');
  assert.equal(g.workdayTenantOf('https://job-boards.greenhouse.io/okta/jobs/1'), '');
  assert.equal(g.workdayTenantOf('https://www.linkedin.com/jobs/view/1'), '');
  assert.equal(g.workdayTenantOf('https://evil-myworkdayjobs.com.example/x'), '');
  assert.equal(g.workdayTenantOf('not a url'), '');
  assert.equal(g.workdayTenantOf(''), '');
});

test('holdReason never touches a non-Workday job', () => {
  assert.equal(g.holdReason({ jobUrl: 'https://job-boards.greenhouse.io/okta/jobs/1' }, {}), null);
  assert.equal(g.holdReason({ jobUrl: 'https://www.indeed.com/viewjob?jk=1' }, withEmployers({})), null);
  assert.equal(g.holdReason({}, {}), null);
});

test('a Workday job waits for an OK, then for a sign-in, then goes', () => {
  let s = withEmployers({});
  assert.match(g.holdReason({ jobUrl: LEDCOR }, s), /^workday-account: ledcor needs Pierre's OK/);
  const ok = g.approvePatch(s, 'ledcor', { label: 'Ledcor', by: 'Pierre (coordinator relay 2026-12-01)', at: '2026-12-01T23:00:00Z' });
  assert.equal(ok.ok, true);
  s = merge(s, ok.patch);
  assert.equal(g.employerState(s, 'ledcor').state, 'approved');
  assert.equal(g.holdReason({ jobUrl: LEDCOR }, s), null, '3 Dec: an OK sends one job out to prepare the account');
  assert.equal(g.decide({ jobUrl: LEDCOR }, s).action, 'prepare-account');
  const si = g.signedInPatch(s, 'ledcor', { at: '2026-12-02T10:00:00Z', evidence: 'account menu visible' });
  assert.equal(si.ok, true);
  s = merge(s, si.patch);
  assert.equal(g.holdReason({ jobUrl: LEDCOR }, s), null);
  const e = g.employerState(s, 'ledcor');
  assert.equal(e.approvedBy, 'Pierre (coordinator relay 2026-12-01)', 'the OK is kept through sign-in');
  assert.equal(e.signedInSeenAt, '2026-12-02T10:00:00Z');
});

test('an OK must say who gave it, and must name a real tenant', () => {
  assert.equal(g.approvePatch({}, 'ledcor', { by: '' }).ok, false);
  assert.equal(g.approvePatch({}, 'ledcor', {}).ok, false);
  assert.equal(g.approvePatch({}, '', { by: 'Pierre' }).ok, false);
  assert.equal(g.approvePatch({}, 'a b', { by: 'Pierre' }).ok, false);
});

test('approving one employer never approves another', () => {
  const s = merge(withEmployers({}), g.approvePatch({}, 'ledcor', { by: 'Pierre' }).patch);
  assert.equal(g.employerState(s, 'slihrms').state, 'none');
  assert.match(g.holdReason({ jobUrl: 'https://slihrms.wd3.myworkdayjobs.com/Careers/job/x_R1' }, s), /^workday-account/);
});

test('a session seen at an employer Pierre never OKd is not used', () => {
  const r = g.signedInPatch(withEmployers({}), 'slihrms', {});
  assert.equal(r.ok, false);
  assert.match(r.error, /no OK from Pierre/);
});

test('approving twice changes nothing, and never downgrades a signed-in employer', () => {
  const s = withEmployers({ ledcor: { state: 'signed_in', approvedBy: 'Pierre' } });
  const r = g.approvePatch(s, 'ledcor', { by: 'Pierre' });
  assert.equal(r.unchanged, true);
  assert.equal(r.patch, null);
});

test('an expired session goes back to approved, never to none', () => {
  const s = withEmployers({ ledcor: { state: 'signed_in', approvedBy: 'Pierre' } });
  const r = g.signedOutPatch(s, 'ledcor', { at: '2026-12-03T00:00:00Z' });
  const after = merge(s, r.patch);
  assert.equal(g.employerState(after, 'ledcor').state, 'approved');
  assert.deepEqual([g.decide({ jobUrl: LEDCOR }, after).action, g.decide({ jobUrl: LEDCOR }, after).step], ['prepare-account', 'sign-in']);
  assert.equal(g.signedOutPatch(withEmployers({}), 'ledcor').unchanged, true);
});

test('an unknown stored state reads as none', () => {
  assert.equal(g.employerState(withEmployers({ ledcor: { state: 'hacked' } }), 'ledcor').state, 'none');
});

test('employerCards: one card per employer, never per job, and none once signed in', () => {
  const rows = [
    { job: { jobUrl: LEDCOR, company: 'Ledcor', title: 'Project Manager, Infrastructure' } },
    { job: { jobUrl: 'https://ledcor.wd3.myworkdayjobs.com/Ledcor_External/job/Milton-ON/CM_R31417', company: 'Ledcor', title: 'Construction Manager' } },
    { job: { jobUrl: 'https://slihrms.wd3.myworkdayjobs.com/Careers/job/T/PM_R1', company: 'AtkinsRealis', title: 'Project Manager' } },
    { job: { jobUrl: 'https://gipi.wd3.myworkdayjobs.com/Careers/job/T/PM_R2', company: 'GIPI', title: 'PM' } },
    { job: { jobUrl: 'https://job-boards.greenhouse.io/okta/jobs/1', title: 'not workday' } },
  ];
  const s = withEmployers({ slihrms: { state: 'approved', label: 'AtkinsRealis' }, gipi: { state: 'signed_in' } });
  const cards = g.employerCards(rows, s);
  assert.deepEqual(cards.map((c) => [c.tenant, c.state, c.jobs, c.action]), [
    ['ledcor', 'none', 2, 'ok-account'],
    ['slihrms', 'approved', 1, 'create-account'],
  ]);
  assert.match(cards[0].prompt, /You create the account and Chrome saves the password/);
  assert.deepEqual(cards[0].examples, ['Project Manager, Infrastructure', 'Construction Manager']);
});

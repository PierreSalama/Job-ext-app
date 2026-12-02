// IT AND HYBRID ROLES MUST SHOW THEY REACH 80K (Pierre, 2 Dec 2026).
//
// "You can add IT applying if it again reaches our money target of at least over 80K." Developer
// roles keep the old fail-open floor. IT roles, where a large share is 50-65K help desk work that
// never states its pay, need evidence: posted pay, else pay in the text, else an estimate. With no
// evidence yet the job is HELD (pending), never discarded and never applied to.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const src = (f) => path.join(here, '..', 'app', 'src', f);
const { roleFamily } = require(src('role-family.js'));
const pay = require(src('pay-estimate.js'));
const salary = require(src('salary.js'));
const { jobFit } = require(src('server.js'));

const AA = { salaryFloor: 80000, payCheckFamilies: ['it', 'hybrid'] };

// ---- role family -------------------------------------------------------------------------------

test('IT titles are IT', () => {
  for (const t of [
    'IT Support Specialist', 'Desktop Support Technician Tier 2', 'Systems Administrator',
    'Help Desk Analyst', 'Service Desk Analyst II', 'M365 Administrator', 'Intune Engineer',
    'Azure Administrator', 'Network Administrator', 'IT Analyst', 'Infrastructure Analyst',
    'Windows Systems Engineer', 'Sysadmin (Linux)', 'Technical Support Specialist', 'IT Operations Analyst',
  ]) assert.equal(roleFamily(t), 'it', t);
});

test('developer titles stay dev', () => {
  for (const t of [
    'Software Engineer II', 'Full Stack Developer', 'React Developer', 'Backend Engineer, Payments',
    'Programmer Analyst', 'Web Application Developer', 'Forward Deployed Engineer',
  ]) assert.equal(roleFamily(t), 'dev', t);
});

test('mixed titles are hybrid', () => {
  for (const t of [
    'IT Developer', 'Power Platform Developer', 'Application Support Analyst', 'Systems Analyst',
    'SharePoint Developer', 'Developer, IT Infrastructure Automation', 'IT Programmer Analyst',
  ]) assert.equal(roleFamily(t), 'hybrid', t);
});

test('engineering "systems engineer" and QA automation are NOT IT (seen in his real store)', () => {
  for (const t of ['Junior Mechanical Systems Engineer', 'Electrical Systems Engineer', 'Satellite Flight Software (FSW) Systems Engineer', 'Systems Engineer']) {
    assert.notEqual(roleFamily(t), 'it', t);
  }
  assert.notEqual(roleFamily('Test Automation Specialist'), 'hybrid');
});

test('pay in the TITLE counts, and USD is converted', () => {
  const d = pay.decide({ title: 'Technical Support Engineer, Trilogy (Remote) - $60,000/year USD' }, AA);
  assert.equal(d.basis, 'text');
  assert.equal(d.ok, true, '60K USD is ~87K CAD at the generous rate');
  assert.equal(pay.decide({ title: 'IT Support Technician - $45,000/year' }, AA).ok, false);
});

test('a posted figure over 400K is a misread, not a pass', () => {
  const d = pay.decide({ title: 'Service Desk Analyst', compensation: '{"min":0,"max":1450000,"interval":"yearly"}' }, AA);
  assert.equal(d.pending, true);
});

test('a lowercase "it" is an English word, not IT', () => {
  assert.equal(roleFamily('Make it happen Developer'), 'dev');
  assert.equal(roleFamily('Barista'), 'other');
  assert.equal(roleFamily(''), 'other');
});

// ---- pay written in the posting text ------------------------------------------------------------

test('Ontario-style range in the text is read, judged on its top', () => {
  const r = pay.payFromText('About the role ... Expected salary range: $85,000 - $100,000 per year. Benefits...');
  assert.equal(r.known, true);
  assert.equal(r.max, 100000);
  assert.equal(r.min, 85000);
});

test('hourly pay in the text is annualised', () => {
  const r = pay.payFromText('Pay: $28.50 - $32.00 per hour, full time');
  assert.equal(r.known, true);
  assert.equal(r.max, 32 * 2080);
});

test('k-notation and single figures with a unit', () => {
  assert.equal(pay.payFromText('Compensation: $70K–$78K base').max, 78000);
  assert.equal(pay.payFromText('Hiring rate $62,000 per year').max, 62000);
});

test('money that is not pay is ignored', () => {
  for (const t of [
    'We raised $50,000,000 - $60,000,000 in Series B funding',
    'Signing bonus of $5,000 - $10,000',
    'Annual revenue of $2 to $3 billion',
    'Founded in 2015, 2019 to 2024 growth',
    'Lunch stipend $15 - $20 per day',
  ]) assert.equal(pay.payFromText(t).known, false, t);
});

test('several ranges (by level) -> the highest top', () => {
  const r = pay.payFromText('Salary range: Level 1 $60,000 - $70,000; Level 2 $75,000 - $90,000 annually');
  assert.equal(r.max, 90000);
});

// ---- the decision -------------------------------------------------------------------------------

test('nothing changes when no family is opted in (Dad, and everyone else)', () => {
  const d = pay.decide({ title: 'Help Desk Analyst' }, { salaryFloor: 80000, payCheckFamilies: [] });
  assert.equal(d.ok, true);
  assert.equal(d.basis, 'not checked');
});

test('dev roles keep the old fail-open rule even when IT is opted in', () => {
  assert.equal(pay.decide({ title: 'Software Engineer' }, AA).ok, true);
});

test('posted pay decides first, judged on its top', () => {
  assert.equal(pay.decide({ title: 'IT Analyst', compensation: '{"min":60000,"max":75000,"interval":"yearly"}' }, AA).ok, false);
  assert.equal(pay.decide({ title: 'IT Analyst', salary: { min: 70000, max: 95000, interval: 'yearly' } }, AA).ok, true);
});

test('pay in the text decides when the board gave none', () => {
  const low = pay.decide({ title: 'Desktop Support Tier 2', description: 'Salary: $55,000 - $65,000 per year' }, AA);
  assert.equal(low.ok, false);
  assert.equal(low.basis, 'text');
  assert.match(low.reason, /65,000/);
  assert.equal(pay.decide({ title: 'Systems Administrator', description: 'Pay range $85,000 to $105,000 annually' }, AA).ok, true);
});

test('an estimate decides on its TYPICAL figure, not its top', () => {
  const below = pay.decide({ title: 'Help Desk Analyst', payEstimate: { low: 50000, high: 85000, typical: 62000 } }, AA);
  assert.equal(below.ok, false);
  assert.equal(below.basis, 'estimate');
  assert.match(below.reason, /estimated ~62,000/);
  assert.equal(pay.decide({ title: 'Azure Administrator', payEstimate: { low: 85000, high: 115000, typical: 98000 } }, AA).ok, true);
});

test('no pay anywhere -> PENDING (held), never ok and never a final reject', () => {
  const d = pay.decide({ title: 'IT Support Specialist', description: 'Great team, apply now.' }, AA);
  assert.equal(d.ok, false);
  assert.equal(d.pending, true);
  const f = pay.decide({ title: 'IT Support Specialist', payEstimate: { failed: true } }, AA);
  assert.equal(f.pending, true);
  assert.match(f.reason, /estimate failed/);
});

test('no floor set -> nothing is checked', () => {
  assert.equal(pay.decide({ title: 'Help Desk' }, { salaryFloor: 0, payCheckFamilies: ['it'] }).ok, true);
});

// ---- wired into jobFit --------------------------------------------------------------------------

test('jobFit: IT job with no pay is pending; low estimate is a salary-floor reject; high passes', () => {
  const aa = { ...AA, seniorityMax: 'any', excludeKeywords: [], keywords: ['it support', 'systems administrator'], requireKeywordMatch: true };
  const p = jobFit({ title: 'IT Support Specialist', description: '' }, aa);
  assert.equal(p.ok, false);
  assert.equal(p.pending, true);
  assert.match(p.reason, /^pay check pending/);
  const lo = jobFit({ title: 'IT Support Specialist', payEstimate: { typical: 60000, low: 52000, high: 68000 } }, aa);
  assert.equal(lo.ok, false);
  assert.equal(!!lo.pending, false);
  assert.match(lo.reason, /^below your salary floor/);
  assert.equal(jobFit({ title: 'Systems Administrator', payEstimate: { typical: 90000, low: 80000, high: 100000 } }, aa).ok, true);
});

test('jobFit: the cheap gates still reject first, so no estimate is spent on an excluded title', () => {
  const aa = { ...AA, seniorityMax: 'any', excludeKeywords: ['help desk'], keywords: ['help desk'], requireKeywordMatch: true };
  const r = jobFit({ title: 'Help Desk Analyst' }, aa);
  assert.equal(r.ok, false);
  assert.equal(!!r.pending, false);
  assert.match(r.reason, /excluded keyword/);
});

// ---- salary.js now reads the JobSpy object shape -------------------------------------------------

test('salary floor reads JobSpy salary OBJECTS at ingest (was "[object Object]" = unknown)', () => {
  assert.equal(salary.parseCompensation({ min: 55000, max: 70000, interval: 'yearly' }).known, true);
  assert.equal(salary.meetsFloor({ min: 55000, max: 70000, interval: 'yearly' }, 80000).ok, false);
  assert.equal(salary.meetsFloor({ min: 0, max: 0, interval: null }, 80000).ok, true);
});

// ---- the background estimator ---------------------------------------------------------------------

function fakeDb() {
  const kv = new Map();
  return { kvGet: (k) => kv.get(k) ?? null, kvSet: (k, v) => kv.set(k, v), kv };
}
const tick = () => new Promise((r) => setTimeout(r, 15));

test('estimator: caches a good estimate and calls onDone with it', async () => {
  pay._reset();
  const db = fakeDb();
  let done = null;
  const job = { title: 'IT Analyst', jobUrl: 'https://x.test/1', company: 'Acme', location: 'Toronto, ON' };
  const run = async (p) => {
    assert.equal(p.kind, 'pay-estimate');
    assert.ok(p.schema.required.includes('typical'));
    return { json: { low: 70000, high: 90000, typical: 80000, confidence: 'medium', basis: 'Toronto IT analyst' }, provider: 'claude', model: 'haiku' };
  };
  assert.equal(pay.kick({ db, run, job, onDone: (j) => { done = j; } }), true);
  await tick();
  assert.equal(done.payEstimate.typical, 80000);
  const c = pay.cached(db, job.jobUrl);
  assert.equal(c.typical, 80000);
  assert.equal(c.provider, 'claude');
  assert.equal(pay.kick({ db, run, job }), false, 'a cached posting is not estimated twice');
});

test('estimator: a malformed or silly answer is stored as FAILED, not as an estimate', async () => {
  pay._reset();
  const db = fakeDb();
  let done = false;
  const job = { title: 'IT Analyst', jobUrl: 'https://x.test/2' };
  pay.kick({ db, run: async () => ({ json: { low: 1, high: 2, typical: 3, confidence: 'low', basis: '' } }), job, onDone: () => { done = true; } });
  await tick();
  assert.equal(done, false);
  assert.equal(pay.cached(db, job.jobUrl).failed, true);
  // ...and a provider error is also FAILED, retried only after 6 hours
  pay._reset();
  const db2 = fakeDb();
  pay.kick({ db: db2, run: async () => { throw new Error('All AI providers failed'); }, job });
  await tick();
  const f = pay.cached(db2, job.jobUrl);
  assert.equal(f.failed, true);
  assert.equal(pay.cached(db2, job.jobUrl, Date.now() + 7 * 3600 * 1000), null, 'retry allowed after 6h');
});

test('estimator: at most 2 in flight, duplicates refused', async () => {
  pay._reset();
  const db = fakeDb();
  const gates = [];
  const run = () => new Promise((r) => gates.push(r));
  for (let i = 0; i < 5; i++) pay.kick({ db, run, job: { title: 'IT Analyst', jobUrl: `https://x.test/q${i}` } });
  assert.equal(pay.kick({ db, run, job: { title: 'IT Analyst', jobUrl: 'https://x.test/q1' } }), false);
  await tick();
  assert.deepEqual(pay._state(), { inflight: 2, waiting: 3 });
  for (const g of gates.splice(0)) g({ json: { low: 80000, high: 90000, typical: 85000, confidence: 'low', basis: 'x' } });
  await tick();
  assert.equal(pay._state().inflight, 2);
  pay._reset();
});

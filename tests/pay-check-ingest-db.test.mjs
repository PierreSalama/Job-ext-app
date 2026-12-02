// The IT pay check against a REAL temp database, through the real intake (ingestDiscoveredJobs).
// What must hold: an IT posting with no pay is never stored and never queued until its pay is
// known; once the estimate lands the same posting is run through intake again and queued if it
// clears 80K; developer postings behave exactly as before.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const db = require(path.join(here, '..', 'app', 'src', 'db.js'));
const server = require(path.join(here, '..', 'app', 'src', 'server.js'));
const provider = require(path.join(here, '..', 'app', 'src', 'ai', 'provider.js'));
const pay = require(path.join(here, '..', 'app', 'src', 'pay-estimate.js'));

let dir;
const realRun = provider.run;
test.before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jat-paycheck-'));
  db.open(dir);
  db.patchSettings({
    autoApply: {
      easyApplyOnly: false, salaryFloor: 80000, payCheckFamilies: ['it', 'hybrid'],
      keywords: ['it support', 'systems administrator', 'it analyst', 'software engineer'],
      requireKeywordMatch: true, excludeKeywords: [], seniorityMax: 'any', country: 'Canada',
    },
  });
});
test.after(() => { provider.run = realRun; pay._reset(); try { db.close(); fs.rmSync(dir, { recursive: true, force: true }); } catch {} });

let n = 0;
const job = (title, extra = {}) => ({ title, company: `Co${++n}`, source: 'greenhouse', location: 'Toronto, ON', jobUrl: `https://boards.example/${n}-${Date.now()}`, ...extra });
const queued = (url) => { const j = db.findJobByUrl(url); return j ? db.queueList({}).filter((t) => t.jobId === j.id).length : 0; };
const tick = (ms = 40) => new Promise((r) => setTimeout(r, ms));

test('IT posting with pay >= 80K in the text is stored and queued', () => {
  const jd = job('Systems Administrator', { description: 'Salary range: $88,000 - $104,000 per year.' });
  const r = server.ingestDiscoveredJobs('greenhouse', [jd], { providerName: 'test' });
  assert.equal(r.enqueued, 1);
  assert.equal(queued(jd.jobUrl), 1);
});

test('IT posting whose board pay tops out under 80K is rejected and never stored', () => {
  const jd = job('IT Support Specialist', { salary: { min: 52000, max: 64000, interval: 'yearly' } });
  const r = server.ingestDiscoveredJobs('greenhouse', [jd], { providerName: 'test' });
  assert.equal(r.enqueued, 0);
  assert.equal(r.rejectReasons['below-salary-floor'], 1);
  assert.equal(db.findJobByUrl(jd.jobUrl), null);
});

test('IT posting with a cached estimate decides on it (90K queued, 60K rejected)', () => {
  const hi = job('IT Analyst');
  db.kvSet(pay.KEY(hi.jobUrl), JSON.stringify({ low: 80000, high: 100000, typical: 90000, confidence: 'medium', basis: 't', at: new Date().toISOString() }));
  assert.equal(server.ingestDiscoveredJobs('greenhouse', [hi], { providerName: 'test' }).enqueued, 1);
  const lo = job('IT Analyst');
  db.kvSet(pay.KEY(lo.jobUrl), JSON.stringify({ low: 55000, high: 70000, typical: 61000, confidence: 'medium', basis: 't', at: new Date().toISOString() }));
  const r = server.ingestDiscoveredJobs('greenhouse', [lo], { providerName: 'test' });
  assert.equal(r.enqueued, 0);
  assert.equal(r.rejectReasons['below-salary-floor'], 1);
});

test('IT posting with no pay: held, estimated in the background, then queued by the re-run', async () => {
  pay._reset();
  let calls = 0;
  provider.run = async (p) => { calls++; assert.equal(p.kind, 'pay-estimate'); return { json: { low: 85000, high: 110000, typical: 96000, confidence: 'medium', basis: 'Toronto M365 admin' }, provider: 'test', model: 'fake' }; };
  const jd = job('IT Support Specialist', { description: 'Join our team. Apply today.' });
  const r = server.ingestDiscoveredJobs('greenhouse', [jd], { providerName: 'test' });
  assert.equal(r.enqueued, 0);
  assert.equal(r.rejectReasons['pay-estimate-pending'], 1);
  assert.equal(db.findJobByUrl(jd.jobUrl), null, 'nothing stored while pay is unknown');
  await tick();
  assert.equal(calls, 1);
  assert.equal(pay.cached(db, jd.jobUrl).typical, 96000);
  assert.equal(queued(jd.jobUrl), 1, 'the re-run queued it once the estimate cleared 80K');
});

test('IT posting with no pay and a LOW estimate: estimated, then rejected, never stored', async () => {
  pay._reset();
  provider.run = async () => ({ json: { low: 48000, high: 62000, typical: 55000, confidence: 'medium', basis: 'help desk' }, provider: 'test' });
  const jd = job('IT Support Specialist');
  server.ingestDiscoveredJobs('greenhouse', [jd], { providerName: 'test' });
  await tick();
  assert.equal(pay.cached(db, jd.jobUrl).typical, 55000);
  assert.equal(db.findJobByUrl(jd.jobUrl), null);
});

test('AI down: the estimate is recorded as failed and the posting stays out (asked again after 6h)', async () => {
  pay._reset();
  provider.run = async () => { throw new Error('All AI providers failed: claude(ERR)'); };
  const jd = job('IT Analyst');
  server.ingestDiscoveredJobs('greenhouse', [jd], { providerName: 'test' });
  await tick();
  assert.equal(pay.cached(db, jd.jobUrl).failed, true);
  assert.equal(db.findJobByUrl(jd.jobUrl), null);
  const again = server.ingestDiscoveredJobs('greenhouse', [jd], { providerName: 'test' });
  assert.equal(again.rejectReasons['pay-estimate-pending'], 1);
});

test('DISPATCH: an IT job already queued with no pay is HELD (stays queued), estimated, then dispatched', async () => {
  pay._reset();
  for (const st of ['queued', 'scheduled', 'running']) for (const t of db.queueList({ state: st })) db.queuePatch(t.id, { state: 'skipped', lastError: 'test cleanup' });
  db.patchSettings({ autoApply: {
    enabled: true, runAnytime: true, windowStart: '', windowEnd: '', maxPerDay: 999, maxPerHour: 999, dailyCap: 0,
    minGapMinutes: 0, maxGapMinutes: 0, concurrency: 1, easyApplyOnly: false, safety: { enabled: false },
  } });
  let release;
  provider.run = () => new Promise((r) => { release = () => r({ json: { low: 85000, high: 105000, typical: 94000, confidence: 'medium', basis: 't' }, provider: 'test' }); });
  const url = `https://boards.greenhouse.io/acme/jobs/${Date.now()}`;
  const j = db.upsertJob({ title: 'IT Analyst', company: 'Acme IT', source: 'greenhouse', status: 'started', jobUrl: url, location: 'Toronto, ON' }).job;
  const t = db.queueAdd(j.id, { mode: 'auto' });
  const r1 = await server.queueNext();
  assert.equal(r1.task, null, 'not handed out while pay is unknown');
  assert.equal(db.queueList({}).find((x) => x.id === t.id).state, 'queued', 'held, NOT skipped');
  await tick();
  assert.equal(typeof release, 'function', 'an estimate was started for it');
  release();
  await tick();
  assert.equal(pay.cached(db, url).typical, 94000);
  const r2 = await server.queueNext();
  assert.equal(r2.task && r2.task.id, t.id, 'dispatched once the estimate cleared 80K');
});

test('developer posting with no pay is queued exactly as before (no estimate spent)', async () => {
  pay._reset();
  let calls = 0;
  provider.run = async () => { calls++; return { json: {} }; };
  const jd = job('Software Engineer');
  assert.equal(server.ingestDiscoveredJobs('greenhouse', [jd], { providerName: 'test' }).enqueued, 1);
  await tick();
  assert.equal(calls, 0);
});

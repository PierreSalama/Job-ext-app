// v11.166.0 - external-ATS lane + AI-lane level cap (Pierre's slip, 3 Dec 2026). See app/src/ext-ats.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const ext = require(path.join(here, '..', 'app', 'src', 'ext-ats.js'));
const db = require(path.join(here, '..', 'app', 'src', 'db.js'));
const server = require(path.join(here, '..', 'app', 'src', 'server.js'));
const discovery = require(path.join(here, '..', 'app', 'src', 'discovery', 'index.js'));
const workerSrc = fs.readFileSync(path.join(here, '..', 'app', 'src', 'discovery', 'jobspy_worker.py'), 'utf8');

const NOW = new Date(2026, 11, 3, 10, 0, 0).getTime();   // local 10:00
const cfg = (o = {}) => ext.settingsOf({ discovery: o });

// ---- pure helpers ----
test('settings: on by default, 10 a day, 90 min apart; junk falls back; capped at 50', () => {
  assert.deepEqual(cfg(), { enabled: true, perDay: 10, gapMinutes: 90, boards: ['indeed'] });
  assert.deepEqual(cfg({ externalAtsBoards: ['LinkedIn', 'indeed', 'glassdoor', 'indeed'] }).boards, ['linkedin', 'indeed']);
  assert.deepEqual(cfg({ externalAtsBoards: ['glassdoor'] }).boards, ['indeed'], 'unknown boards fall back to the default');
  assert.equal(cfg({ externalAts: false }).enabled, false);
  assert.equal(cfg({ externalAtsPerDay: 'x' }).perDay, 10);
  assert.equal(cfg({ externalAtsPerDay: 500 }).perDay, 50);
  assert.equal(cfg({ externalAtsPerDay: 0 }).perDay, 0);
  assert.equal(cfg({ externalAtsGapMinutes: -5 }).gapMinutes, 90);
});

test('budget: allows the first search, then holds for the gap, then stops at the daily budget', () => {
  const c = cfg();
  assert.equal(ext.budgetDecision(null, c, NOW).ok, true);
  let st = ext.spend(null, NOW);
  assert.deepEqual(ext.budgetDecision(st, c, NOW + 30 * 60000), { ok: false, reason: 'gap', used: 1 });
  assert.equal(ext.budgetDecision(st, c, NOW + 91 * 60000).ok, true);
  st = { day: ext.dayKey(NOW), used: 10, lastAt: NOW - 5 * 3600e3 };
  assert.deepEqual(ext.budgetDecision(st, c, NOW), { ok: false, reason: 'daily-budget', used: 10 });
  assert.equal(ext.budgetDecision(st, cfg({ externalAts: false }), NOW).reason, 'disabled');
  assert.equal(ext.budgetDecision(null, cfg({ externalAtsPerDay: 0 }), NOW).reason, 'daily-budget');
});

test('budget: a new local day resets the count', () => {
  const st = { day: '2026-12-02', used: 10, lastAt: NOW - 12 * 3600e3 };
  assert.equal(ext.budgetDecision(st, cfg(), NOW).ok, true);
  assert.deepEqual(ext.spend(st, NOW), { day: '2026-12-03', used: 1, lastAt: NOW });
});

test('board: Indeed by default; with LinkedIn opted in it alternates, skipping a board this node does not own', () => {
  assert.equal(ext.pickBoard(0), 'indeed');
  assert.equal(ext.pickBoard(3), 'indeed');
  const both = ['linkedin', 'indeed'];
  assert.equal(ext.pickBoard(0, null, both), 'linkedin');
  assert.equal(ext.pickBoard(1, null, both), 'indeed');
  assert.equal(ext.pickBoard(2, null, both), 'linkedin');
  assert.equal(ext.pickBoard(0, (b) => b !== 'linkedin', both), 'indeed');
  assert.equal(ext.pickBoard(5, () => false, both), null);
});

const classify = (u) => db.classifyAts(u);
const rec = (direct, extra = {}) => ({ title: 'Software Engineer', company: 'Acme', location: 'Toronto, ON', jobUrl: 'https://www.linkedin.com/jobs/view/123', source: 'linkedin', directJobUrl: direct, ...extra });

test('toAtsJobs: keeps only Greenhouse/Lever/Ashby direct URLs, as that ATS, with the ATS URL', () => {
  const out = ext.toAtsJobs([
    rec('https://boards.greenhouse.io/acme/jobs/111'),
    rec('https://jobs.lever.co/acme/2b1c-uuid'),
    rec('https://jobs.ashbyhq.com/acme/9f0e-uuid'),
    rec('https://acme.wd3.myworkdayjobs.com/en-US/External/job/Toronto/SE_R1'),   // Workday: never
    rec('https://careers.acme.com/jobs/77'),                                       // unknown site: never
    rec(null),                                                                     // no direct URL
    rec('not a url'),
  ], classify);
  assert.deepEqual(out.map((j) => j.source), ['greenhouse', 'lever', 'ashby']);
  assert.equal(out[0].jobUrl, 'https://boards.greenhouse.io/acme/jobs/111');
  assert.equal(out[0].boardUrl, 'https://www.linkedin.com/jobs/view/123');
  assert.equal(out[0].discoveryProvider, 'jobspy-ext-ats');
});

test('toAtsJobs: duplicate direct URLs collapse, a classifier error drops the record', () => {
  const u = 'https://boards.greenhouse.io/acme/jobs/111';
  assert.equal(ext.toAtsJobs([rec(u), rec(u)], classify).length, 1);
  assert.deepEqual(ext.toAtsJobs([rec(u)], () => { throw new Error('x'); }), []);
  assert.deepEqual(ext.toAtsJobs(null, classify), []);
});

test('worker: LinkedIn fetches the direct apply URL only when the lane asks for it', () => {
  assert.match(workerSrc, /if request\.get\("fetch_direct"\) and source == "linkedin":\s*\n\s*kwargs\["linkedin_fetch_description"\] = True/);
});

// ---- AI-lane level cap through the real jobFit ----
test('level cap: atsSeniorityMax=mid refuses Senior on Greenhouse/Lever/Ashby only', () => {
  const aa = { seniorityMax: 'senior', atsSeniorityMax: 'mid', excludeKeywords: [] };
  assert.equal(server.jobFit({ title: 'Senior Software Engineer', source: 'greenhouse' }, aa).ok, false);
  assert.match(server.jobFit({ title: 'Sr. Backend Engineer', source: 'ashby' }, aa).reason, /level cap \(mid\)/);
  assert.equal(server.jobFit({ title: 'Senior Software Engineer', source: 'lever' }, aa).ok, false);
  assert.equal(server.jobFit({ title: 'Senior Developer', source: 'app.careerpuck.com', jobUrl: 'https://job-boards.greenhouse.io/x/jobs/1' }, aa).ok, false, 'an ATS URL counts even with an odd source');
  assert.equal(server.jobFit({ title: 'Software Engineer II', source: 'greenhouse' }, aa).ok, true);
  assert.equal(server.jobFit({ title: 'Senior Software Engineer', source: 'linkedin', jobUrl: 'https://www.linkedin.com/jobs/view/1' }, aa).ok, true, 'LinkedIn keeps seniorityMax');
  assert.equal(server.jobFit({ title: 'Senior Software Engineer', source: 'indeed' }, aa).ok, true, 'Indeed keeps seniorityMax');
});

test('level cap: unset, junk or looser atsSeniorityMax never changes anything', () => {
  const t = { title: 'Senior Software Engineer', source: 'greenhouse' };
  assert.equal(server.jobFit(t, { seniorityMax: 'senior', excludeKeywords: [] }).ok, true);
  assert.equal(server.jobFit(t, { seniorityMax: 'senior', atsSeniorityMax: 'bogus', excludeKeywords: [] }).ok, true);
  assert.equal(server.jobFit(t, { seniorityMax: 'mid', atsSeniorityMax: 'any', excludeKeywords: [] }).ok, false, 'cannot loosen');
  assert.equal(server.jobFit({ title: 'Staff Engineer', source: 'greenhouse' }, { seniorityMax: 'any', atsSeniorityMax: 'senior', excludeKeywords: [] }).ok, false);
});

// ---- discovery runTick with a fake JobSpy and the REAL ingest ----
let dir;
function grantSafetyHeadroom() {
  const platforms = {};
  for (const p of ['linkedin', 'indeed', 'glassdoor', 'google', 'zip_recruiter']) {
    platforms[p] = { role: 'primary', searchesPerDay: 100000, searchesPerHour: 100000, minSearchGapMinutes: 0,
      appliesPerDay: 100000, appliesPerHour: 100000, minApplyGapMinutes: 0, quietStart: '00:00', quietEnd: '00:00' };
  }
  db.patchSettings({ autoApply: { safety: { enabled: true, platforms } } });
}
test.before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jat-extats-')); db.open(dir); grantSafetyHeadroom();
  db.patchSettings({ autoApply: {
    enabled: true, easyApplyOnly: true, keywords: ['software engineer'], requireKeywordMatch: true, boards: ['indeed'],
    locations: ['Toronto'], country: 'Canada', seniorityMax: 'senior', atsSeniorityMax: 'mid', excludeKeywords: [],
    discovery: { enabled: true, intervalMinutes: 5, refillBelow: 400, perRunLimit: 10, externalAts: true, externalAtsPerDay: 3, externalAtsGapMinutes: 0, externalAtsBoards: ['linkedin', 'indeed'] },
  } });
});
test.after(() => { try { db.close(); fs.rmSync(dir, { recursive: true, force: true }); } catch {} });

let n = 0;
function fakeJobs() {
  n++;
  return [
    { site: 'linkedin', title: 'Software Engineer', company: 'Gh Co', location: 'Toronto, ON', job_url: `https://www.linkedin.com/jobs/view/5${n}1`, job_url_direct: `https://boards.greenhouse.io/ghco/jobs/${n}001` },
    { site: 'linkedin', title: 'Senior Software Engineer', company: 'Gh Co', location: 'Toronto, ON', job_url: `https://www.linkedin.com/jobs/view/5${n}2`, job_url_direct: `https://boards.greenhouse.io/ghco/jobs/${n}002` },
    { site: 'linkedin', title: 'Software Engineer, Platform', company: 'Lv Co', location: 'Toronto, ON', job_url: `https://www.linkedin.com/jobs/view/5${n}3`, job_url_direct: `https://jobs.lever.co/lvco/${n}aaa-bbb` },
    { site: 'linkedin', title: 'Software Engineer', company: 'Wd Co', location: 'Toronto, ON', job_url: `https://www.linkedin.com/jobs/view/5${n}4`, job_url_direct: `https://wdco.wd3.myworkdayjobs.com/en-US/Ext/job/Toronto/SE_${n}` },
    { site: 'linkedin', title: 'Software Engineer', company: 'Easy Co', location: 'Toronto, ON', job_url: `https://www.linkedin.com/jobs/view/5${n}5` },
  ];
}

test('runTick: the lane searches without the Easy-Apply filter and queues only ATS jobs at the right level', async () => {
  const calls = [];
  const svc = discovery.createDiscoveryService({
    runner: async (args) => { calls.push(args); return { ok: true, jobs: args.fetch_direct ? fakeJobs() : [] }; },
    ingestJobs: (source, jobs, meta) => server.ingestDiscoveredJobs(source, jobs, { providerName: meta?.provider, batchId: meta?.batchId }),
  });
  await svc.runTick();
  const extCall = calls.find((c) => c.fetch_direct);
  assert.ok(extCall, 'the external-ATS search ran');
  assert.equal(extCall.easy_apply, false);
  assert.equal(extCall.source, 'linkedin');
  const jobs = db.listJobs({}).filter((j) => /greenhouse|lever|workday|linkedin/.test(j.jobUrl));
  const urls = jobs.map((j) => j.jobUrl);
  assert.ok(urls.some((u) => /boards\.greenhouse\.io\/ghco\/jobs\/\d+001/.test(u)), 'Greenhouse job queued');
  assert.ok(urls.some((u) => /jobs\.lever\.co\/lvco\//.test(u)), 'Lever job queued');
  assert.ok(!urls.some((u) => /\d+002/.test(u)), 'Senior Greenhouse job refused by the AI-lane level cap');
  assert.ok(!urls.some((u) => /myworkdayjobs/.test(u)), 'never a Workday job');
  assert.ok(!urls.some((u) => /linkedin\.com\/jobs\/view\/5\d5/.test(u)), 'the non-ATS LinkedIn result is not queued by this lane');
  const gh = jobs.find((j) => /ghco/.test(j.jobUrl));
  assert.equal(gh.source, 'greenhouse');
  const queued = db.queueList({ state: 'queued' }).map((t) => t.jobId);
  assert.ok(queued.includes(gh.id), 'the Greenhouse job is in the queue');
});

test('runTick: the next search uses Indeed, and the daily budget stops the fourth', async () => {
  const calls = [];
  const mk = () => discovery.createDiscoveryService({
    runner: async (args) => { calls.push(args); return { ok: true, jobs: [] }; },
    ingestJobs: async () => ({ enqueued: 0, duplicates: 0, rejected: 0 }),
  });
  await mk().runTick();
  assert.equal(calls.filter((c) => c.fetch_direct).length, 1);
  assert.equal(calls.find((c) => c.fetch_direct).source, 'indeed');
  calls.length = 0;
  await mk().runTick();   // third search: back to LinkedIn
  assert.equal(calls.find((c) => c.fetch_direct).source, 'linkedin');
  calls.length = 0;
  await mk().runTick();   // budget is 3 a day in this test and all are spent
  assert.equal(calls.filter((c) => c.fetch_direct).length, 0, 'no fourth external search today');
});

test('runTick: with the default boards the lane only ever searches Indeed', async () => {
  db.patchSettings({ autoApply: { discovery: { externalAtsBoards: [] } } });
  db.kvSet('extAtsBudget', null);
  const calls = [];
  for (let i = 0; i < 3; i++) {
    const svc = discovery.createDiscoveryService({
      runner: async (args) => { calls.push(args); return { ok: true, jobs: [] }; },
      ingestJobs: async () => ({ enqueued: 0, duplicates: 0, rejected: 0 }),
    });
    await svc.runTick();
  }
  const sources = calls.filter((c) => c.fetch_direct).map((c) => c.source);
  assert.deepEqual(sources, ['indeed', 'indeed', 'indeed']);
});

test('runTick: externalAts=false never runs the lane', async () => {
  db.patchSettings({ autoApply: { discovery: { externalAts: false } } });
  db.kvSet('extAtsBudget', null);
  const calls = [];
  const svc = discovery.createDiscoveryService({
    runner: async (args) => { calls.push(args); return { ok: true, jobs: [] }; },
    ingestJobs: async () => ({ enqueued: 0, duplicates: 0, rejected: 0 }),
  });
  await svc.runTick();
  assert.equal(calls.filter((c) => c.fetch_direct).length, 0);
});

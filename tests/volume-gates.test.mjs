// v11.165.0 - three volume fixes (Pierre's slip, 3 Dec 2026). See app/src/volume-gates.js for the live
// numbers behind each rule: Indeed newest first + stale Indeed skipped before a tab opens, JobSpy leaves
// LinkedIn to the browser lane under Easy-Apply-only, and the JobSpy refill gate is per board.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const vg = require(path.join(here, '..', 'app', 'src', 'volume-gates.js'));
const db = require(path.join(here, '..', 'app', 'src', 'db.js'));
const discovery = require(path.join(here, '..', 'app', 'src', 'discovery', 'index.js'));
const serverSrc = fs.readFileSync(path.join(here, '..', 'app', 'src', 'server.js'), 'utf8');

const NOW = Date.parse('2026-12-03T12:00:00Z');
const daysAgo = (d) => new Date(NOW - d * 86400000).toISOString();
const row = (id, source) => ({ id, job: { source } });

test('stale Indeed: over the limit is stale, at or under it is not, other sources never', () => {
  assert.deepEqual(vg.staleIndeed({ source: 'indeed', createdAt: daysAgo(25) }, null, {}, NOW), { age: 25, max: 21 });
  assert.equal(vg.staleIndeed({ source: 'indeed', createdAt: daysAgo(21) }, null, {}, NOW), null);
  assert.equal(vg.staleIndeed({ source: 'indeed', createdAt: daysAgo(3) }, null, {}, NOW), null);
  assert.equal(vg.staleIndeed({ source: 'linkedin', createdAt: daysAgo(90) }, null, {}, NOW), null);
  assert.equal(vg.staleIndeed({ source: 'greenhouse', createdAt: daysAgo(90) }, null, {}, NOW), null);
});

test('stale Indeed: the setting moves the limit, 0 turns it off, junk falls back to 21', () => {
  const j = { source: 'indeed', createdAt: daysAgo(15) };
  assert.deepEqual(vg.staleIndeed(j, null, { indeedMaxAgeDays: 14 }, NOW), { age: 15, max: 14 });
  assert.equal(vg.staleIndeed(j, null, { indeedMaxAgeDays: 0 }, NOW), null);
  assert.equal(vg.staleIndeed({ source: 'indeed', createdAt: daysAgo(90) }, null, { indeedMaxAgeDays: 0 }, NOW), null);
  assert.equal(vg.indeedMaxAgeDays({ indeedMaxAgeDays: 'abc' }), 21);
  assert.equal(vg.indeedMaxAgeDays({}), 21);
  assert.equal(vg.indeedMaxAgeDays(null), 21);
});

test('stale Indeed: unknown age is never stale; the queue row is the fallback stamp', () => {
  assert.equal(vg.staleIndeed({ source: 'indeed' }, {}, {}, NOW), null);
  assert.equal(vg.staleIndeed({ source: 'indeed', createdAt: 'garbage' }, {}, {}, NOW), null);
  assert.deepEqual(vg.staleIndeed({ source: 'indeed' }, { createdAt: daysAgo(30) }, {}, NOW), { age: 30, max: 21 });
});

test('Indeed newest first: Indeed rows reverse among themselves, every other row keeps its slot', () => {
  // The queue list is DESC (newest first) and queueNext walks it from the end (oldest first).
  const q = [row('i3', 'indeed'), row('g1', 'greenhouse'), row('i2', 'indeed'), row('l1', 'linkedin'), row('i1', 'indeed')];
  const out = vg.orderIndeedNewestFirst(q, {});
  assert.deepEqual(out.map((t) => t.id), ['i1', 'g1', 'i2', 'l1', 'i3']);
  // walked from the end, the first Indeed met is now the NEWEST one (i3)
  const walk = out.slice().reverse().filter((t) => t.job.source === 'indeed').map((t) => t.id);
  assert.deepEqual(walk, ['i3', 'i2', 'i1']);
  assert.deepEqual(q.map((t) => t.id), ['i3', 'g1', 'i2', 'l1', 'i1'], 'input is not mutated');
});

test('Indeed newest first: off switch, no Indeed, one Indeed and junk all pass through', () => {
  const q = [row('i2', 'indeed'), row('i1', 'indeed')];
  assert.equal(vg.orderIndeedNewestFirst(q, { indeedNewestFirst: false }), q);
  const g = [row('g1', 'greenhouse'), row('l1', 'linkedin')];
  assert.deepEqual(vg.orderIndeedNewestFirst(g, {}).map((t) => t.id), ['g1', 'l1']);
  assert.deepEqual(vg.orderIndeedNewestFirst([row('i1', 'indeed')], {}).map((t) => t.id), ['i1']);
  assert.deepEqual(vg.orderIndeedNewestFirst([], {}), []);
  assert.equal(vg.orderIndeedNewestFirst(null, {}), null);
  assert.deepEqual(vg.orderIndeedNewestFirst([{ id: 'x' }, row('i1', 'Indeed'), row('i2', 'INDEED')], {}).map((t) => t.id), ['x', 'i2', 'i1']);
});

test('JobSpy boards: LinkedIn dropped only under Easy-Apply-only, and the setting restores it', () => {
  assert.deepEqual(vg.jobspyBoards(['linkedin', 'indeed'], { easyApplyOnly: true }), ['indeed']);
  assert.deepEqual(vg.jobspyBoards(['linkedin'], { easyApplyOnly: true }), []);
  assert.deepEqual(vg.jobspyBoards(['linkedin', 'indeed'], { easyApplyOnly: false }), ['linkedin', 'indeed']);
  assert.deepEqual(vg.jobspyBoards(['linkedin', 'indeed'], { easyApplyOnly: true, jobspyLinkedIn: true }), ['linkedin', 'indeed']);
  assert.deepEqual(vg.jobspyBoards(null, { easyApplyOnly: true }), []);
});

test('per-board room: a full board is left out, the rest stay, junk refillBelow falls back to 3', () => {
  assert.deepEqual(vg.boardsWithRoom(['indeed', 'linkedin'], { indeed: 400, linkedin: 0 }, 400), ['linkedin']);
  assert.deepEqual(vg.boardsWithRoom(['indeed', 'linkedin'], { indeed: 360 }, 400), ['indeed', 'linkedin']);
  assert.deepEqual(vg.boardsWithRoom(['indeed'], { indeed: 3 }, 'x'), []);
  assert.deepEqual(vg.boardsWithRoom(['indeed'], {}, 0), ['indeed']);
});

test('queueNext: newest-first runs before the scan, the stale skip before any candidate is collected', () => {
  const order = serverSrc.indexOf('queued = volumeGates.orderIndeedNewestFirst(queued, s);');
  const loopStart = serverSrc.indexOf('for (let i = queued.length - 1; i >= 0; i--)');
  const stale = serverSrc.indexOf('const staleInd = volumeGates.staleIndeed(j, t, s);');
  const push = serverSrc.indexOf('candidates.push({ t, j, order: i })');
  assert.ok(order > -1 && loopStart > order, 'reorder must happen before the walk');
  assert.ok(stale > loopStart && push > stale, 'stale skip must run before the push');
  assert.ok(serverSrc.includes('lastError: `skipped early: stale Indeed posting'), "uses the 'skipped early:' wording the caps already exclude");
});

// ---- discovery runTick (real db, fake runner) ----
let dir;
function grantSafetyHeadroom() {
  const platforms = {};
  for (const p of ['linkedin', 'indeed', 'glassdoor', 'google', 'zip_recruiter']) {
    platforms[p] = {
      role: 'primary', searchesPerDay: 100000, searchesPerHour: 100000, minSearchGapMinutes: 0,
      appliesPerDay: 100000, appliesPerHour: 100000, minApplyGapMinutes: 0, quietStart: '00:00', quietEnd: '00:00',
    };
  }
  db.patchSettings({ autoApply: { safety: { enabled: true, platforms } } });
}
function clearQueue() { for (const t of db.queueList({})) db.queueDelete(t.id); }
let k = 0;
function queue(source, count) {
  for (let i = 0; i < count; i++) {
    k++;
    const url = source === 'indeed' ? `https://ca.indeed.com/viewjob?jk=vg${k}` : `https://www.linkedin.com/jobs/view/77${k}`;
    const up = db.upsertJob({ source, title: `Dev ${k}`, company: `vgco${k}`, jobUrl: url, status: 'started' });
    db.queueAdd(up.job.id, { mode: 'auto' });
  }
}
function settings(extra = {}) {
  db.patchSettings({ autoApply: {
    enabled: true, easyApplyOnly: true, keywords: ['developer'], boards: ['indeed', 'linkedin'],
    locations: ['Toronto'], country: 'Canada',
    discovery: { enabled: true, intervalMinutes: 5, refillBelow: 3, perRunLimit: 10, perBoardGate: true, jobspyLinkedIn: false, ...extra },
  } });
}
async function tick() {
  const sources = [];
  const svc = discovery.createDiscoveryService({
    runner: async (args) => { sources.push(args.source); return { ok: true, jobs: [] }; },
    ingestJobs: async () => ({ enqueued: 0, duplicates: 0, rejected: 0 }),
  });
  const res = await svc.runTick();
  return { res, sources };
}

test.before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jat-vg-')); db.open(dir); grantSafetyHeadroom(); db.patchSettings({ autoApply: { discovery: { externalAts: false } } }); });   // v11.166.0: the external-ATS lane has its own tests (ext-ats.test.mjs)
test.after(() => { try { db.close(); fs.rmSync(dir, { recursive: true, force: true }); } catch {} });

test('runTick: a full LinkedIn board no longer stops the Indeed search (per-board gate)', async () => {
  clearQueue(); settings({ jobspyLinkedIn: true });
  queue('linkedin', 4);   // 4 >= refillBelow 3: LinkedIn full, Indeed empty
  const { res, sources } = await tick();
  assert.notEqual(res.reason, 'queue-full');
  assert.ok(sources.length > 0 && sources.every((s) => s === 'indeed'), `searched ${sources.join(',')}`);
  clearQueue();
});

test('runTick: every board full is still queue-full, and nothing is searched', async () => {
  clearQueue(); settings({ jobspyLinkedIn: true });
  queue('linkedin', 4); queue('indeed', 4);
  const { res, sources } = await tick();
  assert.equal(res.reason, 'queue-full');
  assert.deepEqual(sources, []);
  clearQueue();
});

test('runTick: under Easy-Apply-only JobSpy never searches LinkedIn', async () => {
  clearQueue(); settings();
  const { sources } = await tick();
  assert.ok(sources.length > 0, 'Indeed was searched');
  assert.ok(!sources.includes('linkedin'), `searched ${sources.join(',')}`);
});

test('runTick: LinkedIn as the only board is left to the browser lane', async () => {
  clearQueue(); settings();
  db.patchSettings({ autoApply: { boards: ['linkedin'] } });
  const { res, sources } = await tick();
  assert.equal(res.reason, 'linkedin-left-to-browser');
  assert.deepEqual(sources, []);
});

test('runTick: perBoardGate=false restores the single whole-queue gate', async () => {
  clearQueue(); settings({ perBoardGate: false, jobspyLinkedIn: true });
  queue('linkedin', 4);
  const { res, sources } = await tick();
  assert.equal(res.reason, 'queue-full');
  assert.deepEqual(sources, []);
  clearQueue();
});

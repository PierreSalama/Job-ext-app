// A wall lift has to turn into applications (Pierre, 2 Dec 2026: "make it where it gets utilized, not where it just
// gets another one right after").
//
// Measured 30 Nov - 2 Dec on his Server-PC: 65 "lifts", 52 Indeed jobs put back, 0 Indeed applications. Three causes,
// each pinned here:
//   1. a job that had EVER run before was failed as "timed out" when its new hand-out was not picked up within 2 min
//      (31 Indeed jobs ended 'failed' with "scheduled (mode=auto)" as their last line, 0 attempts);
//   2. nothing used the fresh clearance: the dispatcher kept its usual order and Indeed searches kept running;
//   3. the executor gave a Cloudflare check 30 s, so the tab was gone before Pierre's click from the viewer arrived.
// And the lift log, so "did it pay off?" is answered from data: applications started and confirmed per lift.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const require = createRequire(import.meta.url);
const db = require(path.join(root, 'app', 'src', 'db.js'));
const server = require(path.join(root, 'app', 'src', 'server.js'));

let dir;
test.before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jat-wallburst-')); db.open(dir); });
test.after(() => { try { db.close(); fs.rmSync(dir, { recursive: true, force: true }); } catch {} });

let n = 0;
function task(jobUrl, { source = 'test', title = 'Software Developer' } = {}) {
  const job = db.upsertJob({ externalId: `wb-${++n}`, company: `Co${n}`, title, status: 'started', jobUrl, source }).job;
  const t = db.queueAdd(job.id, { mode: 'auto', force: true });
  assert.ok(t, `task for ${jobUrl}`);
  return { id: t.id, jobId: job.id };
}
const PILE = 'pile: Cloudflare check — clear it, then press Submit';
const clearBurst = () => db.kvSet('wallBurst', null);

// ---------------------------------------------------------------------------------------------- 1. the stale sweep
test('a job put back after a lift, whose new hand-out never reached the extension, goes back to queued', () => {
  const { id } = task('https://ca.indeed.com/viewjob?jk=hist1');
  // a whole earlier life: dispatched, ran, hit the wall
  db.queuePatch(id, { state: 'scheduled', transcriptAppend: { note: 'scheduled (mode=auto)' } });
  db.queuePatch(id, { state: 'running', transcriptAppend: { note: 'apply tab 1 opened - loading' } });
  db.queuePatch(id, { transcriptAppend: { note: 'executor started in tab 1' } });
  db.queuePatch(id, { state: 'awaiting_review', lastError: PILE });
  db.wallLifted({ site: 'ca.indeed.com', source: 'test' });
  // handed out again; the extension never got to it
  db.queuePatch(id, { state: 'scheduled', transcriptAppend: { note: 'scheduled (mode=auto)' } });
  db.reconcileStaleRunning({ olderThanMinutes: -1, scheduledOlderThanMinutes: -1 });
  const t = db.queueGet(id);
  assert.equal(t.state, 'queued', 'never attempted this time, so not a failure');
  assert.equal(t.attempts, 0);
});

test('a hand-out that did open a tab is still treated as a real attempt', () => {
  const { id } = task('https://ca.indeed.com/viewjob?jk=hist2');
  db.queuePatch(id, { state: 'scheduled', transcriptAppend: { note: 'scheduled (mode=auto)' } });
  db.queuePatch(id, { transcriptAppend: { note: 'apply tab 7 opened - loading' } });
  db.reconcileStaleRunning({ olderThanMinutes: -1, scheduledOlderThanMinutes: -1 });
  assert.equal(db.queueGet(id).state, 'failed', 'a tab was opened for this hand-out: the old timeout rule holds');
});

// ---------------------------------------------------------------------------------------------- 2. the burst
// Since 8 Dec 2026 Indeed is on autoApply.noBurstHosts by default (wall-quiet.test.mjs pins that). These tests pin the
// burst MECHANISM, so they switch the list off.
test('burst mechanism tests run with noBurstHosts switched off', () => {
  db.patchSettings({ autoApply: { noBurstHosts: [] } });
  assert.deepEqual(db.getSettings().autoApply.noBurstHosts, []);
});

test('a lift from BotView opens a burst for that site, logs the lift, and marks the relay as live', () => {
  clearBurst();
  const r = db.wallLifted({ site: 'ca.indeed.com', source: 'botview', waitedS: 95, clicks: 2 });
  assert.equal(r.ok, true);
  assert.match(r.liftId, /^wl_/);
  assert.ok(r.burstUntil && Date.parse(r.burstUntil) > Date.now() + 15 * 60e3, 'about 20 minutes');
  const b = db.wallBurst();
  assert.equal(b.host, 'indeed.com');
  assert.equal(b.liftId, r.liftId);
  assert.equal(db.humanRelayActive(), true);
  const row = db.wallLiftStats({ days: 1 }).find((l) => l.id === r.liftId);
  assert.ok(row, 'the lift is logged');
  assert.equal(row.source, 'botview');
  assert.equal(row.waitedS, 95);
  assert.equal(row.clicks, 2);
});

test('a lift from an unknown caller is logged but opens no burst', () => {
  clearBurst();
  const r = db.wallLifted({ site: 'ca.indeed.com', source: 'script' });
  assert.equal(r.ok, true);
  assert.equal(r.burstUntil, null);
  assert.equal(db.wallBurst(), null);
});

test('the burst lists only that site\'s queued jobs', () => {
  clearBurst();
  const a = task('https://ca.indeed.com/viewjob?jk=b1');
  const b = task('https://www.indeed.com/viewjob?jk=b2');
  const li = task('https://www.linkedin.com/jobs/view/111', { source: 'test' });
  const look = task('https://notindeed.com/job/3');
  db.wallLifted({ site: 'indeed.com', source: 'botview' });
  const wb = db.wallBurstTaskIds();
  assert.ok(wb.ids.has(a.id) && wb.ids.has(b.id), 'both Indeed hosts');
  assert.ok(!wb.ids.has(li.id), 'not LinkedIn');
  assert.ok(!wb.ids.has(look.id), 'notindeed.com is not indeed.com');
});

test('the wall coming back ends the burst and closes the lift\'s window', () => {
  clearBurst();
  const r = db.wallLifted({ site: 'ca.indeed.com', source: 'botview' });
  const up = db.wallUp({ site: 'ca.indeed.com', source: 'botview' });
  assert.equal(up.ok, true);
  assert.equal(up.closedLift, r.liftId);
  assert.equal(up.burstEnded, true);
  assert.equal(db.wallBurst(), null);
  const row = db.wallLiftStats({ days: 1 }).find((l) => l.id === r.liftId);
  assert.ok(row.nextWallAt, 'next wall recorded');
  assert.ok(row.minutesToNextWall !== null && row.minutesToNextWall >= 0);
  assert.equal(db.wallUp({ site: 'local file' }).ok, false, 'a bad site changes nothing');
});

test('dispatch: during a burst the Indeed job goes first, even when an older LinkedIn job waits', async () => {
  clearBurst();
  db.patchSettings({ autoApply: { enabled: true, runAnytime: true, maxPerHour: 999, maxPerDay: 999, minGapMinutes: 0, maxGapMinutes: 0, dailyCap: 0, safety: {} } });
  // empty the queue of earlier fixtures
  for (const t of db.queueList({ state: 'queued' })) db.queuePatch(t.id, { state: 'skipped', lastError: 'test reset' });
  const older = task('https://www.linkedin.com/jobs/view/222', { source: 'test' });
  const ind = task('https://ca.indeed.com/viewjob?jk=first1');
  const before = await server.queueNext(true);
  assert.ok(before.task, 'something dispatches: ' + JSON.stringify({ ...before, context: undefined }).slice(0, 600));
  // put whatever was claimed back so the comparison is fair
  db.queuePatch(before.task.id, { state: 'queued' });
  db.wallLifted({ site: 'ca.indeed.com', source: 'botview' });
  const during = await server.queueNext(true);
  assert.equal(during.task && during.task.id, ind.id, 'the burst site wins');
  db.queuePatch(ind.id, { state: 'skipped', lastError: 'test' });
  clearBurst();
  const after = await server.queueNext(true);
  assert.equal(after.task && after.task.id, older.id, 'no burst: the normal order is back');
});

test('dispatch: the executor is told to hold a Cloudflare check while the relay is live', async () => {
  for (const t of db.queueList({ state: 'queued' })) db.queuePatch(t.id, { state: 'skipped', lastError: 'test reset' });
  task('https://ca.indeed.com/viewjob?jk=hold1');
  db.wallUp({ site: 'ca.indeed.com', source: 'botview' });   // relay seen
  const r = await server.queueNext(true);
  assert.equal(r.context.humanCheckHoldMs, 300000, '5 minutes by default');
  db.queuePatch(r.task.id, { state: 'queued' });
  db.patchSettings({ autoApply: { humanCheckHoldSeconds: 0 } });
  const off = await server.queueNext(true);
  assert.equal(off.context.humanCheckHoldMs, 0, '0 turns it off: the old 30 s probe');
  db.queuePatch(off.task.id, { state: 'queued' });
  db.patchSettings({ autoApply: { humanCheckHoldSeconds: 9999 } });
  const big = await server.queueNext(true);
  assert.equal(big.context.humanCheckHoldMs, 360000, 'never beyond the executor\'s 6-minute wait');
  db.patchSettings({ autoApply: { humanCheckHoldSeconds: 300 } });
  db.kvSet('humanRelaySeenAt', new Date(Date.now() - 8 * 864e5).toISOString());
  db.queuePatch(big.task.id, { state: 'queued' });
  const stale = await server.queueNext(true);
  assert.equal(stale.context.humanCheckHoldMs, 0, 'no BotView for a week: no hold');
});

// ---------------------------------------------------------------------------------------------- 3. the stats
test('stats: applications started and confirmed between the lift and the next wall', async () => {
  clearBurst();
  const a = task('https://ca.indeed.com/viewjob?jk=st1');
  const b = task('https://ca.indeed.com/viewjob?jk=st2');
  const c = task('https://ca.indeed.com/viewjob?jk=st3');
  const r = db.wallLifted({ site: 'ca.indeed.com', source: 'botview' });
  await new Promise((res) => setTimeout(res, 5));
  // a: started and confirmed
  db.queuePatch(a.id, { state: 'running', transcriptAppend: { note: 'executor started in tab 11' } });
  db.queuePatch(a.id, { state: 'done', submissionEvidence: { type: 'verified', reason: 'text-became-success' } });
  db.patchJob(a.jobId, { status: 'submitted' });
  // b: started, parked
  db.queuePatch(b.id, { state: 'running', transcriptAppend: { note: 'executor started in tab 12' } });
  db.queuePatch(b.id, { state: 'parked', lastError: 'needs an answer' });
  // c: never started
  db.wallUp({ site: 'ca.indeed.com', source: 'botview' });
  await new Promise((res) => setTimeout(res, 5));
  // after the wall: started again, must NOT count for this lift
  db.queuePatch(c.id, { state: 'running', transcriptAppend: { note: 'executor started in tab 13' } });
  const row = db.wallLiftStats({ days: 1 }).find((l) => l.id === r.liftId);
  assert.equal(row.attempted, 2, 'a and b started inside the window; c only after the wall');
  assert.equal(row.confirmed, 1, 'only a is a verified submission');
  assert.ok(row.confirmedAnySite >= 1);
});

// ---------------------------------------------------------------------------------------------- wiring
test('wiring: the routes, the discovery pause and the executor hold are in place', () => {
  const srv = fs.readFileSync(path.join(root, 'app', 'src', 'server.js'), 'utf8');
  assert.match(srv, /pathname === '\/auto-apply\/wall-up'/);
  assert.match(srv, /pathname === '\/auto-apply\/wall-lifts'/);
  const disc = fs.readFileSync(path.join(root, 'app', 'src', 'discovery', 'index.js'), 'utf8');
  assert.match(disc, /status: 'skipped', reason: 'wall-burst'/);
  const ex = fs.readFileSync(path.join(root, 'extension', 'content', 'executor.js'), 'utf8');
  assert.match(ex, /const holdMs = Number\(context\?\.humanCheckHoldMs\) \|\| 0;/);
  assert.match(ex, /const PROBE_MS = holdMs > 0 \? Math\.min\(holdMs, HUMAN_WAIT_MS\) : 30000;/);
});

test('wiring: a lift from BotView older than 1.2.0 (no clicks field) opens no burst', () => {
  const srv = fs.readFileSync(path.join(root, 'app', 'src', 'server.js'), 'utf8');
  assert.match(srv, /src === 'botview' && body\.clicks === undefined \? 'botview-1\.1' : src/);
  clearBurst();
  const r = db.wallLifted({ site: 'ca.indeed.com', source: 'botview-1.1' });
  assert.equal(r.burstUntil, null);
  assert.equal(db.wallBurst(), null);
});

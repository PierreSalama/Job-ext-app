// Indeed kept re-raising its bot check on Pierre's lane (8 Dec 2026): about 45 checks in 33 hours against 9 Indeed
// applications. Pinned here:
//   1. a site BotView reported walled goes QUIET: no automatic hand-out, no browser search, no JobSpy search;
//   2. a lift ends the quiet; Indeed opens no burst after a lift (autoApply.noBurstHosts, default indeed.com);
//   3. hand-outs not yet charged count as touches, so two claims 1.3 s apart can no longer both pass the
//      30-minute gap and the 2-per-hour budget (live: claimed 13:23:12.9 and 13:23:14.2, both charged 13:23:25);
//   4. safety.platforms.<p>.browserSearch = false switches the browser search lane off for that platform.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const require = createRequire(import.meta.url);
const wq = require(path.join(root, 'app', 'src', 'wall-quiet.js'));
const db = require(path.join(root, 'app', 'src', 'db.js'));
const server = require(path.join(root, 'app', 'src', 'server.js'));

let dir;
test.before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jat-wallquiet-')); db.open(dir); });
test.after(() => { try { db.close(); fs.rmSync(dir, { recursive: true, force: true }); } catch {} });

let n = 0;
function task(jobUrl, { source = 'indeed', title = 'Software Developer' } = {}) {
  const job = db.upsertJob({ externalId: `wq-${++n}`, company: `Co${n}`, title, status: 'started', jobUrl, source }).job;
  const t = db.queueAdd(job.id, { mode: 'auto', force: true });
  assert.ok(t, `task for ${jobUrl}`);
  return { id: t.id, jobId: job.id };
}
const resetQueue = () => { for (const t of db.queueList({ state: 'queued' })) db.queuePatch(t.id, { state: 'skipped', lastError: 'test reset' }); };
const resetWalls = () => { db.kvSet('wallsUp', null); db.kvSet('wallBurst', null); };
const INDEED = {
  role: 'primary', searchesPerDay: 6, searchesPerHour: 3, minSearchGapMinutes: 0,
  appliesPerDay: 20, appliesPerHour: 2, minApplyGapMinutes: 30, maxGapMinutes: 30,
  quietStart: '', quietEnd: '', jitterPct: 0,
};
const baseSettings = (extra = {}) => db.patchSettings({ autoApply: {
  enabled: true, runAnytime: true, maxPerHour: 999, maxPerDay: 999, minGapMinutes: 0, maxGapMinutes: 0, dailyCap: 0,
  safety: { enabled: true, platforms: { indeed: { ...INDEED } } }, ...extra,
} });

// ------------------------------------------------------------------------------------------------ pure rules
test('familyOf: platform names, hosts and job URLs map to one site family', () => {
  assert.equal(wq.familyOf('indeed'), 'indeed.com');
  assert.equal(wq.familyOf('ca.indeed.com'), 'indeed.com');
  assert.equal(wq.familyOf('https://smartapply.indeed.com/beta/x?y=1'), 'indeed.com');
  assert.equal(wq.familyOf('https://www.linkedin.com/jobs/view/1'), 'linkedin.com');
  assert.equal(wq.familyOf('jobs.example.co.uk'), 'example.co.uk');
  assert.equal(wq.familyOf(''), null);
  assert.equal(wq.familyOf('local file'), null);
});

test('quietFor: quiet for the configured minutes after the last wall-up, then the next run may probe', () => {
  const t0 = Date.parse('2026-12-08T13:25:09Z');
  let m = wq.noteWallUp({}, 'indeed.com', new Date(t0).toISOString());
  const q = wq.quietFor(m, 'https://ca.indeed.com/viewjob?jk=1', { nowMs: t0 + 60e3, quietMinutes: 90 });
  assert.equal(q.quiet, true);
  assert.equal(q.host, 'indeed.com');
  assert.equal(q.until, new Date(t0 + 90 * 60e3).toISOString());
  assert.equal(q.retryAfterMs, 89 * 60e3);
  assert.equal(wq.quietFor(m, 'indeed', { nowMs: t0 + 91 * 60e3, quietMinutes: 90 }).quiet, false, 'quiet ran out');
  assert.equal(wq.quietFor(m, 'linkedin', { nowMs: t0 + 60e3, quietMinutes: 90 }).quiet, false, 'other sites untouched');
  assert.equal(wq.quietFor(m, 'indeed', { nowMs: t0 + 60e3, quietMinutes: 0 }).quiet, false, '0 switches it off');
  // a second wall-up restarts the clock but keeps the first "since"
  m = wq.noteWallUp(m, 'indeed.com', new Date(t0 + 80 * 60e3).toISOString());
  const q2 = wq.quietFor(m, 'indeed', { nowMs: t0 + 100 * 60e3, quietMinutes: 90 });
  assert.equal(q2.quiet, true);
  assert.equal(q2.since, new Date(t0).toISOString());
  assert.equal(m['indeed.com'].ups, 2);
  assert.equal(wq.quietFor(wq.noteWallLift(m, 'indeed.com'), 'indeed', { nowMs: t0 + 100 * 60e3 }).quiet, false, 'a lift ends it');
});

test('quietMinutesFrom: default 90, 0 allowed, junk falls back, capped at a day', () => {
  assert.equal(wq.quietMinutesFrom({}), 90);
  assert.equal(wq.quietMinutesFrom({ wallQuietMinutes: 0 }), 0);
  assert.equal(wq.quietMinutesFrom({ wallQuietMinutes: 'x' }), 90);
  assert.equal(wq.quietMinutesFrom({ wallQuietMinutes: -5 }), 90);
  assert.equal(wq.quietMinutesFrom({ wallQuietMinutes: 99999 }), 1440);
});

test('burstAllowed: Indeed opens no burst by default; the list is a setting', () => {
  assert.equal(wq.burstAllowed({}, 'indeed.com'), false);
  assert.equal(wq.burstAllowed({}, 'ca.indeed.com'), false);
  assert.equal(wq.burstAllowed({}, 'linkedin.com'), true);
  assert.equal(wq.burstAllowed({ noBurstHosts: [] }, 'indeed.com'), true);
  assert.equal(wq.burstAllowed({ noBurstHosts: ['linkedin.com'] }, 'linkedin.com'), false);
});

test('browserSearchAllowed: on unless the platform says browserSearch: false', () => {
  assert.equal(wq.browserSearchAllowed({}, 'indeed'), true);
  assert.equal(wq.browserSearchAllowed({ platforms: { indeed: { role: 'primary' } } }, 'indeed'), true);
  assert.equal(wq.browserSearchAllowed({ platforms: { indeed: { browserSearch: false } } }, 'indeed'), false);
  assert.equal(wq.browserSearchAllowed({ platforms: { indeed: { browserSearch: false } } }, 'linkedin'), true);
});

test('withClaimsInFlight: an uncharged claim counts as an apply touch at its claim time', () => {
  const claimAt = '2026-12-08T13:23:12.878Z';
  const r = wq.withClaimsInFlight({
    counts: { apply: { day: 3, hour: 0 }, search: { day: 1, hour: 1 } }, lastTouchAt: 0, lastApplyAt: 0,
    inflight: { count: 1, lastAt: claimAt },
  });
  assert.deepEqual(r.counts.apply, { day: 4, hour: 1 });
  assert.deepEqual(r.counts.search, { day: 1, hour: 1 }, 'searches untouched');
  assert.equal(r.lastTouchAt, Date.parse(claimAt), 'the floor clock takes the claim');
  assert.equal(r.lastApplyAt, 0, 'the pace clock stays on real applications');
  const none = wq.withClaimsInFlight({ counts: { apply: { day: 1, hour: 1 } }, lastTouchAt: 5, lastApplyAt: 4, inflight: { count: 0 } });
  assert.deepEqual(none, { counts: { apply: { day: 1, hour: 1 } }, lastTouchAt: 5, lastApplyAt: 4 });
});

// ------------------------------------------------------------------------------------------------ db state
test('db: wall-up makes the site quiet, a lift ends it', () => {
  resetWalls();
  assert.equal(db.wallQuiet('indeed').quiet, false);
  db.wallUp({ site: 'ca.indeed.com', source: 'botview' });
  const q = db.wallQuiet('https://ca.indeed.com/viewjob?jk=9');
  assert.equal(q.quiet, true);
  assert.equal(q.host, 'indeed.com');
  assert.equal(db.wallQuiet('linkedin').quiet, false);
  db.wallLifted({ site: 'ca.indeed.com', source: 'botview', clicks: 2 });
  assert.equal(db.wallQuiet('indeed').quiet, false);
});

test('db: autoApply.wallQuietMinutes 0 switches the quiet off', () => {
  resetWalls();
  db.patchSettings({ autoApply: { wallQuietMinutes: 0 } });
  db.wallUp({ site: 'ca.indeed.com', source: 'botview' });
  assert.equal(db.wallQuiet('indeed').quiet, false);
  db.patchSettings({ autoApply: { wallQuietMinutes: 90 } });
  assert.equal(db.wallQuiet('indeed').quiet, true);
});

test('db: an Indeed lift from BotView requeues but opens no burst; a LinkedIn lift still bursts', () => {
  resetWalls();
  db.patchSettings({ autoApply: { noBurstHosts: ['indeed.com'] } });
  const r = db.wallLifted({ site: 'ca.indeed.com', source: 'botview', clicks: 2 });
  assert.equal(r.ok, true);
  assert.equal(r.burstUntil, null, 'no Indeed burst');
  assert.equal(db.wallBurst(), null);
  const li = db.wallLifted({ site: 'www.linkedin.com', source: 'botview', clicks: 1 });
  assert.ok(li.burstUntil, 'LinkedIn is not on the list');
  db.kvSet('wallBurst', null);
});

test('db: the default (no noBurstHosts saved) keeps Indeed out of the burst', () => {
  resetWalls();
  db.patchSettings({ autoApply: { noBurstHosts: null } });
  const r = db.wallLifted({ site: 'ca.indeed.com', source: 'botview', clicks: 2 });
  assert.equal(r.burstUntil, null);
});

test('db: platformClaimsInFlight counts fresh hand-outs that are not yet running', () => {
  resetQueue();
  const a = task('https://ca.indeed.com/viewjob?jk=cf1');
  assert.equal(db.platformClaimsInFlight('indeed').count, 0);
  db.queuePatch(a.id, { state: 'scheduled', transcriptAppend: { note: 'scheduled (mode=auto)' } });
  const c = db.platformClaimsInFlight('indeed');
  assert.equal(c.count, 1);
  assert.ok(c.lastAt);
  assert.equal(db.platformClaimsInFlight('linkedin').count, 0);
  db.queuePatch(a.id, { state: 'running' });
  assert.equal(db.platformClaimsInFlight('indeed').count, 0, 'running is charged through the touch table instead');
  db.queuePatch(a.id, { state: 'skipped', lastError: 'test' });
});

// ------------------------------------------------------------------------------------------------ dispatch
test('dispatch: a quiet Indeed is not handed out automatically; other sites still flow', async () => {
  resetWalls();
  resetQueue();
  baseSettings();
  const ind = task('https://ca.indeed.com/viewjob?jk=q1');
  const other = task('https://boards.greenhouse.io/acme/jobs/1', { source: 'greenhouse' });
  db.wallUp({ site: 'ca.indeed.com', source: 'botview' });
  const r = await server.queueNext(false);
  assert.equal(r.task && r.task.id, other.id, 'the Greenhouse job goes, Indeed waits');
  db.queuePatch(other.id, { state: 'skipped', lastError: 'test' });
  const r2 = await server.queueNext(false);
  assert.equal(r2.task, null);
  assert.equal(r2.reason, 'host-cooldown');
  assert.ok(JSON.stringify(r2.passedOver).includes('wall-quiet'), 'the reason names the quiet');
  // a person pressing "run now" still goes
  const forced = await server.queueNext(true);
  assert.equal(forced.task && forced.task.id, ind.id);
  db.queuePatch(ind.id, { state: 'queued' });
  // and a lift ends the quiet
  db.wallLifted({ site: 'ca.indeed.com', source: 'botview', clicks: 2 });
  const after = await server.queueNext(false);
  assert.equal(after.task && after.task.id, ind.id);
  db.queuePatch(ind.id, { state: 'skipped', lastError: 'test' });
});

test('dispatch: two Indeed jobs, the second hand-out waits for the gap even before the first is charged', async () => {
  resetWalls();
  resetQueue();
  baseSettings();
  const a = task('https://ca.indeed.com/viewjob?jk=race1');
  const b = task('https://ca.indeed.com/viewjob?jk=race2');
  const first = await server.queueNext(false);
  assert.ok(first.task, 'the first Indeed job goes: ' + JSON.stringify({ ...first, context: undefined }).slice(0, 400));
  assert.ok([a.id, b.id].includes(first.task.id));
  assert.equal(db.queueGet(first.task.id).state, 'scheduled', 'claimed, tab not open yet, nothing charged');
  const second = await server.queueNext(false);
  assert.equal(second.task, null, 'no second Indeed hand-out inside the 30-minute gap');
  assert.match(String(second.reason), /^safety-min-gap/);
  // once the first is charged (tab running) the touch table holds the gap the same way
  db.queuePatch(first.task.id, { state: 'running' });
  db.recordPlatformTouch('indeed', 'apply', new Date(), first.task.id);
  const third = await server.queueNext(false);
  assert.equal(third.task, null);
  for (const id of [a.id, b.id]) db.queuePatch(id, { state: 'skipped', lastError: 'test' });
});

// ------------------------------------------------------------------------------------------------ HTTP lanes
function call(port, token, method, p) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers: { 'X-JAT-Token': token } }, (res) => {
      let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => { try { resolve(JSON.parse(d)); } catch { resolve({ raw: d, status: res.statusCode }); } });
    });
    req.on('error', reject);
    req.end();
  });
}

test('search permit and browser fallback: refused while quiet, and refused when browserSearch is off', async (t) => {
  resetWalls();
  baseSettings();
  const srv = await server.startServer(0, { userDataDir: dir });
  t.after(() => server.stopServer());
  const port = srv.address().port;
  assert.ok(port, 'server listening');
  const token = server.getToken();

  const open = await call(port, token, 'GET', '/auto-apply/search-permit?source=indeed');
  assert.equal(open.allowed, true, 'no wall, browser search on: allowed ' + JSON.stringify(open));

  db.wallUp({ site: 'ca.indeed.com', source: 'botview' });
  const quiet = await call(port, token, 'GET', '/auto-apply/search-permit?source=indeed');
  assert.equal(quiet.allowed, false);
  assert.equal(quiet.reason, 'wall-quiet');
  assert.ok(quiet.retryAfterMs > 80 * 60e3);
  const before = db.platformTouchCounts('indeed').search.day;
  await call(port, token, 'GET', '/auto-apply/search-permit?source=indeed');
  assert.equal(db.platformTouchCounts('indeed').search.day, before, 'a refused permit spends nothing');

  // a queued browser fallback for Indeed is held while quiet
  const batch = db.discoveryBatchStart({ provider: 'jobspy', source: 'indeed', keyword: 'developer', location: 'Toronto' });
  db.discoveryFallbackQueue({ batchId: batch.id, source: 'indeed', keyword: 'developer', location: 'Toronto', reason: 'test' });
  const held = await call(port, token, 'GET', '/auto-apply/discovery-fallback/next');
  assert.equal(held.request, null);
  assert.equal(held.deferred.reason, 'wall-quiet');

  // browser search off: permit refused and the fallback is retired, quiet or not
  db.kvSet('wallsUp', null);
  db.patchSettings({ autoApply: { safety: { platforms: { indeed: { browserSearch: false } } } } });
  assert.equal(db.getSettings().autoApply.safety.platforms.indeed.browserSearch, false, 'the setting is kept');
  assert.equal(db.getSettings().autoApply.safety.platforms.indeed.appliesPerDay, 20, 'the rest of the platform is kept');
  const off = await call(port, token, 'GET', '/auto-apply/search-permit?source=indeed');
  assert.equal(off.allowed, false);
  assert.equal(off.reason, 'browser-search-off');
  const batch2 = db.discoveryBatchStart({ provider: 'jobspy', source: 'indeed', keyword: 'analyst', location: 'Toronto' });
  db.discoveryFallbackQueue({ batchId: batch2.id, source: 'indeed', keyword: 'analyst', location: 'Toronto', reason: 'test' });
  const retired = await call(port, token, 'GET', '/auto-apply/discovery-fallback/next');
  assert.equal(retired.request, null);
  assert.equal(retired.deferred.reason, 'browser-search-off');
  const again = await call(port, token, 'GET', '/auto-apply/discovery-fallback/next');
  assert.equal(again.request, null, 'nothing left: it was retired, not just held');
  // LinkedIn's browser lane is not affected by Indeed's switch
  db.patchSettings({ autoApply: { safety: { platforms: { linkedin: { role: 'primary', searchesPerDay: 5, searchesPerHour: 5, minSearchGapMinutes: 0, quietStart: '', quietEnd: '' } } } } });
  const li = await call(port, token, 'GET', '/auto-apply/search-permit?source=linkedin');
  assert.equal(li.allowed, true, JSON.stringify(li));
  db.patchSettings({ autoApply: { safety: { platforms: { indeed: { browserSearch: true } } } } });
});

// ------------------------------------------------------------------------------------------------ wiring
test('wiring: JobSpy skips a quiet site and no browser fallback is queued where the lane is off', () => {
  const disc = fs.readFileSync(path.join(root, 'app', 'src', 'discovery', 'index.js'), 'utf8');
  assert.match(disc, /status: 'skipped', reason: 'wall-quiet'/);
  assert.match(disc, /&& wallQuietLib\.browserSearchAllowed\(aaNow\.safety, source\)\)/);
  assert.match(disc, /FALLBACK_STATUSES\.has\(status\) && browserOk &&/);
  const srv = fs.readFileSync(path.join(root, 'app', 'src', 'server.js'), 'utf8');
  assert.match(srv, /db\.platformClaimsInFlight\(platform\)/);
  assert.match(srv, /reason: 'browser-search-off'/);
});

// An unanswered bot check is not retried every 30 minutes, and two lanes on one IP do not hit the same site at once.
//
// Pierre's slip, 7 Dec 2026: Dad's applier met the SAME unpassed Indeed check 47 times in a day. The extension's breaker
// let go after ~30 min, the next job opened the check again, waited ~12 min, timed out, and the breaker re-armed, all
// night, with nobody there to tick it. His laptop also shares Pierre's home IP. What this file pins:
//   - each wall-up with no lift in between holds that site longer: 0, 60, 120, 240, then 360 minutes;
//   - a wall-up seen twice within 10 minutes is the same check and does not count again;
//   - a real lift clears the hold at once;
//   - the dispatcher passes over held-site jobs (and still hands out other sites); force (manual "run now") is not held;
//   - the shared lock: a fresh peer lease (peer applying in the last 25 min, or walled) holds this lane's jobs on that
//     site; a stale lease (relay died) or none at all changes nothing.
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
test.before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jat-wallbackoff-'));
  db.open(dir);
  db.patchSettings({ autoApply: { enabled: true, runAnytime: true, maxPerHour: 999, maxPerDay: 999, minGapMinutes: 0, maxGapMinutes: 0, dailyCap: 0, safety: {} } });
});
test.after(() => { try { db.close(); fs.rmSync(dir, { recursive: true, force: true }); } catch {} });

let n = 0;
function task(jobUrl) {
  const job = db.upsertJob({ externalId: `bo-${++n}`, company: `Co${n}`, title: 'Software Developer', status: 'started', jobUrl, source: 'test' }).job;
  const t = db.queueAdd(job.id, { mode: 'auto', force: true });
  assert.ok(t, `task for ${jobUrl}`);
  return t.id;
}
const reset = () => {
  db.kvSet('wallStreak', null); db.kvSet('peerLease', null); db.kvSet('wallBurst', null);
  for (const t of db.queueList({ state: 'queued' })) db.queuePatch(t.id, { state: 'skipped', lastError: 'test reset' });
};
const MIN = 60e3;
const { mock } = test;
function at(ms, fn) { mock.timers.enable({ apis: ['Date'], now: ms }); try { return fn(); } finally { mock.timers.reset(); } }

test('steps: 0, 60, 120, 240, then 360 minutes', () => {
  assert.deepEqual([1, 2, 3, 4, 5, 9].map(db.wallBackoffMinutes), [0, 60, 120, 240, 360, 360]);
});

test('each unanswered wall-up holds the site longer; the first holds nothing extra', () => {
  reset();
  const t0 = Date.now();
  const r1 = at(t0, () => db.wallUp({ site: 'ca.indeed.com', source: 'botview' }));
  assert.equal(r1.streak, 1); assert.equal(r1.backoffUntil, null);
  assert.equal(db.wallHolds(t0).size, 0);
  const r2 = at(t0 + 30 * MIN, () => db.wallUp({ site: 'ca.indeed.com', source: 'botview' }));
  assert.equal(r2.streak, 2);
  assert.equal(Date.parse(r2.backoffUntil), t0 + 90 * MIN, '60 min after the 2nd wall');
  const r3 = at(t0 + 100 * MIN, () => db.wallUp({ site: 'indeed.com', source: 'botview' }));
  assert.equal(r3.streak, 3);
  assert.equal(Date.parse(r3.backoffUntil), t0 + 220 * MIN, '120 min after the 3rd');
  assert.ok(db.wallHolds(t0 + 200 * MIN).has('indeed.com'));
  assert.ok(!db.wallHolds(t0 + 221 * MIN).has('indeed.com'), 'the hold ends on time');
});

test('the same check seen twice within 10 minutes counts once', () => {
  reset();
  const t0 = Date.now();
  at(t0, () => db.wallUp({ site: 'ca.indeed.com' }));
  const b = at(t0 + 4 * MIN, () => db.wallUp({ site: 'ca.indeed.com' }));
  assert.equal(b.streak, 1, 'a re-detect is not a new check');
  const c = at(t0 + 40 * MIN, () => db.wallUp({ site: 'ca.indeed.com' }));
  assert.equal(c.streak, 2);
});

test('a real lift clears the hold at once', () => {
  reset();
  db.wallUp({ site: 'ca.indeed.com' });
  at(Date.now() + 30 * MIN, () => db.wallUp({ site: 'ca.indeed.com' }));
  assert.equal(db.wallHolds(Date.now() + 31 * MIN).size, 1);
  db.wallLifted({ site: 'ca.indeed.com', source: 'botview', clicks: 1 });
  assert.equal(db.wallHolds().size, 0);
  assert.equal(db.wallUp({ site: 'ca.indeed.com' }).streak, 1, 'counting starts over after a lift');
});

test('other sites are never held by an Indeed streak', () => {
  reset();
  db.wallUp({ site: 'ca.indeed.com' });
  at(Date.now() + 30 * MIN, () => db.wallUp({ site: 'ca.indeed.com' }));
  const h = db.wallHolds(Date.now() + 31 * MIN);
  assert.deepEqual([...h.keys()], ['indeed.com']);
});

test('dispatch: a held site is passed over, another site still goes; force is not held', async () => {
  reset();
  const ind = task('https://ca.indeed.com/viewjob?jk=held1');
  const other = task('https://jobs.lever.co/acme/123');
  db.kvSet('wallStreak', { 'indeed.com': { host: 'indeed.com', count: 3, until: new Date(Date.now() + 60 * MIN).toISOString() } });
  const r = await server.queueNext(false);
  assert.equal(r.task && r.task.id, other, 'the other site is handed out');
  db.queuePatch(other, { state: 'skipped', lastError: 'test' });
  const r2 = await server.queueNext(false);
  assert.equal(r2.task, null, 'only the held Indeed job is left: nothing goes');
  assert.equal(r2.reason, 'host-cooldown');
  assert.ok(JSON.stringify(r2.passedOver || {}).includes('wall-backoff'), 'the pass-over says why: ' + JSON.stringify(r2.passedOver).slice(0, 300));
  const f = await server.queueNext(true);
  assert.equal(f.task && f.task.id, ind, 'a manual run now is not held');
});

test('shared lock: a fresh peer lease holds this lane on that site; stale or none does not', async () => {
  reset();
  const ind = task('https://ca.indeed.com/viewjob?jk=peer1');
  assert.equal(db.peerLeaseHold('indeed.com'), null, 'no lease: no hold');
  const set = db.peerLeaseSet({ host: 'ca.indeed.com', lastStartAt: new Date(Date.now() - 5 * MIN).toISOString(), walled: false, from: 'server-pc' });
  assert.equal(set.ok, true); assert.equal(set.host, 'indeed.com');
  const h = db.peerLeaseHold('indeed.com');
  assert.equal(h.why, 'peer-active');
  assert.ok(Math.abs(Date.parse(h.until) - (Date.now() + 20 * MIN)) < 5000, 'held until 25 min after the peer started');
  const r = await server.queueNext(false);
  assert.equal(r.task, null);
  assert.ok(JSON.stringify(r.passedOver || {}).includes('peer-lock'));
  // the peer started long ago and is not walled: free
  db.peerLeaseSet({ host: 'indeed.com', lastStartAt: new Date(Date.now() - 40 * MIN).toISOString(), walled: false });
  assert.equal(db.peerLeaseHold('indeed.com'), null);
  const r2 = await server.queueNext(false);
  assert.equal(r2.task && r2.task.id, ind, 'peer idle: this lane may go');
  db.queuePatch(ind, { state: 'queued' });
  // the peer is walled: hold
  db.peerLeaseSet({ host: 'indeed.com', lastStartAt: null, walled: true });
  assert.equal(db.peerLeaseHold('indeed.com').why, 'peer-walled');
  // the relay died: the lease is 11 minutes old -> ignored
  assert.equal(db.peerLeaseHold('indeed.com', { nowMs: Date.now() + 11 * MIN }), null);
  // a bad host is refused and changes nothing
  assert.equal(db.peerLeaseSet({ host: 'local file' }).ok, false);
});

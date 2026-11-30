// A bot check answered by a human puts that site's held jobs straight back to work.
//
// Pierre, 30 Nov 2026: Indeed's "Verify you are human" page stopped 46 of his jobs (awaiting_review, "pile: Cloudflare
// check") and the extension's breaker deferred more. He now ticks the box himself from the Nexus Pulse bot-check viewer;
// BotView sees the page turn into the real one and posts /auto-apply/wall-lifted. What this file pins:
//   - the Cloudflare-pile rows on THAT host family go back to 'queued', due now, with no attempt charged;
//   - breaker-deferred queued rows on that host are pulled forward to now;
//   - other hosts, other piles, and the AI-lane ATS holds (greenhouse / lever / ashby) are never touched;
//   - a bad site name changes nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const db = require(path.join(root, 'app/src/db.js'));

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jat-walllifted-'));
db.open(dir);
process.on('exit', () => {
  try { db.close(); } catch { /* already closed */ }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
});

const DAY = 864e5;
const PILE = 'pile: Cloudflare check — clear it, then press Submit';
let n = 0;
function task(jobUrl) {
  const job = db.upsertJob({ company: `Co${++n}`, title: 'Software Developer', status: 'started', jobUrl, source: 'test' }).job;
  const t = db.queueAdd(job.id, { mode: 'auto', force: true });
  assert.ok(t, `task for ${jobUrl}`);
  return t.id;
}
function piled(jobUrl, err = PILE) {
  const id = task(jobUrl);
  db.queuePatch(id, { state: 'awaiting_review', lastError: err, attemptsDelta: 1 });
  const t = db.queueGet(id);
  assert.equal(t.state, 'awaiting_review', 'fixture: piled');
  return id;
}
function deferred(jobUrl, days = 1) {
  const id = task(jobUrl);
  db.queuePatch(id, { scheduledAt: new Date(Date.now() + days * DAY).toISOString() });
  return id;
}
const due = (t) => !t.scheduledAt || Date.parse(t.scheduledAt) <= Date.now() + 1000;

test('host family: subdomains and www fold to the site; garbage is refused', () => {
  assert.equal(db.wallHostFamily('ca.indeed.com'), 'indeed.com');
  assert.equal(db.wallHostFamily('https://www.indeed.com/viewjob?jk=1'), 'indeed.com');
  assert.equal(db.wallHostFamily('uk.indeed.co.uk'), 'indeed.co.uk');
  assert.equal(db.wallHostFamily(''), null);
  assert.equal(db.wallHostFamily('local file'), null);
  assert.equal(db.wallHostFamily("x' OR 1=1 --"), null);
});

test('the Cloudflare pile on that host goes back in the queue, due now, no attempt charged', () => {
  const a = piled('https://ca.indeed.com/viewjob?jk=a1');
  const b = piled('https://www.indeed.com/viewjob?jk=b2');
  const before = db.queueGet(a).attempts;
  const r = db.wallLifted({ site: 'ca.indeed.com' });
  assert.equal(r.ok, true);
  assert.equal(r.host, 'indeed.com');
  assert.ok(r.requeued >= 2, `requeued ${r.requeued}`);
  for (const id of [a, b]) {
    const t = db.queueGet(id);
    assert.equal(t.state, 'queued');
    assert.ok(due(t), 'due now');
    assert.match(t.lastError || '', /wall lifted/);
  }
  assert.equal(db.queueGet(a).attempts, before, 'no attempt charged');
});

test('breaker-deferred rows on that host are pulled forward', () => {
  const id = deferred('https://ca.indeed.com/viewjob?jk=c3');
  assert.ok(!due(db.queueGet(id)), 'fixture: deferred');
  const r = db.wallLifted({ site: 'indeed.com' });
  assert.ok(r.pulledForward >= 1);
  const t = db.queueGet(id);
  assert.equal(t.state, 'queued');
  assert.ok(due(t));
});

test('other hosts, other piles and the AI-lane ATS holds are left alone', () => {
  const otherHost = piled('https://www.glassdoor.ca/job-listing/x');
  const otherPile = piled('https://ca.indeed.com/viewjob?jk=d4', 'pile: needs your answer — salary');
  const lookalike = piled('https://notindeed.com/job/1');
  const ats = deferred('https://job-boards.greenhouse.io/indeed/jobs/9?src=indeed.com', 30);
  const otherDeferred = deferred('https://www.glassdoor.ca/job-listing/y');
  db.wallLifted({ site: 'ca.indeed.com' });
  assert.equal(db.queueGet(otherHost).state, 'awaiting_review');
  assert.equal(db.queueGet(otherPile).state, 'awaiting_review');
  assert.equal(db.queueGet(lookalike).state, 'awaiting_review', 'notindeed.com is not indeed.com');
  assert.ok(!due(db.queueGet(ats)), 'the 30-day AI-lane hold stays');
  assert.ok(!due(db.queueGet(otherDeferred)), 'another host stays deferred');
});

test('a bad site changes nothing', () => {
  const id = piled('https://ca.indeed.com/viewjob?jk=e5');
  const r = db.wallLifted({ site: 'local file' });
  assert.equal(r.ok, false);
  assert.equal(db.queueGet(id).state, 'awaiting_review');
});

// ---------------------------------------------------------------------------
// the 24 h wall sweep counts from when the wall started (Pierre, 30 Nov 2026: "Yes, fix it")
// ---------------------------------------------------------------------------
const { mock } = test;
function oldTask(jobUrl, daysAgo) {
  const job = db.upsertJob({ company: `Old${++n}`, title: 'Software Developer', status: 'started', jobUrl, source: 'test' }).job;
  mock.timers.enable({ apis: ['Date'], now: Date.now() - daysAgo * DAY });
  try { return db.queueAdd(job.id, { mode: 'auto', force: true }).id; } finally { mock.timers.reset(); }
}
function wallAt(id, hoursAgo, deferHours = 1) {
  const at = Date.now() - hoursAgo * 3600e3;
  mock.timers.enable({ apis: ['Date'], now: at });
  try { db.queuePatch(id, { state: 'queued', scheduledAt: new Date(at + (hoursAgo + deferHours) * 3600e3).toISOString() }); } finally { mock.timers.reset(); }
}

test('an old job walled again just now is NOT retired (the 3-of-118 case)', () => {
  const id = oldTask('https://ca.indeed.com/viewjob?jk=old1', 6);
  wallAt(id, 0);
  assert.ok(db.queueGet(id).walledSince, 'the wall start is recorded');
  db.expireWalledTasks({ olderThanHours: 24 });
  assert.equal(db.queueGet(id).state, 'queued', 'six days old but walled for minutes: keep it');
});

test('walled for a full day still retires, however young the job', () => {
  const id = oldTask('https://ca.indeed.com/viewjob?jk=old2', 1.5);
  wallAt(id, 25);
  db.expireWalledTasks({ olderThanHours: 24 });
  const t = db.queueGet(id);
  assert.equal(t.state, 'skipped');
  assert.match(t.lastError || '', /did not lift within 24h/);
  assert.equal(t.walledSince, null, 'cleared once retired');
});

test('the wall clock survives a hand-out and a fresh wall, and resets when the job is let go', () => {
  const id = oldTask('https://ca.indeed.com/viewjob?jk=old3', 3);
  wallAt(id, 10);
  const first = db.queueGet(id).walledSince;
  db.queuePatch(id, { state: 'scheduled', scheduledAt: new Date().toISOString() });   // handed out when due
  assert.equal(db.queueGet(id).walledSince, first, 'handed out: still the same wall');
  db.queuePatch(id, { state: 'queued', scheduledAt: new Date(Date.now() + 3600e3).toISOString() });   // walled again
  assert.equal(db.queueGet(id).walledSince, first, 'walled again: the clock keeps its start');
  db.queuePatch(id, { state: 'queued', scheduledAt: new Date().toISOString() });   // let go now
  assert.equal(db.queueGet(id).walledSince, null, 'due now = not walled');
});

test('wall-lifted clears the wall clock; a finished task has none', () => {
  const id = oldTask('https://ca.indeed.com/viewjob?jk=old4', 2);
  wallAt(id, 5);
  db.wallLifted({ site: 'ca.indeed.com' });
  assert.equal(db.queueGet(id).walledSince, null);
  wallAt(id, 1);
  db.queuePatch(id, { state: 'failed', lastError: 'test' });
  assert.equal(db.queueGet(id).walledSince, null);
});

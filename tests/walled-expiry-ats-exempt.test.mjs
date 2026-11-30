// A lane-partition hold is not a wall.
//
// Server-PC's lane-partition holds every Greenhouse / Lever / Ashby row 30 days in the future so the
// extension lane never picks a form only the AI lane can finish. expireWalledTasks read that hold as
// "walled for a day" and retired the rows untried. Measured 2026-11-30 on Pierre's node: 44 of the 63
// Greenhouse/Lever/Ashby jobs created in 14 days ended skipped with "host verification wall did not
// lift within 24h" and attempts=0. The Indeed behaviour the sweep exists for must not change.
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const db = require(path.join(root, 'app/src/db.js'));

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jat-wallats-'));
db.open(dir);
process.on('exit', () => {
  try { db.close(); } catch { /* already closed */ }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
});

const DAY = 864e5;
const REAL_NOW = Date.now();

// Create a queued task two days ago, then hold it 30 days out the way lane-partition does.
function heldTask(jobUrl, company) {
  const job = db.upsertJob({ company, title: 'Software Developer', status: 'started', jobUrl, source: 'test' }).job;
  mock.timers.enable({ apis: ['Date'], now: REAL_NOW - 2 * DAY });
  let task;
  // held (walled) since then too: the sweep ages a wall from when it started (walled_since), not from creation
  try {
    task = db.queueAdd(job.id, { mode: 'auto', force: true });
    if (task) db.queuePatch(task.id, { scheduledAt: new Date(REAL_NOW + 30 * DAY).toISOString() });
  } finally { mock.timers.reset(); }
  assert.ok(task, `task for ${company} must be created`);
  return task.id;
}

test('Greenhouse / Lever / Ashby rows held by the lane partition are NOT retired', () => {
  const ids = [
    heldTask('https://job-boards.greenhouse.io/questrade/jobs/1', 'Questrade'),
    heldTask('https://jobs.lever.co/caseware/abc', 'Caseware'),
    heldTask('https://jobs.ashbyhq.com/loopio/xyz', 'Loopio'),
  ];
  db.expireWalledTasks({ olderThanHours: 24 });
  for (const id of ids) {
    const t = db.queueGet(id);
    assert.equal(t.state, 'queued', `${id} must stay queued for the AI lane`);
    assert.ok(!/did not lift/.test(t.lastError || ''), 'must not carry the wall-retirement message');
  }
});

test('an Indeed row walled for two days still retires - the sweep keeps its job', () => {
  const id = heldTask('https://ca.indeed.com/viewjob?jk=deadbeef', 'Walledcorp');
  const n = db.expireWalledTasks({ olderThanHours: 24 });
  assert.ok(n >= 1, 'at least the Indeed row retires');
  const t = db.queueGet(id);
  assert.equal(t.state, 'skipped');
  assert.match(t.lastError || '', /did not lift within 24h/);
});

test('a fresh hold is left alone whatever the host (the 2026-07-20 protection)', () => {
  const job = db.upsertJob({ company: 'Freshcorp', title: 'Developer', status: 'started', jobUrl: 'https://ca.indeed.com/viewjob?jk=fresh1', source: 'test' }).job;
  const task = db.queueAdd(job.id, { mode: 'auto', force: true });
  db.queuePatch(task.id, { scheduledAt: new Date(REAL_NOW + DAY).toISOString() });
  db.expireWalledTasks({ olderThanHours: 24 });
  assert.equal(db.queueGet(task.id).state, 'queued');
});

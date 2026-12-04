// A RESCUE NEEDS A NEW ANSWER, NOT THE SAME ONE AGAIN.
//
// Live on Server-PC 2026-12-04: Indeed was the only board left with apply budget (3 tries an hour).
// A Medfar job parked on "How many years of experience do you have with C#?". Memory held an answer,
// so queueRetryParked requeued it. The executor could not use that answer and parked on the same
// question. It was rescued again, and every lap spent an Indeed slot while fresh jobs waited.
//
// Rule now: after the first rescue (and for Indeed jobs, from the start), a parked task is requeued
// only when every question it parked on has an answer saved AFTER the park.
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

let dir;
test.before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jat-rescue-new-')); db.open(dir); });
test.after(() => { try { db.close(); fs.rmSync(dir, { recursive: true, force: true }); } catch {} });

const tick = () => new Promise((r) => setTimeout(r, 15));
let n = 0;
function answer(q, value) {
  db.profileFieldUpsert({ profileId: db.ensureDefaultProfileId(), question: q, value, fromUser: true, confidence: 1 });
}
function park(source, q) {
  const k = ++n;
  const job = db.upsertJob({ title: `Role ${k}`, company: `Co${k}`, source, status: 'started', jobUrl: `https://example.test/${source}/${k}` }).job;
  const t = db.queueAdd(job.id, { mode: 'auto' });
  db.queuePatch(t.id, { state: 'parked', parkReason: 'needs 1 answer(s)', pendingQuestions: [{ question: q }] });
  return t.id;
}
const repark = (id, q) => db.queuePatch(id, { state: 'parked', parkReason: 'needs 1 answer(s)', pendingQuestions: [{ question: q }] });

test('Medfar: an Indeed job parked on a question memory already answered is NOT requeued', async () => {
  const q = 'How many years of experience do you have with C#? (medfar)';
  answer(q, '1');
  await tick();
  const id = park('indeed', q);
  assert.equal(db.queueRetryParked(), 0, 'the answer was there when it parked, so a retry cannot help');
  const t = db.queueGet(id);
  assert.equal(t.state, 'parked', 'it stays in the needs-you queue for Pierre');
  assert.equal(t.rescueCount, 0);
});

test('an Indeed job IS requeued once Pierre saves an answer after the park', async () => {
  const q = 'Are you comfortable working in Montreal on site? (indeed-new)';
  const id = park('indeed', q);
  assert.equal(db.queueRetryParked(), 0, 'nothing to retry with yet');
  await tick();
  answer(q, 'Yes');
  assert.equal(db.queueRetryParked(), 1);
  assert.equal(db.queueGet(id).state, 'queued');
});

test('other boards keep their first rescue, but the same old answer never buys a second one', async () => {
  const q = 'Do you have experience with tool Zeta? (gh-old)';
  answer(q, 'Yes');
  await tick();
  const id = park('greenhouse', q);
  assert.equal(db.queueRetryParked(), 1, 'first rescue unchanged for non-Indeed boards');
  await tick();
  repark(id, q);
  assert.equal(db.queueRetryParked(), 0, 'parked again on the same question: the old answer did not help');
  assert.equal(db.queueGet(id).state, 'parked');
  assert.equal(db.queueGet(id).rescueCount, 1);
});

test('a second rescue happens when a NEWER answer arrives after the re-park', async () => {
  const q = 'Do you have experience with tool Eta? (gh-new)';
  answer(q, 'Yes');
  await tick();
  const id = park('greenhouse', q);
  db.queueRetryParked();
  await tick();
  repark(id, q);
  await tick();
  answer(q, 'Yes, 2 years with Eta in production');
  assert.equal(db.queueRetryParked(), 1);
  assert.equal(db.queueGet(id).state, 'queued');
  assert.equal(db.queueGet(id).rescueCount, 2);
});

test('the dispatcher moves on: an Indeed job held this way does not block a fresh one', async () => {
  const held = park('indeed', 'How many years with COBOL? (held)');
  const fresh = db.upsertJob({ title: 'Fresh', company: 'FreshCo', source: 'indeed', status: 'started', jobUrl: 'https://example.test/indeed/fresh' }).job;
  const ft = db.queueAdd(fresh.id, { mode: 'auto' });
  db.queueRetryParked();
  assert.equal(db.queueGet(held).state, 'parked');
  assert.equal(db.queueGet(ft.id).state, 'queued', 'the fresh job is the one waiting for the next slot');
});

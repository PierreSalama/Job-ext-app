// v11.161.0 - retire predicted-external LinkedIn postings BEFORE they take a dispatch slot.
//
// Live, Pierre's queue 30 Nov 2026: LinkedIn tasks with NO LinkedIn job id (JobSpy results) finished
// 1 done out of ~108 - the rest were "no Easy Apply" / external skips, each one costing a full
// open-the-tab-and-look cycle plus the pacing gap after it. LinkedIn tasks WITH an id (the
// extension's own Easy-Apply scrape) finished 428 done. The rule: LinkedIn + no externalId + found by
// JobSpy or with no provenance (not recorded easy_apply) = predicted external, skipped in queueNext, while Easy-Apply-only
// is genuinely in force. Early skips are NOT dispatches: they must not count toward the soft daily
// cap and must not feed (or mask) the supply-exhaustion fallback.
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
const serverSrc = fs.readFileSync(path.join(here, '..', 'app', 'src', 'server.js'), 'utf8');
const configSrc = fs.readFileSync(path.join(here, '..', 'app', 'src', 'config.js'), 'utf8');

const EARLY = 'skipped early: predicted external (JobSpy LinkedIn result without a LinkedIn job id)';

let dir;
let n = 0;
test.before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jat-pext-')); db.open(dir); });
test.after(() => { try { db.close(); fs.rmSync(dir, { recursive: true, force: true }); } catch {} });

function job({ source = 'linkedin', externalId = null, url } = {}) {
  n++;
  const r = db.upsertJob({
    externalId, source, title: `Software Engineer ${n}`, company: `Co${n}`, location: 'Toronto, ON',
    jobUrl: url || `https://www.linkedin.com/jobs/view/${4000000000 + n}`, status: 'started',
  });
  return r.job;
}
function discovered(j, provider, applyCapability = 'unknown') {
  const b = db.discoveryBatchStart({ provider, source: j.source || 'linkedin', keyword: 'software', location: 'Toronto' });
  db.discoveryRecordJob({ jobId: j.id, batchId: b.id, provider, source: j.source, rawUrl: j.jobUrl, applyCapability });
}

test('JobSpy LinkedIn result without a LinkedIn job id is predicted external', () => {
  const j = job();
  discovered(j, 'jobspy');
  assert.equal(db.predictedExternalLinkedIn(db.getJob(j.id)), true);
});

test('a LinkedIn row WITH a job id (extension Easy-Apply scrape) is never predicted', () => {
  const j = job({ externalId: '4123456789' });
  discovered(j, 'jobspy');
  assert.equal(db.predictedExternalLinkedIn(db.getJob(j.id)), false);
});

test('browser-scraped or other-provider rows are never predicted', () => {
  const b = job(); discovered(b, 'browser');
  assert.equal(db.predictedExternalLinkedIn(db.getJob(b.id)), false, 'browser provider');
  const o = job(); discovered(o, 'linkedin-api');
  assert.equal(db.predictedExternalLinkedIn(db.getJob(o.id)), false, 'any non-JobSpy provider');
});

test('a no-id LinkedIn row with no provenance at all IS predicted (shadow: 1 done of 88)', () => {
  const m = job();
  assert.equal(db.predictedExternalLinkedIn(db.getJob(m.id)), true);
});

test('a row recorded as easy_apply is never predicted, even from JobSpy', () => {
  const j = job(); discovered(j, 'jobspy', 'easy_apply');
  assert.equal(db.predictedExternalLinkedIn(db.getJob(j.id)), false);
});

test('non-LinkedIn jobs are untouched (Indeed, ATS boards)', () => {
  const i = job({ source: 'indeed', url: 'https://ca.indeed.com/viewjob?jk=abc123' }); discovered(i, 'jobspy');
  assert.equal(db.predictedExternalLinkedIn(db.getJob(i.id)), false, 'indeed');
  const g = job({ source: 'greenhouse', url: 'https://boards.greenhouse.io/acme/jobs/123' }); discovered(g, 'greenhouse-api');
  assert.equal(db.predictedExternalLinkedIn(db.getJob(g.id)), false, 'greenhouse');
});

test('a LinkedIn URL with a missing source is still recognised', () => {
  const j = job({ source: '' }); discovered(j, 'jobspy');
  assert.equal(db.predictedExternalLinkedIn(db.getJob(j.id)), true);
});

test('null / id-less input is safe', () => {
  assert.equal(db.predictedExternalLinkedIn(null), false);
  assert.equal(db.predictedExternalLinkedIn({ source: 'linkedin', jobUrl: 'https://www.linkedin.com/jobs/view/1' }), false);
});

test('early skips do not count toward the soft daily cap (dispatchedDay)', () => {
  const before = db.queueRunStats().dispatchedDay;
  for (let k = 0; k < 5; k++) {
    const j = job(); const t = db.queueAdd(j.id, { mode: 'auto' });
    db.queuePatch(t.id, { state: 'skipped', lastError: EARLY });
  }
  assert.equal(db.queueRunStats().dispatchedDay, before, 'no tab was opened, so no dispatch');
  const j = job(); const t = db.queueAdd(j.id, { mode: 'auto' });
  db.queuePatch(t.id, { state: 'skipped', lastError: 'no Easy Apply on this posting' });
  assert.equal(db.queueRunStats().dispatchedDay, before + 1, 'a real dispatched skip still counts');
});

test('filtered, retired and duplicate-role rows opened no tab either, so they do not count (Dad, 3 Dec)', () => {
  const before = db.queueRunStats().dispatchedDay;
  for (const why of ['filtered: above your level cap (mid)', 'retired 3 Dec: stale Indeed backlog (posted 30+ days ago)', 'duplicate role: acme|developer']) {
    const j = job(); const t = db.queueAdd(j.id, { mode: 'auto' });
    db.queuePatch(t.id, { state: 'skipped', lastError: why });
  }
  assert.equal(db.queueRunStats().dispatchedDay, before, 'none of these opened a tab');
  const j = job(); const t = db.queueAdd(j.id, { mode: 'auto' });
  db.queuePatch(t.id, { state: 'failed', lastError: 'stuck on a step (page stopped advancing)' });
  assert.equal(db.queueRunStats().dispatchedDay, before + 1, 'a real dispatched failure still counts');
});

test('early skips neither trigger nor mask the supply-exhaustion fallback', () => {
  // 12 real "no Easy Apply" dispatch skips = exhausted.
  for (let k = 0; k < 12; k++) {
    const j = job(); const t = db.queueAdd(j.id, { mode: 'auto' });
    db.queuePatch(t.id, { state: 'skipped', lastError: 'no Easy Apply on this posting' });
  }
  assert.equal(db.easyApplySupplyExhausted(), true, 'baseline: real skips mean exhausted');
  // 30 newer early skips must not push the real evidence out of the 25-row window.
  for (let k = 0; k < 30; k++) {
    const j = job(); const t = db.queueAdd(j.id, { mode: 'auto' });
    db.queuePatch(t.id, { state: 'skipped', lastError: EARLY });
  }
  assert.equal(db.easyApplySupplyExhausted(), true, 'early skips are invisible to the window');
  assert.doesNotMatch(EARLY, /no easy apply|external posting|external . apply on the company site/i,
    'the wording must never read as dispatch evidence');
});

test('queueNext gates the skip on the effective Easy-Apply-only mode and a setting', () => {
  assert.match(serverSrc, /predictedGate = s\.easyApplyOnly !== false && !cooledDown && !db\.easyApplySupplyExhausted\(\)/,
    'same expression as ingest: never skip externals while the cooldown/supply fallback wants them');
  assert.match(serverSrc, /\['on', 'shadow', 'off'\]\.includes\(s\.skipPredictedExternal\)/);
  assert.match(serverSrc, /if \(predicted && predictedMode === 'on'\)/, 'shadow mode must change nothing');
  assert.ok(serverSrc.includes(`lastError: '${EARLY}'`), 'server uses the exact early-skip wording');
  assert.match(configSrc, /skipPredictedExternal: 'on'/, 'default is on');
});

test('the skip sits inside the scan loop, before any candidate is collected', () => {
  const loopStart = serverSrc.indexOf('for (let i = queued.length - 1; i >= 0; i--)');
  const skip = serverSrc.indexOf("if (predicted && predictedMode === 'on')");
  const push = serverSrc.indexOf('candidates.push({ t, j, order: i })');
  assert.ok(loopStart > -1 && skip > loopStart && push > skip, 'skip must run before the push');
});

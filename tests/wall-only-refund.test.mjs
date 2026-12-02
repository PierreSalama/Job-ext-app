// "Don't count CF hits" (Pierre, 2 Dec 2026). An Indeed run that met only the Cloudflare human check
// never saw a form, so its charge must not use the hour's one apply slot: on 2 Dec, 3 wall lifts led
// to 0 attempts because the walled run had already spent the slot. Transcript shapes below are copied
// from live walled tasks (task_390593bd, task_0450c6a2, 30 Nov) and a live parked Indeed run.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const src = (f) => path.join(here, '..', 'app', 'src', f);
const { isWallOnlyAttempt, isNonAttemptSkip } = require(src('apply-outcome.js'));
const db = require(src('db.js'));
const server = require(src('server.js'));

const PILE = 'pile: Cloudflare check — clear it, then press Submit';
const WALLED_RUN = [
  { note: 'scheduled (mode=auto)' },
  { note: 'apply tab 2101658684 opened - loading' },
  { note: 'executor started in tab 2101658684' },
  { step: 0, level: 'ok', text: 'start mode=auto · profile=loaded · learned=4678 · resume=PierreSalama_2026.2.pdf' },
  { kind: 'seen', step: 0, level: 'info', text: 'sees job page: Find jobs Company Reviews Find salaries' },
  { kind: 'recovery', note: 'cloudflare human-check — alerted you (notification + flashing tab + badge + in-page banner + beep); waiting for you to verify' },
  { kind: 'recovery', note: 'bot challenge (cloudflare) — needs human verification [cloudflare interstitial copy] — kept on the human-check pile' },
];
// Live 2 Dec 2026 (task_dd2ffdb9, Prophecy Technologies): the wall met three times in one run, never a form,
// and the run ended as state=failed without a new lastError.
const FAILED_WALL_RUN = [
  { note: 'scheduled (mode=auto)' },
  { note: 'apply tab 2101663410 opened - loading' },
  { note: 'executor started in tab 2101663410' },
  { step: 0, level: 'ok', text: 'start mode=auto · profile=loaded · learned=4709 · resume=PierreSalama_2026.2.pdf' },
  { kind: 'seen', text: 'sees job page: Find jobs Company Reviews Find salaries Upload your resume Sign in Employers / Post Job Additional Verification Required Your Ray ID for this req' },
  { level: 'info', text: 'Cloudflare check — waiting a moment to see if it clears itself…' },
  { level: 'warn', text: 'Cloudflare needs a human check — notifying you; auto-apply will continue once you verify' },
  { kind: 'recovery', note: 'cloudflare human-check — alerted you (notification + flashing tab + badge + in-page banner + beep); waiting for you to verify' },
  { step: 0, level: 'ok', text: 'start mode=auto · profile=loaded · learned=4709 · resume=PierreSalama_2026.2.pdf' },
  { level: 'warn', text: 'Cloudflare needs a human check — notifying you; auto-apply will continue once you verify' },
];
const FORM_RUN = [
  { note: 'executor started in tab 2101651552' },
  { kind: 'seen', text: 'sees job page: Skip to main content Home Company reviews' },
  { step: 1, level: 'info', text: 'trace:page step=1 path=/beta/indeedapply/form/resume-selection-module vis=visible haveForm=true' },
  { kind: 'seen', text: 'sees apply form: Add a resume Use your Indeed Resume' },
  { kind: 'recovery', note: 'cloudflare human-check — alerted you; waiting for you to verify' },
];

test('a run that met only the Cloudflare check is wall-only (live pile shape and repo defer shape)', () => {
  assert.equal(isWallOnlyAttempt({ state: 'awaiting_review', lastError: PILE, transcript: WALLED_RUN }), true);
  assert.equal(isWallOnlyAttempt({ state: 'queued', botChallenge: { kind: 'cloudflare', host: 'ca.indeed.com' }, transcript: WALLED_RUN }), true);
});

test('a wall after a form was shown, or after the human cleared it, stays charged', () => {
  assert.equal(isWallOnlyAttempt({ state: 'awaiting_review', lastError: PILE, transcript: FORM_RUN }), false);
  const cleared = [...WALLED_RUN, { kind: 'recovery', note: 'cloudflare cleared after human verification — resuming; cf_clearance now covers later jobs' }];
  assert.equal(isWallOnlyAttempt({ state: 'awaiting_review', lastError: PILE, transcript: cleared }), false);
  const filled = [...WALLED_RUN.slice(0, 5), { step: 2, text: 'trace:field "country*" type=combobox src=profile → Canada' }, WALLED_RUN[5]];
  assert.equal(isWallOnlyAttempt({ state: 'awaiting_review', lastError: PILE, transcript: filled }), false);
});

test('only THIS run counts: a form in an earlier run of the same task does not block the refund', () => {
  assert.equal(isWallOnlyAttempt({ state: 'awaiting_review', lastError: PILE, transcript: [...FORM_RUN, ...WALLED_RUN] }), true);
});

test('anything else stays charged: other ends, other errors, no run marker', () => {
  for (const st of ['parked', 'done', 'skipped', 'running']) assert.equal(isWallOnlyAttempt({ state: st, lastError: PILE, transcript: WALLED_RUN }), false, st);
  for (const e of ['needs 1 answer(s)', 'CAPTCHA gate — not auto-solvable by policy', '', null]) assert.equal(isWallOnlyAttempt({ state: 'awaiting_review', lastError: e, transcript: WALLED_RUN }), false, String(e));
  assert.equal(isWallOnlyAttempt({ state: 'queued', transcript: WALLED_RUN }), false, 'a plain requeue is not a wall');
  assert.equal(isWallOnlyAttempt({ state: 'awaiting_review', lastError: PILE, transcript: WALLED_RUN.slice(3) }), false, 'no run start: cannot tell');
});

test('a walled run that ends as failed is wall-only (live 2 Dec shape), with or without a lastError', () => {
  assert.equal(isWallOnlyAttempt({ state: 'failed', transcript: FAILED_WALL_RUN }), true);
  assert.equal(isWallOnlyAttempt({ state: 'failed', lastError: 'timed out waiting for human verification', transcript: FAILED_WALL_RUN }), true);
  assert.equal(isWallOnlyAttempt({ state: 'failed', transcript: WALLED_RUN }), true, 'the pile wording of the same wall');
});

test('a failed run stays charged unless THIS run met the Cloudflare check and never a form', () => {
  const plainFail = [{ note: 'executor started in tab 1' }, { kind: 'seen', text: 'sees job page: Software Developer at Acme' }, { level: 'warn', text: 'no advance button found' }];
  assert.equal(isWallOnlyAttempt({ state: 'failed', lastError: 'stuck on a step (page stopped advancing) — will retry', transcript: plainFail }), false, 'an ordinary failure');
  assert.equal(isWallOnlyAttempt({ state: 'failed', transcript: [...FAILED_WALL_RUN, { kind: 'seen', text: 'sees apply form: Add a resume' }] }), false, 'the wall cleared and a form was reached');
  assert.equal(isWallOnlyAttempt({ state: 'failed', transcript: [...FAILED_WALL_RUN, ...plainFail] }), false, 'the wall was in an EARLIER run');
  const captcha = [{ note: 'executor started in tab 2' }, { kind: 'recovery', note: 'CAPTCHA gate — not auto-solvable by policy' }];
  assert.equal(isWallOnlyAttempt({ state: 'failed', transcript: captcha }), false, 'a CAPTCHA is not the Cloudflare check');
  const signin = [{ note: 'executor started in tab 3' }, { kind: 'seen', text: 'sees job page: Sign in to Indeed to continue' }];
  assert.equal(isWallOnlyAttempt({ state: 'failed', transcript: signin }), false, 'a sign-in wall is a real session');
  assert.equal(isWallOnlyAttempt({ state: 'failed', transcript: FAILED_WALL_RUN.slice(3) }), false, 'no run start: cannot tell');
});

test('the old non-attempt rule is unchanged (a CAPTCHA skip still stays charged there)', () => {
  assert.equal(isNonAttemptSkip('skipped', 'CAPTCHA gate — not auto-solvable by policy, retired rather than parked forever'), false);
});

// ---- end to end through PATCH /queue/:id ----
let dir, srv, base, token;
test.before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jat-wallrefund-'));
  db.open(dir);
  srv = await server.startServer(0, { userDataDir: dir });
  base = `http://127.0.0.1:${srv.address().port}`;
  token = server.getToken();
});
test.after(async () => {
  try { await server.stopServer(); } catch {}
  try { db.close(); } catch {}
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
});
const patch = (id, body) => fetch(`${base}/queue/${id}`, { method: 'PATCH', headers: { 'X-JAT-Token': token, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const mkTask = () => {
  const job = db.upsertJob({ title: 'Software Developer', company: `Acme${Math.random().toString(36).slice(2, 7)}`, source: 'indeed', status: 'started',
    jobUrl: `https://ca.indeed.com/viewjob?jk=${Math.random().toString(36).slice(2)}` }).job;
  return db.queueAdd(job.id, { mode: 'auto', force: true });
};
const applyHour = () => db.platformTouchCounts('indeed').apply.hour;
const visitHour = () => db.platformTouchCounts('indeed').visit.hour;

test('PATCH: a wall-only run gives the hour slot back as a visit', async () => {
  const t = mkTask();
  const a0 = applyHour(), v0 = visitHour();
  assert.equal((await patch(t.id, { state: 'running', transcriptAppend: WALLED_RUN.slice(0, 3) })).status, 200);
  assert.equal(applyHour(), a0 + 1, 'opening the tab charges one apply');
  assert.equal((await patch(t.id, { state: 'awaiting_review', lastError: PILE, transcriptAppend: WALLED_RUN.slice(3) })).status, 200);
  assert.equal(applyHour(), a0, 'the walled run no longer holds the slot');
  assert.equal(visitHour(), v0 + 1, 'it is still recorded as traffic (a page view)');
});

test('PATCH: a run that reached the form keeps its charge', async () => {
  const t = mkTask();
  const a0 = applyHour();
  await patch(t.id, { state: 'running', transcriptAppend: FORM_RUN.slice(0, 1) });
  await patch(t.id, { state: 'awaiting_review', lastError: PILE, transcriptAppend: FORM_RUN.slice(1) });
  assert.equal(applyHour(), a0 + 1);
});

test('PATCH: only the latest charge is refunded, never an earlier real session of the same task', async () => {
  const t = mkTask();
  const a0 = applyHour();
  await patch(t.id, { state: 'running', transcriptAppend: FORM_RUN.slice(0, 1) });
  await patch(t.id, { state: 'failed', lastError: 'stuck on a step (page stopped advancing) — will retry', transcriptAppend: FORM_RUN.slice(1, 4) });
  await patch(t.id, { state: 'queued' });
  await patch(t.id, { state: 'running', transcriptAppend: WALLED_RUN.slice(0, 3) });
  assert.equal(applyHour(), a0 + 2);
  await patch(t.id, { state: 'awaiting_review', lastError: PILE, transcriptAppend: WALLED_RUN.slice(3) });
  assert.equal(applyHour(), a0 + 1, 'the first, real session stays charged');
});

test('PATCH: a walled run that ends as failed gives the hour slot back as a visit', async () => {
  const t = mkTask();
  const a0 = applyHour(), v0 = visitHour();
  await patch(t.id, { state: 'running', transcriptAppend: FAILED_WALL_RUN.slice(0, 3) });
  assert.equal(applyHour(), a0 + 1);
  assert.equal((await patch(t.id, { state: 'failed', transcriptAppend: FAILED_WALL_RUN.slice(3) })).status, 200);
  assert.equal(applyHour(), a0, 'the wall-only failed run no longer holds the slot');
  assert.equal(visitHour(), v0 + 1);
});

test('PATCH: an ordinary failed run keeps its charge', async () => {
  const t = mkTask();
  const a0 = applyHour();
  await patch(t.id, { state: 'running', transcriptAppend: FORM_RUN.slice(0, 1) });
  await patch(t.id, { state: 'failed', lastError: 'stuck on a step (page stopped advancing) — will retry', transcriptAppend: FORM_RUN.slice(1, 4) });
  assert.equal(applyHour(), a0 + 1);
});

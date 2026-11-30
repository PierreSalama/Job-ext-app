// Emailed application codes: hold the form, read the inbox read-only, pre-fill, wait for the tap.
//
// Pierre, 30 Nov 2026: Greenhouse answers some submissions with "we emailed you a security code".
// 27 of 1,727 AI runs on his node stopped there and were lost. JAT now finds the code in his own
// inbox, puts it in the box, and Submit is clicked only after HE taps it. What this file pins:
//   - a code is taken only from a fresh message from the ATS or employer that names THIS employer;
//   - sign-in / account mail is never used;
//   - the code never reaches the model, a block, the email table, or a log line;
//   - nothing is submitted without the tap; on timeout the job is re-queued (code_timeout block).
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
const ec = require(path.join(root, 'app/src/ai/email-code.js'));
const esc = require(path.join(root, 'app/src/ai/tools/escalate.js'));

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jat-emailcode-'));
db.open(dir);
process.on('exit', () => {
  try { db.close(); } catch { /* already closed */ }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* temp */ }
});

const CODE = 'hQ7xTrWp';
const T0 = Date.parse('2026-11-30T17:50:00Z');
const ghMail = (over = {}) => ({
  from: 'Greenhouse <no-reply@us.greenhouse-mail.io>',
  subject: 'Security code for your application to Tenstorrent',
  body: `Hi Pierre,\n\nCopy and paste this code into the security code field on your application:\n\n${CODE}\n\nThis code expires in 10 minutes.\nhttps://job-boards.greenhouse.io/tenstorrent/jobs/4484179007`,
  date: new Date(T0 + 60e3).toISOString(),
  ...over,
});
const job = { company: 'Tenstorrent', atsName: 'greenhouse', sinceMs: T0 - 10 * 60e3 };

// ---------------------------------------------------------------------------
// extraction
// ---------------------------------------------------------------------------
test('the Greenhouse code is found even when it has no digit, and the link id is not taken', () => {
  assert.equal(ec.extractCode(`${ghMail().subject}\n${ghMail().body}`), CODE);
  assert.equal(ec.extractCode('Your verification code: 482913'), '482913');
  assert.equal(ec.extractCode('Your verification code is\n  QWRTXZPL\nThanks'), 'QWRTXZPL');
});

test('two different code-shaped tokens at the same rank: no guess', () => {
  assert.equal(ec.extractCode('Your security code:\nAb3dEf9h\nor\nZz8yXw7v'), null);
  assert.equal(ec.extractCode('Thanks for applying to Acme. We will be in touch.'), null);
});

// ---------------------------------------------------------------------------
// which message is allowed
// ---------------------------------------------------------------------------
test('only a fresh code mail from the ATS that names THIS employer fits', () => {
  assert.equal(ec.messageFits(ghMail(), job), true);
  assert.equal(ec.messageFits(ghMail({ subject: 'Security code for your application to Mercury',
    body: `Copy this code: ${CODE}` }), job), false, 'another employer\'s code is never used');
  assert.equal(ec.messageFits(ghMail({ date: new Date(T0 - 30 * 60e3).toISOString() }), job), false, 'stale');
  assert.equal(ec.messageFits(ghMail({ from: 'Promo <deals@shop.example>' }), job), false, 'unknown sender');
  assert.equal(ec.messageFits(ghMail({ subject: 'Your Tenstorrent sign-in code' }), job), false, 'sign-in mail is authentication');
  assert.equal(ec.messageFits(ghMail({ from: 'Recruiting <talent@tenstorrent.com>' }), job), true, 'the employer itself may send it');
});

test('newest fitting message wins', () => {
  const older = ghMail({ body: 'Security code:\n\nAAA111bb\n', date: new Date(T0 + 30e3).toISOString() });
  const hit = ec.pickCode([older, ghMail()], job);
  assert.equal(hit.code, CODE);
  assert.equal(hit.from, 'us.greenhouse-mail.io');
});

test('waitForCode polls until the mail lands, and gives up at the deadline', async () => {
  let t = T0; let calls = 0;
  const src = async () => (++calls >= 3 ? [ghMail()] : []);
  const hit = await ec.waitForCode({ company: 'Tenstorrent', url: 'https://job-boards.greenhouse.io/tenstorrent/jobs/1',
    sinceMs: job.sinceMs, deadlineMs: T0 + 15 * 60e3, sources: [src], pollMs: 15000,
    now: () => t, sleep: async (ms) => { t += ms; } });
  assert.equal(hit.code, CODE); assert.equal(calls, 3);

  t = T0;
  const none = await ec.waitForCode({ company: 'Tenstorrent', url: '', sinceMs: job.sinceMs,
    deadlineMs: T0 + 60e3, sources: [async () => []], pollMs: 15000, now: () => t, sleep: async (ms) => { t += ms; } });
  assert.equal(none, null);
});

test('a mailbox that errors is reported once and never throws', async () => {
  let t = T0; const errs = [];
  const r = await ec.waitForCode({ company: 'Tenstorrent', url: '', sinceMs: job.sinceMs, deadlineMs: T0 + 45e3,
    sources: [async () => { throw new Error('token lapsed'); }], pollMs: 15000,
    now: () => t, sleep: async (ms) => { t += ms; }, onSourceError: (e) => errs.push(e.message) });
  assert.equal(r, null); assert.deepEqual(errs, ['token lapsed']);
});

// ---------------------------------------------------------------------------
// the code is never kept
// ---------------------------------------------------------------------------
test('mail sync stores the message but not the code', () => {
  const m = ghMail();
  const up = db.emailUpsert({ accountId: 'gmail', provider: 'gmail', uid: 'm1', from: m.from, subject: m.subject,
    body: m.body, snippet: m.body.slice(0, 200), sentAt: m.date });
  assert.ok(up.id);
  const rows = db.listEmails({ limit: 50 });
  const mine = rows.find((r) => r.id === up.id) || rows[0];
  assert.ok(mine, 'the message itself is kept');
  assert.match(JSON.stringify(mine), /Security code for your application to Tenstorrent/);
  assert.ok(!JSON.stringify(rows).includes(CODE), 'the code must not be readable from the email table');
  assert.match(JSON.stringify(mine), /\[code removed\]/);
});

// ---------------------------------------------------------------------------
// the tool: hold, pre-fill, wait for the tap
// ---------------------------------------------------------------------------
function fakePage({ prompt = true, password = false, onSet = () => {} } = {}) {
  const sets = []; const clicks = [];
  const p = {
    sets, clicks,
    text: async () => 'Tenstorrent Software Engineer, Scale Out. Security code: we emailed you a code.',
    evaluate: async (expr) => {
      if (expr.includes('data-jat-code') && expr.includes('querySelectorAll(\'input[type=password]\')')) {
        if (password) return { ok: false, why: 'password' };
        return prompt ? { ok: true } : { ok: false, why: 'no-prompt' };
      }
      const m = expr.match(/\)\((".*"|'')\)\s*$/s);
      if (m) { const v = m[1] === "''" ? '' : JSON.parse(m[1]); sets.push(v); onSet(v); return true; }
      return null;
    },
    readTree: async () => [],
    find: (q) => (q === 'submit' ? [{ ref: 'ref_9', name: 'Submit application' }] : []),
    click: async (ref) => { clicks.push(ref); },
  };
  return p;
}

function belt(p, opts = {}) {
  const raised = []; let t = T0;
  const b = esc.makeEscalateTools({
    page: () => p, onBlock: (x) => raised.push(x),
    context: () => ({ url: 'https://job-boards.greenhouse.io/tenstorrent/jobs/4484179007' }),
    mailSources: () => [async () => [ghMail()]],
    clock: () => t, sleep: async (ms) => { t += ms; if (opts.onSleep) opts.onSleep(raised); },
    ...opts,
  });
  const tool = b.tools.find((x) => x.name === 'wait_for_email_code');
  return { raised, run: (args) => tool.run(args) };
}

test('code is pre-filled, Submit waits for the tap, then is clicked', async () => {
  const p = fakePage();
  const b = belt(p, { onSleep: (raised) => { const r = raised.find((x) => x.kind === 'code_ready'); if (r) db.aiBlockApprove(r.id); } });
  const out = await b.run({ company: 'Tenstorrent', title: 'Software Engineer, Scale Out' });
  assert.deepEqual(p.sets, [CODE], 'the code went straight into the box');
  assert.deepEqual(p.clicks, ['ref_9'], 'submit clicked once, after the tap');
  assert.match(out, /tapped Submit/);
  assert.ok(!out.includes(CODE), 'the model never sees the code');
  const ready = b.raised.find((x) => x.kind === 'code_ready');
  assert.equal(ready.urgency, 'alert', 'a code-ready block interrupts him');
  assert.equal(db.aiBlockGet(ready.id).status, 'approved');
  for (const x of b.raised) assert.ok(!JSON.stringify(db.aiBlockGet(x.id)).includes(CODE), 'no block stores the code');
});

test('no tap: nothing is clicked, the box is cleared, and the job is re-queued', async () => {
  const p = fakePage();
  const b = belt(p);
  const out = await b.run({ company: 'Tenstorrent' });
  assert.deepEqual(p.clicks, [], 'never submitted without the tap');
  assert.deepEqual(p.sets, [CODE, ''], 'the code is wiped from the page on timeout');
  assert.match(out, /NOT SUBMITTED/);
  const ready = b.raised.find((x) => x.kind === 'code_ready');
  assert.equal(db.aiBlockGet(ready.id).status, 'dismissed');
  assert.ok(b.raised.some((x) => x.kind === 'code_timeout'), 'a code_timeout block tells the keeper to re-queue');
  assert.equal(db.aiBlockApprove(ready.id), null, 'a late tap clicks nothing');
});

test('no matching mail: no fill, re-queued', async () => {
  const p = fakePage();
  const b = belt(p, { mailSources: () => [async () => [ghMail({ subject: 'Security code for your application to Mercury', body: 'Code:\n\nZZ9yy8xx\n' })]] });
  const out = await b.run({ company: 'Tenstorrent' });
  assert.deepEqual(p.sets, []); assert.deepEqual(p.clicks, []);
  assert.match(out, /no matching code arrived/);
});

test('no mailbox connected, a password page, or no code prompt: never held', async () => {
  assert.match(await belt(fakePage(), { mailSources: () => [] }).run({ company: 'Tenstorrent' }), /no mailbox is connected/);
  assert.match(await belt(fakePage({ password: true })).run({ company: 'Tenstorrent' }), /PASSWORD/);
  assert.match(await belt(fakePage({ prompt: false })).run({ company: 'Tenstorrent' }), /not asking for an emailed code/);
  assert.match(await belt(fakePage()).run({ company: 'Mercury' }), /does not appear on this page/);
});

test('approve only works on an open code-ready block', () => {
  const q = db.aiBlockCreate({ profileId: null, kind: 'needs_answer', question: 'a question here' });
  assert.equal(db.aiBlockApprove(q.id), null);
  const c = db.aiBlockCreate({ profileId: null, kind: 'code_ready', question: 'Code ready for X' });
  assert.equal(db.aiBlockApprove(c.id).status, 'approved');
  assert.equal(db.aiBlockApprove(c.id), null, 'twice is a no-op');
});

test('a revoked Gmail link counts as NOT connected until he reconnects', () => {
  const gmail = require(path.join(root, 'app/src/gmail.js'));
  db.kvSet('gmailTokens', { refresh_token: 'r', access_token: 'a', expires_at: Date.parse('2026-10-16T14:00:00Z') });
  db.kvSet('gmailHealth', { needsAuth: true, lastFailureAt: '2026-11-30T12:00:00Z', lastError: 'invalid_grant' });
  assert.equal(gmail.connected(), false, 'invalid_grant: fail fast, say reconnect');
  db.kvSet('gmailTokens', { refresh_token: 'r2', access_token: 'a2', expires_at: Date.parse('2026-11-30T13:00:00Z') });
  assert.equal(gmail.connected(), true, 'fresh tokens after the failure: usable again');
  db.kvSet('gmailHealth', { needsAuth: false });
  assert.equal(gmail.connected(), true);
  db.kvSet('gmailTokens', {});
  assert.equal(gmail.connected(), false);
});

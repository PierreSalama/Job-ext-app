// Emailed application codes: hold the form, read the inbox read-only, pre-fill, wait for Pierre's
// click in Nexus Pulse.
//
// Pierre, 30 Nov 2026: Greenhouse answers some submissions with "we emailed you a security code".
// 27 of 1,727 AI runs on his node stopped there and were lost. JAT now finds the code in his own
// inbox, puts it in the box, and Submit is clicked only after HE clicks. What this file pins:
//   - a code is taken only from a fresh message from the ATS or employer that names THIS employer;
//   - sign-in / account mail is never used;
//   - the code never reaches the model, a block, a hold row, or the email table;
//   - each hold moves pending -> submitting -> submitted|failed, or pending -> expired, exactly once,
//     so a double click or click-all racing a single click submits once;
//   - nothing is submitted without the click; on expiry the job is re-queued (code_timeout block).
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

const CODE = '31415926';              // made up; Greenhouse sends 8 digits
const T0 = Date.now();                // real time: hold rows compare expiry with the db's clock
// The real layout of his Greenhouse mail (30 Nov 2026), with a made-up code.
const ghMail = (over = {}) => ({
  from: 'Greenhouse <no-reply@us.greenhouse-mail.io>',
  subject: 'Security code for your application to Tenstorrent',
  body: `Copy and paste this code into the security code field on your application:\n# ${CODE}\n\n`
    + 'After you enter the code, resubmit your application.\n\n(c) 2026 Greenhouse\n18 West 18th Street, 11th Floor, New York, NY 10011, USA',
  date: new Date(T0 + 60e3).toISOString(),
  ...over,
});
const job = { company: 'Tenstorrent', atsName: 'greenhouse', sinceMs: T0 - 10 * 60e3 };

// ---------------------------------------------------------------------------
// extraction
// ---------------------------------------------------------------------------
test('the real Greenhouse layout yields its code; other shapes too', () => {
  assert.equal(ec.extractCode(`${ghMail().subject}\n${ghMail().body}`), CODE);
  assert.equal(ec.extractCode('Your verification code: 482913'), '482913');
  assert.equal(ec.extractCode('Your security code is\n\nhQ7xTrWp\n'), 'hQ7xTrWp');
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
    body: `Copy this code:\n# ${CODE}` }), job), false, 'another employer\'s code is never used');
  assert.equal(ec.messageFits(ghMail({ date: new Date(T0 - 30 * 60e3).toISOString() }), job), false, 'stale');
  assert.equal(ec.messageFits(ghMail({ from: 'Promo <deals@shop.example>' }), job), false, 'unknown sender');
  assert.equal(ec.messageFits(ghMail({ subject: 'Your Tenstorrent sign-in code' }), job), false, 'sign-in mail is authentication');
  assert.equal(ec.messageFits(ghMail({ from: 'Recruiting <talent@tenstorrent.com>' }), job), true, 'the employer itself may send it');
});

test('newest fitting message wins', () => {
  const older = ghMail({ body: 'Security code:\n# 27182818\n', date: new Date(T0 + 30e3).toISOString() });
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

test('mail sync stores the message but not the code', () => {
  const m = ghMail();
  const up = db.emailUpsert({ accountId: 'gmail', provider: 'gmail', uid: 'm1', from: m.from, subject: m.subject,
    body: m.body, snippet: m.body.slice(0, 200), sentAt: m.date });
  const rows = db.listEmails({ limit: 50 });
  const mine = rows.find((r) => r.id === up.id) || rows[0];
  assert.match(JSON.stringify(mine), /Security code for your application to Tenstorrent/, 'the message itself is kept');
  assert.ok(!JSON.stringify(rows).includes(CODE), 'the code must not be readable from the email table');
  assert.match(JSON.stringify(mine), /\[code removed\]/);
});

// ---------------------------------------------------------------------------
// the hold rows: exactly-once transitions
// ---------------------------------------------------------------------------
const later = (min) => new Date(Date.now() + min * 60e3).toISOString();

test('a click claims a pending hold once; a second click or click-all finds it taken', () => {
  const h = db.codeHoldCreate({ company: 'A', expiresAt: later(20) });
  const [first] = db.codeHoldClaim({ ids: [h.id, h.id] });          // duplicate ids collapse
  assert.deepEqual([first.claimed, first.state], [true, 'submitting']);
  const again = db.codeHoldClaim({ ids: [h.id] });
  assert.deepEqual([again[0].claimed, again[0].state], [false, 'submitting']);
  assert.ok(!db.codeHoldClaim({ all: true }).some((r) => r.id === h.id), 'click-all does not see a row already claimed');
  assert.ok(db.codeHoldFinish(h.id, 'submitted', 'ok'));
  assert.equal(db.codeHoldFinish(h.id, 'failed'), null, 'a finished row never moves again');
  assert.equal(db.codeHoldGet(h.id).state, 'submitted');
});

test('click-all claims every pending row, and only those', () => {
  const a = db.codeHoldCreate({ company: 'B', expiresAt: later(20) });
  const b = db.codeHoldCreate({ company: 'C', expiresAt: later(20) });
  const res = db.codeHoldClaim({ all: true });
  const claimed = res.filter((r) => r.claimed).map((r) => r.id).sort();
  assert.deepEqual(claimed, [a.id, b.id].sort());
  for (const id of claimed) db.codeHoldFinish(id, 'failed', 'test');
});

test('an expired hold cannot be claimed and leaves the recent list once it is old', () => {
  const h = db.codeHoldCreate({ company: 'D', expiresAt: new Date(Date.now() - 1000).toISOString() });
  const [r] = db.codeHoldClaim({ ids: [h.id] });
  assert.deepEqual([r.claimed, r.state], [false, 'expired'], 'the sweep closed it before the claim');
  assert.ok(db.codeHoldList({ view: 'pending' }).every((x) => x.id !== h.id));
  assert.equal(db.codeHoldFinish(h.id, 'expired'), null, 'expiring twice is a no-op');
});

test('a dry-run hold goes pending -> submitted on its click and sends nothing', () => {
  const h = db.codeHoldCreateDryRun({ minutes: 2 });
  assert.equal(h.state, 'pending');
  assert.ok(db.codeHoldList({ view: 'pending' }).some((x) => x.id === h.id), 'Pulse would see it');
  const [r] = db.codeHoldClaim({ ids: [h.id] });
  assert.deepEqual([r.claimed, r.state], [true, 'submitted']);
  assert.match(db.codeHoldGet(h.id).detail, /nothing was sent/);
  assert.equal(db.codeHoldClaim({ ids: [h.id] })[0].claimed, false, 'a second click does nothing');
});

test('a new run for the person expires the old held form', () => {
  const h = db.codeHoldCreate({ company: 'E', expiresAt: later(20) });
  assert.ok(db.codeHoldExpireForProfile(null) >= 1);
  assert.equal(db.codeHoldGet(h.id).state, 'expired');
});

// ---------------------------------------------------------------------------
// the tool: hold, pre-fill, wait for the click
// ---------------------------------------------------------------------------
function fakePage({ prompt = true, password = false, held = true, after = { thanks: true, refused: false, boxShown: false } } = {}) {
  const sets = []; const clicks = [];
  return {
    sets, clicks,
    text: async () => 'Tenstorrent Software Engineer, Scale Out. Security code: we emailed you a code.',
    evaluate: async (expr) => {
      if (expr.includes("querySelectorAll('input[type=password]')")) {
        if (password) return { ok: false, why: 'password' };
        return prompt ? { ok: true } : { ok: false, why: 'no-prompt' };
      }
      if (expr.includes('thanks:')) return after;
      if (expr.includes('isConnected') && expr.includes('length >= 4')) return held;
      const m = expr.match(/\)\(("[^"]*"|'')\)\s*$/);
      if (m) { sets.push(m[1] === "''" ? '' : JSON.parse(m[1])); return true; }
      return null;
    },
    readTree: async () => [],
    find: (q) => (q === 'submit' ? [{ ref: 'ref_9', name: 'Submit application' }] : []),
    click: async (ref) => { clicks.push(ref); },
  };
}

function belt(p, opts = {}) {
  const raised = []; let t = T0;
  const { onSleep, ...rest } = opts;
  const b = esc.makeEscalateTools({
    page: () => p, onBlock: (x) => raised.push(x),
    context: () => ({ url: 'https://job-boards.greenhouse.io/tenstorrent/jobs/4484179007' }),
    mailSources: () => [async () => [ghMail()]],
    clock: () => t, sleep: async (ms) => { t += ms; if (onSleep) onSleep(raised); },
    ...rest,
  });
  const tool = b.tools.find((x) => x.name === 'wait_for_email_code');
  return { raised, run: (args) => tool.run(args) };
}
const holdFor = (raised) => {
  const blk = raised.find((x) => x.kind === 'code_ready');
  return blk ? db.codeHoldByBlock(blk.id) : null;
};
const clickWhenReady = (raised) => { const h = holdFor(raised); if (h && h.state === 'pending') db.codeHoldClaim({ ids: [h.id], by: 'test' }); };

test('code is pre-filled, Submit waits for the click, then is pressed once', async () => {
  const p = fakePage();
  const b = belt(p, { onSleep: clickWhenReady });
  const out = await b.run({ company: 'Tenstorrent', title: 'Software Engineer, Scale Out' });
  assert.deepEqual(p.sets, [CODE], 'the code went straight into the box');
  assert.deepEqual(p.clicks, ['ref_9'], 'submit pressed once, after the click');
  assert.match(out, /^SUBMITTED after Pierre's click/);
  assert.ok(!out.includes(CODE), 'the model never sees the code');
  const h = holdFor(b.raised);
  assert.equal(h.state, 'submitted');
  assert.equal(h.ats, 'greenhouse');
  assert.ok(h.codeAt && h.clickedAt && h.finishedAt, 'the trial log has arrived, clicked and finished times');
  assert.equal(b.raised.find((x) => x.kind === 'code_ready').urgency, 'alert');
  const everything = JSON.stringify([db.codeHoldList({ view: 'all' }), db.aiBlockList({ status: 'all' })]);
  assert.ok(!everything.includes(CODE), 'no hold row or block stores the code');
});

test('no click: nothing is pressed, the box is cleared, the hold expires, the job is re-queued', async () => {
  const p = fakePage();
  const b = belt(p);
  const out = await b.run({ company: 'Tenstorrent' });
  assert.deepEqual(p.clicks, []);
  assert.deepEqual(p.sets, [CODE, ''], 'the code is wiped from the page on expiry');
  assert.match(out, /NOT SUBMITTED/);
  assert.equal(holdFor(b.raised).state, 'expired');
  assert.ok(b.raised.some((x) => x.kind === 'code_timeout'), 'a code_timeout block tells the keeper to re-queue');
});

test('the form is re-checked before pressing: gone means failed + re-queue, never a blind click', async () => {
  const p = fakePage({ held: false });
  const b = belt(p, { onSleep: clickWhenReady });
  const out = await b.run({ company: 'Tenstorrent' });
  assert.deepEqual(p.clicks, []);
  assert.equal(holdFor(b.raised).state, 'failed');
  assert.match(out, /form was gone/);
});

test('a refused (expired) code is recorded as failed and re-queued', async () => {
  const p = fakePage({ after: { thanks: false, refused: true, boxShown: true } });
  const b = belt(p, { onSleep: clickWhenReady });
  const out = await b.run({ company: 'Tenstorrent' });
  const h = holdFor(b.raised);
  assert.equal(h.state, 'failed');
  assert.match(h.detail, /refused the code/);
  assert.match(out, /refused the code/);
});

test('no matching mail: no fill, re-queued', async () => {
  const p = fakePage();
  const b = belt(p, { mailSources: () => [async () => [ghMail({ subject: 'Security code for your application to Mercury', body: 'Code:\n# 99999999\n' })]] });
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

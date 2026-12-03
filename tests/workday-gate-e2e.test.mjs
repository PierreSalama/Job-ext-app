// Workday employer gate, end to end through the real app server and a temp database:
// a queued Workday job is held by /queue/next until OK'd, then prepared once, then held for Pierre's 3 clicks, the
// employer endpoints record each step, and nothing else in the queue is affected.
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
const server = require(path.join(here, '..', 'app', 'src', 'server.js'));

let dir, srv, base, token;
test.before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jat-wdgate-e2e-'));
  db.open(dir);
  srv = await server.startServer(0, { userDataDir: dir });
  base = `http://127.0.0.1:${srv.address().port}`;
  token = server.getToken();
  db.patchSettings({ autoApply: {
    enabled: true, runAnytime: true, maxPerHour: 999, maxPerDay: 999, dailyCap: 0,
    minGapMinutes: 0, maxGapMinutes: 0, concurrency: 1, easyApplyOnly: false,
    keywords: [], excludeKeywords: [], excludeCompanies: [], locations: [], seniorityMax: '',
    requireKeywordMatch: false,
  } });
});
test.after(() => {
  try { server.stopServer(); } catch {}
  try { db.close(); } catch {}
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
});

const H = () => ({ 'X-JAT-Token': token, 'Content-Type': 'application/json' });
const get = async (p) => (await fetch(base + p, { headers: H() })).json();
const post = async (p, body = {}) => { const r = await fetch(base + p, { method: 'POST', headers: H(), body: JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
const LEDCOR = 'https://ledcor.wd3.myworkdayjobs.com/Ledcor_External/job/Whitby-ON/Project-Manager--Infrastructure_R31906';

function queue(url, title, company, source = 'workday') {
  const { job } = db.upsertJob({ title, company, jobUrl: url, source, status: 'saved', location: 'Whitby, ON' });
  const t = db.queueAdd(job.id, { force: true });
  assert.ok(t, 'task queued');
  return t;
}
const release = (id) => fetch(`${base}/queue/${id}`, { method: 'PATCH', headers: H(), body: JSON.stringify({ state: 'queued' }) });

test('a Workday job: held without an OK, then prepared, held for his 3 clicks, then applied', async () => {
  const wd = queue(LEDCOR, 'Project Manager, Infrastructure', 'Ledcor');

  // 1) No OK yet: held, and the reason names the OK.
  let r = await get('/queue/next');
  assert.equal(r.task, null, 'the Workday job is not handed out');
  assert.match(JSON.stringify(r.passedOver || ''), /workday-account: Ledcor needs Pierre's OK/i);
  assert.equal(db.queueGet(wd.id).state, 'queued', 'held, never skipped');
  let emp = await get('/workday/employers');
  assert.equal(emp.cards.length, 1);
  assert.equal(emp.cards[0].tenant, 'ledcor');
  assert.equal(emp.cards[0].action, 'ok-account');
  assert.equal(emp.standingOk, null);

  // 2) An OK without a name is refused; with one it is recorded.
  assert.equal((await post('/workday/employers/ledcor/approve', { label: 'Ledcor' })).status, 409);
  const ok = await post('/workday/employers/ledcor/approve', { label: 'Ledcor', by: 'Pierre (e2e test)' });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.employer.state, 'approved');

  // 3) OK'd: the job goes out ONCE in prepare-account mode, carrying only the email.
  r = await get('/queue/next');
  assert.ok(r.task, 'handed out to prepare the account');
  assert.equal(r.task.id, wd.id);
  assert.deepEqual({ ...r.context.workday, email: typeof r.context.workday.email },
    { mode: 'prepare-account', step: 'create', tenant: 'ledcor', label: 'Ledcor', email: 'string' });
  assert.doesNotMatch(JSON.stringify(r.context.workday), /password/i);
  assert.ok(db.getSettings().autoApply.workday.employers.ledcor.prepareDispatchedAt, 'in-flight mark recorded');
  await release(wd.id);
  r = await get('/queue/next');
  assert.equal(r.task, null, 'no second account page while the first is being prepared');
  assert.match(JSON.stringify(r.passedOver || ''), /being prepared by another task/);

  // 4) The extension reports the page ready: held for Pierre's 3 clicks, card says so.
  assert.equal((await post('/workday/employers/ledcor/prepared', { email: 'bad' })).status, 409);
  const pr = await post('/workday/employers/ledcor/prepared', { email: 'pierre@example.com' });
  assert.equal(pr.status, 200);
  assert.equal(pr.body.employer.state, 'prepared');
  assert.equal(pr.body.employer.accountEmail, 'pierre@example.com');
  assert.equal(pr.body.employer.passwordIn, 'chrome');
  r = await get('/queue/next');
  assert.equal(r.task, null);
  assert.match(JSON.stringify(r.passedOver || ''), /waiting on Pierre's 3 clicks/);
  emp = await get('/workday/employers');
  assert.equal(emp.cards[0].action, 'finish-account');
  assert.equal(emp.cards[0].accountEmail, 'pierre@example.com');

  // A sign-in at an employer with no OK (and no standing OK) is refused.
  assert.equal((await post('/workday/employers/slihrms/signed-in', { evidence: 'menu' })).status, 409);

  // 5) He clicked Create Account; the applier saw the menu: the job goes as a normal application.
  const si = await post('/workday/employers/ledcor/signed-in', { evidence: 'account menu visible' });
  assert.equal(si.body.employer.state, 'signed_in');
  assert.ok(si.body.employer.accountCreatedAt, 'account creation time recorded');
  r = await get('/queue/next');
  assert.ok(r.task, 'handed out once signed in');
  assert.equal(r.task.id, wd.id);
  assert.equal(r.context.workday.mode, 'apply');
  await release(wd.id);
  emp = await get('/workday/employers');
  assert.equal(emp.cards.length, 0, 'no card once signed in');

  // 6) Session expired: the next job prepares the SIGN IN page (the account exists), never a second account.
  await post('/workday/employers/ledcor/signed-out');
  r = await get('/queue/next');
  assert.ok(r.task);
  assert.deepEqual([r.context.workday.mode, r.context.workday.step], ['prepare-account', 'sign-in']);
  await release(wd.id);
  assert.equal(db.getSettings().autoApply.workday.employers.ledcor.approvedBy, 'Pierre (e2e test)', 'the OK survives');
});

test('a non-Workday job dispatches while Workday jobs are held, and carries no workday context', async () => {
  const other = queue('https://job-boards.greenhouse.io/acme/jobs/123', 'Project Manager', 'Acme', 'greenhouse');
  const r = await get('/queue/next');
  assert.ok(r.task, 'the gate holds Workday only');
  assert.equal(r.task.id, other.id);
  assert.equal(r.context.workday, null);
  db.queueDelete(other.id);
});

test('standing OK: any Workday employer is prepared; a failed prepare frees it; a verification email parks it', async () => {
  assert.equal((await post('/workday/standing-ok', {})).status, 409, 'must say who gave it');
  const so = await post('/workday/standing-ok', { by: 'Pierre (e2e test)' });
  assert.equal(so.status, 200);
  assert.equal(so.body.standingOk.by, 'Pierre (e2e test)');
  const gipi = queue('https://gipi.wd3.myworkdayjobs.com/Careers/job/Toronto/Developer_R2', 'Developer', 'GIPI');
  let r = await get('/queue/next');
  assert.ok(r.task);
  assert.equal(r.task.id, gipi.id);
  assert.deepEqual([r.context.workday.mode, r.context.workday.tenant], ['prepare-account', 'gipi']);
  await release(gipi.id);
  // the page could not be prepared: the in-flight mark clears so the next pick can try again
  const pf = await post('/workday/employers/gipi/prepare-failed', { why: 'no Create Account link' });
  assert.equal(pf.status, 200);
  assert.equal(db.getSettings().autoApply.workday.employers.gipi.prepareFailures, 1);
  r = await get('/queue/next');
  assert.equal(r.task && r.task.id, gipi.id, 'tried again after a failed prepare');
  await release(gipi.id);
  // Workday asked for an email verification: held for Pierre, counted
  await post('/workday/employers/gipi/prepared', { email: 'pierre@example.com' });
  const v = await post('/workday/employers/gipi/verify');
  assert.equal(v.body.employer.state, 'verify');
  assert.equal(v.body.employer.verifyCount, 1);
  r = await get('/queue/next');
  assert.equal(r.task, null);
  assert.match(JSON.stringify(r.passedOver || ''), /workday-verify: GIPI/);
  const emp = await get('/workday/employers');
  assert.equal(emp.cards.find((c) => c.tenant === 'gipi').action, 'verify');
  // withdrawing the standing OK is recorded
  const off = await post('/workday/standing-ok', { on: false });
  assert.equal(off.body.standingOk, null);
});

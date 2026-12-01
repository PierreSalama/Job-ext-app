// Workday employer gate, end to end through the real app server and a temp database:
// a queued Workday job is held by /queue/next until its employer is OK'd AND signed in, the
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

test('a Workday job is held until its employer is OKd and signed in; other jobs are not', async () => {
  const wd = queue(LEDCOR, 'Project Manager, Infrastructure', 'Ledcor');

  // 1) No OK yet: held, and the reason names the OK.
  let r = await get('/queue/next');
  assert.equal(r.task, null, 'the Workday job is not handed out');
  assert.match(JSON.stringify(r.passedOver || ''), /workday-account: ledcor needs Pierre's OK/);
  assert.equal(db.queueGet(wd.id).state, 'queued', 'held, never skipped');

  // One card for Ledcor.
  let emp = await get('/workday/employers');
  assert.equal(emp.cards.length, 1);
  assert.equal(emp.cards[0].tenant, 'ledcor');
  assert.equal(emp.cards[0].action, 'ok-account');

  // 2) An OK without a name is refused; with one it is recorded.
  assert.equal((await post('/workday/employers/ledcor/approve', { label: 'Ledcor' })).status, 409);
  const ok = await post('/workday/employers/ledcor/approve', { label: 'Ledcor', by: 'Pierre (e2e test)' });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.employer.state, 'approved');

  r = await get('/queue/next');
  assert.equal(r.task, null, 'still held: OK given but not signed in');
  assert.match(JSON.stringify(r.passedOver || ''), /workday-signin: Ledcor/);
  emp = await get('/workday/employers');
  assert.equal(emp.cards[0].action, 'sign-in');

  // A sign-in at an employer with no OK is refused.
  assert.equal((await post('/workday/employers/slihrms/signed-in', { evidence: 'menu' })).status, 409);

  // 3) Signed in: the job goes.
  const si = await post('/workday/employers/ledcor/signed-in', { evidence: 'account menu visible' });
  assert.equal(si.body.employer.state, 'signed_in');
  r = await get('/queue/next');
  assert.ok(r.task, 'handed out once signed in');
  assert.equal(r.task.id, wd.id);
  await release(wd.id);
  emp = await get('/workday/employers');
  assert.equal(emp.cards.length, 0, 'no card once signed in');

  // 4) Session expired: back to approved and held again.
  await post('/workday/employers/ledcor/signed-out');
  r = await get('/queue/next');
  assert.equal(r.task, null);
  assert.equal(db.getSettings().autoApply.workday.employers.ledcor.approvedBy, 'Pierre (e2e test)', 'the OK survives');
});

test('a non-Workday job dispatches while Workday jobs are held', async () => {
  const other = queue('https://job-boards.greenhouse.io/acme/jobs/123', 'Project Manager', 'Acme', 'greenhouse');
  const r = await get('/queue/next');
  assert.ok(r.task, 'the gate holds Workday only');
  assert.equal(r.task.id, other.id);
  await release(other.id);
});

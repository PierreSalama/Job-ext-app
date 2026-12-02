// The tracked résumés over the REAL server (GET /jobs/:id/documents, GET /application-documents/:id)
// and the apply-runner hooks that feed them: the run linked to its posting, write_resume recorded,
// attach_file stamping the PDF as sent.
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
const server = require(src('server.js'));
const db = require(src('db.js'));
const runner = require(src('ai/apply-runner.js'));

let dir, srv, base, token;
test.before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jat-apdocs-http-'));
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
const H = () => ({ 'X-JAT-Token': token });
const get = (p) => fetch(base + p, { headers: H() });
const mkJob = (title, company, url) => db.upsertJob({ title, company, source: 'greenhouse', status: 'started',
  jobUrl: url || `https://boards.greenhouse.io/${company.toLowerCase()}/jobs/${Math.random().toString(36).slice(2)}` }).job;

test('the application view lists the résumés for its job, and opens the text and the PDF', async () => {
  const job = mkJob('IT Support Analyst', 'Contoso');
  const pdf = path.join(dir, 'applications', 'contoso', 'PierreSalama_contoso.pdf');
  fs.mkdirSync(path.dirname(pdf), { recursive: true });
  fs.writeFileSync(pdf, '%PDF-1.4 contoso');
  const d = db.appDocAdd({ jobId: job.id, kind: 'resume', family: 'it', company: 'Contoso', pdfPath: pdf, sourceText: '<body>contoso résumé</body>', sizeBytes: 16 });

  const list = await (await get(`/jobs/${job.id}/documents`)).json();
  assert.equal(list.ok, true);
  assert.equal(list.items.length, 1);
  assert.equal(list.items[0].id, d.id);

  const one = await (await get(`/application-documents/${d.id}?text=1`)).json();
  assert.equal(one.document.sourceText, '<body>contoso résumé</body>');

  const raw = await get(`/application-documents/${d.id}?raw=1`);
  assert.equal(raw.status, 200);
  assert.equal(raw.headers.get('content-type'), 'application/pdf');
  assert.equal(await raw.text(), '%PDF-1.4 contoso');
});

test('the PDF route refuses anything that is not a recorded PDF inside the résumé folders', async () => {
  const job = mkJob('IT Analyst', 'Fabrikam');
  const outside = path.join(os.tmpdir(), `jat-outside-${Date.now()}.pdf`);
  fs.writeFileSync(outside, '%PDF outside');
  const a = db.appDocAdd({ jobId: job.id, pdfPath: outside, sourceText: 'x' });
  assert.equal((await get(`/application-documents/${a.id}?raw=1`)).status, 403);
  const html = path.join(dir, 'applications', 'f', 'body.html');
  fs.mkdirSync(path.dirname(html), { recursive: true });
  fs.writeFileSync(html, '<body>x</body>');
  const b = db.appDocAdd({ jobId: job.id, pdfPath: html, sourceText: 'x' });
  assert.equal((await get(`/application-documents/${b.id}?raw=1`)).status, 403);
  const c = db.appDocAdd({ jobId: job.id, sourceText: 'text only' });
  assert.equal((await get(`/application-documents/${c.id}?raw=1`)).status, 403);
  const gone = path.join(dir, 'applications', 'gone.pdf');
  const e = db.appDocAdd({ jobId: job.id, pdfPath: gone, sourceText: 'x' });
  assert.equal((await get(`/application-documents/${e.id}?raw=1`)).status, 410);
  assert.equal((await get('/application-documents/adoc_nope')).status, 404);
  fs.rmSync(outside, { force: true });
});

test('the routes are behind the token like the rest of the API', async () => {
  const r = await fetch(`${base}/jobs/x/documents`);
  assert.notEqual(r.status, 200);
});

test('an apply run finds its posting from the url in the goal', () => {
  const url = `https://job-boards.greenhouse.io/northwind/jobs/${Date.now()}`;
  const job = mkJob('Systems Administrator', 'Northwind', url);
  const t = runner._tracking;
  assert.equal(t.jobForGoal(`Apply to this posting: ${url}. Use my résumé.`).id, job.id);
  assert.equal(t.jobForGoal('apply to something with no link'), null);
});

test('the run is linked to its job at the first step, and its résumé lands on the job', () => {
  const job = mkJob('IT Support Specialist', 'Tailspin');
  const profile = db.listProfiles()[0] || db.saveProfile({ name: 'P', data: {} });
  const runId = db.aiRunCreate({ profileId: profile.id, goal: 'apply', autonomy: 'auto' });
  const t = runner._tracking;
  t.linkRunToJob(runId, job);
  const row = t.recordResume({ kind: 'resume', company: 'Tailspin', pdfPath: path.join(dir, 'applications', 'tailspin', 'P.pdf'), sourceText: '<body>t</body>', sizeBytes: 5 }, job, { runId });
  assert.equal(row.jobId, job.id);
  assert.equal(row.runId, runId);
  assert.equal(row.family, 'it');
  assert.equal(db.appDocsForJob(job.id).length, 1);
});

test('attach_file stamps the PDF as sent only when the attach worked', async () => {
  const job = mkJob('IT Analyst', 'Woodgrove');
  const pdf = path.join(dir, 'applications', 'woodgrove', 'PierreSalama_woodgrove.pdf');
  db.appDocAdd({ jobId: job.id, pdfPath: pdf, sourceText: 'w' });
  let ok = true;
  const tools = runner._tracking.markSentOnAttach([
    { name: 'attach_file', args: ['ref', 'file'], run: async ({ file }) => (ok ? `attached ${path.basename(file)}` : 'error: no file input at that ref') },
    { name: 'click', run: async () => 'clicked' },
  ]);
  ok = false;
  await tools[0].run({ ref: 'r1', file: pdf });
  assert.equal(db.appDocsForJob(job.id)[0].sentAt, null, 'a failed attach is not a send');
  ok = true;
  assert.equal(await tools[0].run({ ref: 'r1', file: pdf }), 'attached PierreSalama_woodgrove.pdf');
  assert.ok(db.appDocsForJob(job.id)[0].sentAt);
  assert.equal(await tools[1].run({}), 'clicked', 'other tools are untouched');
});

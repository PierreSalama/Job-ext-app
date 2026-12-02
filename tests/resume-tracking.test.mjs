// EVERY TAILORED RÉSUMÉ IS KEPT AND LINKED TO ITS APPLICATION (Pierre, 2 Dec 2026): "be able to
// track those resumes to be able to see them later". One application_documents row per résumé
// written: the PDF path, the exact source text, a hash, which job it was for, and when it was sent.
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
const db = require(src('db.js'));

let dir;
test.before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jat-apdocs-')); db.open(dir); });
test.after(() => { try { db.close(); fs.rmSync(dir, { recursive: true, force: true }); } catch {} });

const mkJob = (title = 'IT Analyst', company = 'Acme') => db.upsertJob({ title, company, source: 'greenhouse', status: 'started', jobUrl: `https://boards.greenhouse.io/${company.toLowerCase()}/jobs/${Math.random().toString(36).slice(2)}` }).job;

test('the migration creates application_documents', () => {
  const cols = db._rawAll ? null : null;
  void cols;
  const row = db.appDocAdd({ jobId: mkJob().id, kind: 'resume', sourceText: '<body>x</body>' });
  assert.ok(row && row.id.startsWith('adoc'));
});

test('a résumé recorded with a jobId is listed on that job, with its hash and text', () => {
  const job = mkJob('Systems Administrator', 'Contoso');
  const r = db.appDocAdd({ jobId: job.id, kind: 'resume', family: 'it', baseName: 'it-base.pdf', company: 'Contoso', pdfPath: 'C:/x/Contoso.pdf', bodyPath: 'C:/x/body.html', sourceText: '<body>Résumé for Contoso</body>', sizeBytes: 1234 });
  const items = db.appDocsForJob(job.id);
  assert.equal(items.length, 1);
  assert.equal(items[0].id, r.id);
  assert.equal(items[0].family, 'it');
  assert.equal(items[0].sha256.length, 64);
  assert.equal(items[0].sourceText, undefined, 'the list leaves the text out');
  assert.equal(db.appDocGet(r.id, { withText: true }).sourceText, '<body>Résumé for Contoso</body>');
});

test('a résumé written inside an AI run is linked to the job the run is for', () => {
  const job = mkJob('IT Support Analyst', 'Fabrikam');
  const profile = db.listProfiles()[0] || db.saveProfile({ name: 'P', data: {} });
  const run = db.aiRunCreate({ profileId: profile.id, goal: 'apply', autonomy: 'auto' });
  const runId = run.id || run;
  db.aiRunLinkJob(runId, job.id);
  db.appDocAdd({ runId, kind: 'resume', company: 'Fabrikam', pdfPath: 'C:/y/Fabrikam.pdf', sourceText: '<body>f</body>' });
  const items = db.appDocsForJob(job.id);
  assert.equal(items.length, 1);
  assert.equal(items[0].jobId, job.id, 'job_id resolved from the run at insert time');
});

test('a run linked to its job AFTER the résumé was written still shows it (read-time join)', () => {
  const job = mkJob('Network Administrator', 'Tailspin');
  const profile = db.listProfiles()[0];
  const run = db.aiRunCreate({ profileId: profile.id, goal: 'apply', autonomy: 'auto' });
  const runId = run.id || run;
  db.appDocAdd({ runId, kind: 'resume', company: 'Tailspin', pdfPath: 'C:/z/Tailspin.pdf', sourceText: '<body>t</body>' });
  assert.equal(db.appDocsForJob(job.id).length, 0);
  db.aiRunLinkJob(runId, job.id);
  assert.equal(db.appDocsForJob(job.id).length, 1);
});

test('attaching the PDF marks it SENT, once', () => {
  const job = mkJob('IT Analyst', 'Northwind');
  db.appDocAdd({ jobId: job.id, kind: 'resume', pdfPath: 'C:/n/Northwind.pdf', sourceText: '<body>n</body>' });
  assert.equal(db.appDocsForJob(job.id)[0].sentAt, null);
  assert.equal(db.appDocMarkSent('C:/n/Northwind.pdf'), 1);
  const first = db.appDocsForJob(job.id)[0].sentAt;
  assert.ok(first);
  assert.equal(db.appDocMarkSent('C:/n/Northwind.pdf'), 0, 'already sent, not re-stamped');
  assert.equal(db.appDocMarkSent('C:\\n\\Northwind.pdf'), 0, 'backslash form is the same file and already sent');
  assert.equal(db.appDocsForJob(job.id)[0].sentAt, first);
});

test('deleting the job keeps the résumé row (job_id set to null), the file record is never lost', () => {
  const job = mkJob('IT Analyst', 'Woodgrove');
  const r = db.appDocAdd({ jobId: job.id, kind: 'resume', pdfPath: 'C:/w/W.pdf', sourceText: '<body>w</body>' });
  db.deleteJob(job.id);
  const kept = db.appDocGet(r.id, { withText: true });
  assert.ok(kept);
  assert.equal(kept.jobId, null);
});

test('write_resume records the résumé it renders (record hook)', async () => {
  const { makeDocumentTools } = require(src('ai/tools/documents.js'));
  const recorded = [];
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jat-wr-rec-'));
  const docs = require(src('ai/tools/documents.js'));
  const tools = makeDocumentTools({ root, record: (d) => recorded.push(d), render: async (_h, pdf) => { fs.writeFileSync(pdf, '%PDF-1.4 test'); return 13; } }).tools;
  const wr = tools.find((t) => t.name === 'write_resume');
  const body = '<body><h2>Experience</h2><p>x</p><h2>Education</h2><p>y</p></body>';
  const out = await wr.run({ company: 'Acme Corp', bodyHtml: body });
  assert.match(out, /résumé written and rendered/);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].company, 'Acme Corp');
  assert.equal(recorded[0].sourceText, body);
  assert.ok(fs.existsSync(recorded[0].pdfPath));
  assert.equal(recorded[0].sizeBytes, 13);
  void docs;
});

test('backfill links an existing per-application folder to its one matching job', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jat-bf-'));
  const job = mkJob('Software Engineer', 'Ritual Labs');
  const f = path.join(root, 'ritual-labs');
  fs.mkdirSync(f);
  fs.writeFileSync(path.join(f, 'body.html'), '<body>ritual</body>');
  fs.writeFileSync(path.join(f, 'PierreSalama_rituallabs.pdf'), '%PDF');
  const g = path.join(root, 'nobody-matches');
  fs.mkdirSync(g);
  fs.writeFileSync(path.join(g, 'body.html'), '<body>?</body>');
  const r = db.appDocsBackfill(root);
  assert.equal(r.linked, 1);
  assert.equal(r.unmatched, 1);
  const items = db.appDocsForJob(job.id);
  assert.equal(items.length, 1);
  assert.match(items[0].pdfPath, /PierreSalama_rituallabs\.pdf$/);
  assert.equal(db.appDocsBackfill(root).linked, 0, 'running it again adds nothing');
});

test('backfill prefers the job he applied to, and leaves a folder whose role words fit no title unlinked', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jat-bf2-'));
  const mk = (title, status, submittedAt) => db.upsertJob({ title, company: 'Quillfeather Inc.', source: 'greenhouse', status,
    jobUrl: `https://boards.greenhouse.io/quill/jobs/${Math.random().toString(36).slice(2)}` }).job;
  mk('Senior Staff Engineer', 'started');
  const applied = mk('Software Developer', 'submitted');
  mk('Data Scientist', 'started');
  for (const name of ['quillfeather', 'quillfeather-devprod-ai']) {
    fs.mkdirSync(path.join(root, name));
    fs.writeFileSync(path.join(root, name, 'PierreSalama_Quill.html'), '<body>q</body>');
    fs.writeFileSync(path.join(root, name, 'PierreSalama_Quill.pdf'), '%PDF');
  }
  const r = db.appDocsBackfill(root);
  assert.equal(r.linked, 1, 'Inc. is ignored and the one submitted job wins');
  assert.equal(db.appDocsForJob(applied.id).length, 1);
  const odd = r.details.find((d) => d.folder === 'quillfeather-devprod-ai');
  assert.match(odd.result, /no title has/);
});

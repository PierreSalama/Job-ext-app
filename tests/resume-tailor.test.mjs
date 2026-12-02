// Per-job scorer and assembler (plan v2 chunk D): track from the title, blocks ranked against the
// posting, one page, every standard checked, the reason for each block and a fit score recorded,
// and nothing usable until every check passes and every block is approved by Pierre.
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
const { BLOCKS } = require(src('resume/blocks.js'));
const { CHECKS } = require(src('resume/standards.js'));
const { tailorForJob, postingKeywords, loadCorpus } = require(src('resume/tailor.js'));
const db = require(src('db.js'));
const server = require(src('server.js'));

const CORPUS = BLOCKS.map((b) => b.text).join(' ');
const fakeMeasure = async (html) => {
  const n = (html.match(/<li /g) || []).length;
  const pt = Number(html.match(/font-size: ([\d.]+)pt; line-height/)[1]);
  return { fill: (0.4 + n * 0.05) * (pt / 9.2) };
};
const onePage = async () => ({ pages: 1 });
const ALL = { documents: { resumeBlocksApproved: BLOCKS.map((b) => b.id) } };
const IT_JOB = { title: 'IT Support Analyst', description: 'Support Microsoft 365 users, two-factor authentication, onboarding, documentation, PowerShell scripting and help desk tickets.' };

test('an IT posting gets the IT track, a fit score, a reason per block and the full checklist', async () => {
  const r = await tailorForJob(IT_JOB, { measure: fakeMeasure, print: onePage, corpus: CORPUS, settings: ALL });
  assert.equal(r.track, 'it');
  assert.ok(Number.isInteger(r.fitScore) && r.fitScore >= 0 && r.fitScore <= 100, `fit ${r.fitScore}`);
  assert.ok(r.blocks.length > 5 && r.blocks.every((b) => b.id && b.reason), 'every block carries its reason');
  assert.ok(r.blocks.some((b) => /matches the posting/.test(b.reason)), 'at least one bullet was picked for the posting');
  assert.equal(r.checklist.length, CHECKS.length);
  assert.ok(r.checklist.every((c) => c.pass), JSON.stringify(r.checklist.filter((c) => !c.pass)));
  assert.equal(r.ok, true, r.problems.join(' | '));
  assert.equal(r.layout.pages, 1);
  assert.ok(r.layout.fill >= 0.95 && r.layout.fill <= 1);
  assert.ok(!/<[a-z]/i.test(r.text), 'text is plain');
});

test('refused while blocks are unapproved (today: none are), and it names them', async () => {
  const r = await tailorForJob(IT_JOB, { measure: fakeMeasure, print: onePage, corpus: CORPUS, settings: {} });
  assert.equal(r.ok, false);
  assert.ok(r.problems.some((p) => /not approved yet/.test(p)));
  assert.ok(r.checklist.every((c) => c.pass), 'the writing itself still passes');
  const part = await tailorForJob(IT_JOB, { measure: fakeMeasure, print: onePage, corpus: CORPUS,
    settings: { documents: { resumeBlocksApproved: ALL.documents.resumeBlocksApproved.slice(0, 3) } } });
  assert.equal(part.ok, false, 'approving a few blocks is not enough');
});

test('refused when the printed page count was not checked, or the export is not loaded', async () => {
  const noPrint = await tailorForJob(IT_JOB, { measure: fakeMeasure, corpus: CORPUS, settings: ALL });
  assert.equal(noPrint.ok, false);
  assert.ok(noPrint.problems.some((p) => /one-page-fill: the printed PDF page count was not checked/.test(p)));
  const twoPages = await tailorForJob(IT_JOB, { measure: fakeMeasure, print: async () => ({ pages: 2 }), corpus: CORPUS, settings: ALL });
  assert.ok(twoPages.problems.some((p) => /renders to 2 pages/.test(p)));
  const noCorpus = await tailorForJob(IT_JOB, { measure: fakeMeasure, print: onePage, corpus: '', settings: ALL });
  assert.equal(noCorpus.ok, false);
  assert.ok(noCorpus.problems.some((p) => /corpus not loaded/.test(p)));
});

test('track follows the title; unknown titles fall back to the developer track', async () => {
  const dev = await tailorForJob({ title: 'Full Stack Developer', description: 'React, Node.js, TypeScript' }, { measure: fakeMeasure, print: onePage, corpus: CORPUS });
  assert.equal(dev.track, 'dev');
  const other = await tailorForJob({ title: 'Barista', description: '' }, { measure: fakeMeasure, print: onePage, corpus: CORPUS });
  assert.equal(other.track, 'dev');
  assert.equal(other.fitScore, null, 'no recognisable keyword means no score, not a fake 0 or 100');
});

test('posting keywords come only from what the library can speak to', () => {
  const kws = postingKeywords('We need Active Directory, CI/CD, Kubernetes and Cobol. Rapid description of the shipping role.');
  assert.ok(kws.includes('active directory') && kws.includes('ci/cd'));
  assert.ok(!kws.includes('cobol') && !kws.includes('kubernetes'));
  assert.ok(!kws.includes('ip') && !kws.includes('api'), 'whole words only: no ip in description, no api in rapid');
});

test('loadCorpus takes a configured folder first and returns nothing (not a crash) when none exists', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jat-corpus-'));
  fs.writeFileSync(path.join(dir, 'a.md'), 'Rolled 2FA out to 34 users.');
  assert.equal(loadCorpus(dir).dir, dir);
  assert.match(loadCorpus(dir).text, /34 users/);
  assert.deepEqual(loadCorpus([path.join(dir, 'missing')]), { dir: null, text: '' });
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---- database + HTTP ----
let dir, srv, base, token;
test.before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jat-tailor-'));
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
const mkJob = (title, company) => db.upsertJob({ title, company, source: 'greenhouse', status: 'started',
  jobUrl: `https://boards.greenhouse.io/${company.toLowerCase()}/jobs/${Math.random().toString(36).slice(2)}` }).job;
const post = (p, body) => fetch(base + p, { method: 'POST', headers: { 'X-JAT-Token': token, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

test('application_documents keeps the fit score, blocks, checklist and standards version', async () => {
  const job = mkJob('IT Analyst', 'Contoso');
  const r = await tailorForJob(IT_JOB, { measure: fakeMeasure, print: onePage, corpus: CORPUS, settings: ALL });
  const row = db.appDocAdd({ jobId: job.id, kind: 'resume', family: r.track, sourceText: r.text, fitScore: r.fitScore,
    blocks: r.blocks, checklist: r.checklist, standardsVersion: r.standardsVersion });
  const back = db.appDocGet(row.id);
  assert.equal(back.fitScore, r.fitScore);
  assert.deepEqual(back.blocks, r.blocks);
  assert.equal(back.checklist.length, CHECKS.length);
  assert.equal(back.standardsVersion, r.standardsVersion);
  const old = db.appDocAdd({ jobId: job.id, kind: 'resume', sourceText: 'x' });
  assert.equal(old.fitScore, null); assert.equal(old.blocks, null); assert.equal(old.checklist, null); assert.equal(old.standardsVersion, null);
});

test('POST /resume/library/tailor: 404 for an unknown job', async () => {
  const res = await post('/resume/library/tailor', { jobId: 'nope' });
  assert.equal(res.status, 404);
});

const chrome = (() => { try { return require(src('browser/cdp.js')).findChrome(); } catch { return null; } })();
test('POST /resume/library/tailor in real Chrome: one printed page, full checklist, NOT saved while gated', { skip: !chrome && 'Chrome not installed' }, async () => {
  const job = mkJob('IT Support Analyst', 'Fabrikam');
  const res = await post('/resume/library/tailor', { jobId: job.id, save: true });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body).slice(0, 400));
  assert.equal(body.track, 'it');
  assert.equal(body.layout.pages, 1, 'printed PDF is one page');
  assert.ok(body.layout.fill >= 0.95 && body.layout.fill <= 1, `fill ${body.layout.fill}`);
  assert.ok(fs.existsSync(body.pdfPath), 'the PDF was printed');
  assert.equal(body.checklist.length, CHECKS.length);
  assert.equal(body.ok, true, 'the preview was built');
  assert.equal(body.usable, false, 'no block is approved yet');
  assert.equal(body.saved, null);
  assert.ok(body.notSaved);
  assert.equal(db.appDocsForJob(job.id).length, 0, 'nothing recorded as sent');
  assert.equal(body.html, undefined, 'html only on request');
});

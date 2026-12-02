// TAILORED RÉSUMÉS MAY ONLY SAY WHAT HIS FACTS SAY (Pierre, 2 Dec 2026), and IT / hybrid jobs
// start from the base résumé he approved for that family.
//
// The fixture résumé below is synthetic (a made-up candidate), so the suite carries no personal
// data. The shapes match his real résumé: <h3>Employer &middot; Title</h3>, "15+", "$0", "3.8".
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
const gate = require(src('resume/fact-gate.js'));

const FACTS_RESUME = `<body><h1>Alex Doe</h1><p>Toronto, ON &middot; (416) 555-0100</p>
<h2>Summary</h2><p>Full-stack developer, TypeScript, Node.js, React and Python, REST APIs, PostgreSQL.</p>
<h2>Experience</h2>
<h3>Northwind &middot; Full-Stack Developer</h3><p class="meta">Toronto, ON &middot; January 2024 to Present</p>
<ul><li>Primary developer of a <strong>15+ app</strong> platform (14 Electron/React desktop apps).</li>
<li>CI/CD on a $0 budget with GitHub Actions on self-hosted runners, Docker.</li></ul>
<h2>Education</h2><p>BSc Computer Science, 2020 to 2024, GPA 3.8</p></body>`;
const facts = gate.buildFactBase([FACTS_RESUME, 'skills: Pandas, AWS']);

const tailored = (extra = '', h3 = 'Northwind &middot; Full-Stack Developer') => `<body><h1>Alex Doe</h1>
<p>Toronto, ON &middot; (416) 555-0100</p><h2>Summary</h2><p>React and TypeScript developer. ${extra}</p>
<h2>Experience</h2><h3>${h3}</h3><p>January 2024 to Present</p>
<ul><li>Built 14 Electron/React desktop apps in a 15+ app platform, CI/CD on a $0 budget.</li></ul>
<h2>Education</h2><p>BSc Computer Science, 2020 to 2024, GPA 3.8</p></body>`;

test('a reworded résumé built only from the facts passes', () => {
  const r = gate.checkResume(tailored('Python, Pandas and AWS for data work.'), facts);
  assert.deepEqual(r.violations, []);
  assert.equal(r.ok, true);
});

test('an invented SKILL is refused, by name', () => {
  const r = gate.checkResume(tailored('Kubernetes, Terraform and Okta administration.'), facts);
  assert.equal(r.ok, false);
  const skills = r.violations.filter((v) => v.kind === 'skill').map((v) => v.value).sort();
  assert.deepEqual(skills, ['Kubernetes', 'Okta', 'Terraform']);
  assert.match(gate.report(r), /skill: Kubernetes/);
});

test('an invented NUMBER is refused ("5+ years", "40% faster")', () => {
  const r = gate.checkResume(tailored('5+ years of experience, made builds 40% faster.'), facts);
  const nums = r.violations.filter((v) => v.kind === 'number').map((v) => v.value).sort();
  assert.deepEqual(nums, ['40', '5']);
});

test('an invented EMPLOYER or TITLE in Experience is refused', () => {
  const r = gate.checkResume(tailored('', 'Northwind &middot; Senior Systems Administrator'), facts);
  assert.equal(r.ok, false);
  assert.ok(r.violations.some((v) => v.kind === 'employer-or-title' && /senior systems administrator/.test(v.value)));
  const r2 = gate.checkResume(tailored('', 'Contoso &middot; Full-Stack Developer'), facts);
  assert.ok(r2.violations.some((v) => v.value === 'contoso'));
});

test('ordinary words are not skills ("go", "spring", "exchange", "workday", "helm" of a project)', () => {
  const r = gate.checkResume(tailored('Ready to go, every workday, spring or fall, I exchange ideas and express them.'), facts);
  assert.deepEqual(r.violations.filter((v) => v.kind === 'skill'), []);
});

test('Java is not JavaScript, and React Native is not React', () => {
  const f = gate.buildFactBase(['JavaScript and React developer']);
  assert.deepEqual(gate.checkResume('<p>JavaScript, React</p>', f).violations, []);
  assert.deepEqual(gate.checkResume('<p>Java</p>', f).violations.map((v) => v.value), ['Java']);
  assert.deepEqual(gate.checkResume('<p>React Native</p>', f).violations.map((v) => v.value), ['React Native']);
});

test('a confirmed fact (documents.confirmedFacts) is accepted', () => {
  const f = gate.buildFactBase([FACTS_RESUME, 'HTML']);
  assert.equal(gate.checkResume(tailored('HTML and CSS.'), gate.buildFactBase([FACTS_RESUME])).ok, false);
  assert.deepEqual(gate.checkResume(tailored('HTML.'), f).violations, []);
});

test('no facts loaded means nothing can be verified, so it FAILS CLOSED', () => {
  const r = gate.checkResume(tailored(), gate.buildFactBase([]));
  assert.equal(r.ok, false);
  assert.equal(r.violations[0].kind, 'facts');
});

test('the career export is read, capped, and only text formats', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jat-export-'));
  fs.writeFileSync(path.join(dir, 'roles.md'), 'Administered Microsoft 365 for 40 users');
  fs.writeFileSync(path.join(dir, 'photo.png'), 'not text');
  fs.mkdirSync(path.join(dir, 'sub'));
  fs.writeFileSync(path.join(dir, 'sub', 'notes.txt'), 'Intune enrolment');
  const e = gate.readCareerExport(dir);
  assert.equal(e.texts.length, 2);
  assert.equal(gate.readCareerExport(path.join(dir, 'missing')).texts.length, 0);
  const f = gate.buildFactBase([FACTS_RESUME, ...e.texts]);
  assert.deepEqual(gate.checkResume(tailored('Microsoft 365 and Intune for 40 users.'), f).violations, []);
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---- write_resume refuses what the gate refuses ------------------------------------------------

test('write_resume guard: invented skill refused, clean résumé allowed', () => {
  const { makeDocumentTools } = require(src('ai/tools/documents.js'));
  const tools = makeDocumentTools({ root: fs.mkdtempSync(path.join(os.tmpdir(), 'jat-wr-')), facts: () => facts }).tools;
  const wr = tools.find((t) => t.name === 'write_resume');
  const bad = wr.guard({ company: 'Acme', bodyHtml: tailored('Kubernetes clusters.') });
  assert.match(bad, /^refused, fact check FAILED/);
  assert.match(bad, /Kubernetes/);
  assert.equal(wr.guard({ company: 'Acme', bodyHtml: tailored('Python and Pandas.') }), null);
});

test('write_resume without a facts source behaves exactly as before (no gate)', () => {
  const { makeDocumentTools } = require(src('ai/tools/documents.js'));
  const wr = makeDocumentTools({ root: os.tmpdir() }).tools.find((t) => t.name === 'write_resume');
  assert.equal(wr.guard({ company: 'Acme', bodyHtml: tailored('Kubernetes clusters.') }), null);
});

// ---- base picker, my_resume and the autofill bundle against a real temp DB -------------------------

const db = require(src('db.js'));
let dir;
test.before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jat-basepick-')); db.open(dir); });
test.after(() => { try { db.close(); fs.rmSync(dir, { recursive: true, force: true }); } catch {} });

test('IT and hybrid jobs get their base; dev and unconfigured families keep the default', () => {
  const picker = require(src('resume/base-picker.js'));
  const def = db.addDocument({ name: 'dev.pdf', role: 'resume', filePath: '', textContent: 'DEV RESUME TEXT', isDefault: true });
  const it = db.addDocument({ name: 'it-base.pdf', role: 'resume', filePath: '', textContent: 'IT BASE TEXT' });
  db.patchSettings({ autoApply: { resumeByFamily: { it: it.id } } });
  assert.equal(picker.resumeForJob(db, { title: 'Systems Administrator' }).doc.id, it.id);
  assert.equal(picker.resumeForJob(db, { title: 'Systems Administrator' }).basis, 'it base');
  assert.equal(picker.resumeForJob(db, { title: 'React Developer' }).doc.id, def.id);
  assert.equal(picker.resumeForJob(db, { title: 'IT Developer' }).doc.id, def.id, 'hybrid not configured -> default');
  db.patchSettings({ autoApply: { resumeByFamily: { it: 'doc_missing' } } });
  assert.equal(picker.resumeForJob(db, { title: 'Systems Administrator' }).doc.id, def.id, 'a missing base falls back');
  db.patchSettings({ autoApply: { resumeByFamily: { it: it.id } } });
});

test('my_resume(jobTitle) hands the agent the IT base for an IT posting, the default otherwise', () => {
  const { makeJatTools } = require(src('ai/tools/jat.js'));
  const mr = makeJatTools({}).tools.find((t) => t.name === 'my_resume');
  assert.match(mr.run({ jobTitle: 'IT Support Analyst' }), /IT BASE TEXT/);
  assert.match(mr.run({ jobTitle: 'IT Support Analyst' }), /approved it base/);
  assert.match(mr.run({ jobTitle: 'Frontend Developer' }), /DEV RESUME TEXT/);
  assert.match(mr.run({}), /DEV RESUME TEXT/);
});

test('the extension bundle uploads the IT base for an IT job (queueNext)', async () => {
  const server = require(src('server.js'));
  for (const st of ['queued', 'scheduled', 'running']) for (const t of db.queueList({ state: st })) db.queuePatch(t.id, { state: 'skipped', lastError: 'test cleanup' });
  db.patchSettings({ autoApply: {
    enabled: true, runAnytime: true, windowStart: '', windowEnd: '', maxPerDay: 999, maxPerHour: 999, dailyCap: 0,
    minGapMinutes: 0, maxGapMinutes: 0, concurrency: 1, easyApplyOnly: false, safety: { enabled: false },
    keywords: [], excludeKeywords: [], requireKeywordMatch: false, seniorityMax: 'any', payCheckFamilies: [],
  } });
  const job = db.upsertJob({ title: 'Systems Administrator', company: 'Acme', source: 'greenhouse', status: 'started', jobUrl: `https://boards.greenhouse.io/acme/jobs/${Date.now()}` }).job;
  db.queueAdd(job.id, { mode: 'auto' });
  const r = await server.queueNext();
  assert.ok(r.task, 'dispatched');
  const wanted = db.getSettings().autoApply.resumeByFamily.it;
  const sent = r.context && r.context.resume;
  assert.ok(sent, 'the dispatch context carries a résumé');
  assert.equal(sent.id, wanted);
});

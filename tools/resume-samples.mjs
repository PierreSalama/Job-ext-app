// Build the résumé samples Pierre approves in bulk (plan v2): one per track, each fitted to exactly
// one Letter page at >= 95% fill in real Chrome, printed to PDF, and checked against every
// standard. Nothing is sent anywhere; files land in --out.
//   node tools/resume-samples.mjs --corpus <career-export folder> --out <folder>
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { fit, build } = require('../app/src/resume/assemble.js');
const { runStandards } = require('../app/src/resume/standards.js');
const { measureFill, pdfPages } = require('../app/src/resume/measure.js');
const { renderPdf } = require('../app/src/ai/tools/documents.js');
const cdp = require('../app/src/browser/cdp.js');

const arg = (k) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : null; };
const corpusDir = arg('--corpus'); const out = arg('--out');
if (!corpusDir || !out) { console.error('usage: --corpus <dir> --out <dir>'); process.exit(2); }
const corpus = fs.readdirSync(corpusDir).filter((f) => f.endsWith('.md')).map((f) => fs.readFileSync(path.join(corpusDir, f), 'utf8')).join('\n')
  + (fs.existsSync(path.join(corpusDir, 'raw', 'prior-evidence', 'pierre-resume-kit-2026-09-05.md'))
    ? fs.readFileSync(path.join(corpusDir, 'raw', 'prior-evidence', 'pierre-resume-kit-2026-09-05.md'), 'utf8') : '');
const chrome = cdp.findChrome();
if (!chrome) { console.error('Chrome not found'); process.exit(2); }
fs.mkdirSync(out, { recursive: true });

// A typical posting per track, so the ranking has something to rank against.
const POSTINGS = {
  dev: 'Full Stack Developer. React, TypeScript, Node.js, SQL, CI/CD with GitHub Actions, testing, desktop and web apps.',
  it: 'IT Support Analyst. Help desk and service desk, Windows desktop support, Active Directory, Microsoft 365, backup and disaster recovery, Linux server, security and MFA.',
  hybrid: 'Systems Analyst / IT Developer. Internal tools and automation, Linux and Windows servers, backup, MFA and security, CI/CD, MySQL, Python and TypeScript.',
};
const measure = (html) => measureFill(html, chrome);
const report = [];
for (const family of ['dev', 'it', 'hybrid']) {
  const { doc, layout } = await fit(family, measure, { jobText: POSTINGS[family] });
  const htmlPath = path.join(out, `PierreSalama_sample_${family}.html`);
  const pdfPath = path.join(out, `PierreSalama_sample_${family}.pdf`);
  fs.writeFileSync(htmlPath, doc.html);
  await renderPdf(htmlPath, pdfPath);
  const pages = pdfPages(pdfPath);
  const std = runStandards({ ...doc, corpus, layout: { ...layout, pages } });
  report.push({ family, pages, fill: Number(layout.fill.toFixed(4)), fontPt: layout.fontPt, bullets: layout.bulletCount, blocks: doc.blockIds,
    standards: std.version, pass: std.pass, failed: std.results.filter((r) => !r.pass) });
  console.log(`${family}: pages=${pages} fill=${(layout.fill * 100).toFixed(1)}% font=${layout.fontPt}pt bullets=${layout.bulletCount} standards v${std.version} ${std.pass ? 'PASS' : 'FAIL'}`);
  for (const r of std.results.filter((x) => !x.pass)) console.log(`   x ${r.id}: ${r.problems.join(' | ')}`);
}
fs.writeFileSync(path.join(out, 'samples-report.json'), JSON.stringify({ at: new Date().toISOString(), report }, null, 1));
process.exit(report.every((r) => r.pass) ? 0 : 1);

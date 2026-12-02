'use strict';
// PER-JOB SCORER AND ASSEMBLER (plan v2, chunk D).
//
// For one posting: decide the track from the title, rank the library's blocks against the posting,
// fit them to one page (assemble.fit), run every writing standard, and return the résumé together
// with WHY each block was picked, a fit score, and the full checklist. The caller stores all of it
// on application_documents, so Pierre can later see exactly what went out and why.
//
// REFUSES (ok:false) unless every standard passes, and, when approvedOnly (the default), unless
// every block it picked is one Pierre approved. Approval lives in settings
// documents.resumeBlocksApproved (block ids); nothing here approves anything.

const fs = require('fs');
const path = require('path');
const { BLOCKS } = require('./blocks');
const { fit, kwHit } = require('./assemble');
const { runStandards, plain } = require('./standards');
const { roleFamily } = require('../role-family');

// Where the career export lives (Pierre moved it 2 Dec 2026). The first readable one wins; the
// numbers standard needs its text, and without it the résumé is refused rather than unchecked.
const EXPORT_DIRS = [
  'D:\\People\\Friends and Family\\Pierre\\my personal backup\\important\\career-export',
  'C:\\Users\\pierr\\.claude\\career-export-archive\\2026-12-02',
  'C:\\Builds\\radio\\career-export',
];
function loadCorpus(dirs = EXPORT_DIRS) {
  if (typeof dirs === 'string') dirs = [dirs, ...EXPORT_DIRS];
  for (const dir of dirs.filter(Boolean)) {
    try {
      const files = fs.readdirSync(dir).filter((f) => f.endsWith('.md'));
      if (!files.length) continue;
      let text = files.map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n');
      const kit = path.join(dir, 'raw', 'prior-evidence', 'pierre-resume-kit-2026-09-05.md');
      if (fs.existsSync(kit)) text += '\n' + fs.readFileSync(kit, 'utf8');
      return { dir, text };
    } catch { /* try the next one */ }
  }
  return { dir: null, text: '' };
}

const TRACK = { dev: 'dev', it: 'it', hybrid: 'hybrid', other: 'dev' };

// Posting keywords the library can speak to: every block keyword, matched as a phrase.
const VOCAB = [...new Set(BLOCKS.flatMap((b) => b.kw || []))];
function postingKeywords(jobText) {
  const t = String(jobText || '').toLowerCase();
  return VOCAB.filter((k) => kwHit(t, k));
}

// measure(html) -> {fill} (Chrome); print(html) -> {pages, pdfPath?} prints the real PDF so the one-page
// rule is checked on paper, not assumed. Without print the one-page check fails and the résumé is refused.
async function tailorForJob(job, { measure, print, settings = {}, corpus, approvedOnly = true, family } = {}) {
  const title = String(job?.title || '');
  const jobText = `${title}\n${job?.description || ''}`;
  const track = family || TRACK[roleFamily(title)] || 'dev';
  const { doc, layout } = await fit(track, measure, { jobText });
  const picked = doc.sections.flatMap((s) => s.items);
  const wanted = postingKeywords(jobText);
  const covered = new Set(picked.flatMap((b) => (b.kw || []).filter((k) => wanted.includes(k))));
  // fit score: share of the posting's recognisable keywords the chosen blocks speak to (0-100)
  const fitScore = wanted.length ? Math.round((covered.size / wanted.length) * 100) : null;
  const blocks = picked.map((b) => ({
    id: b.id, kind: b.kind,
    reason: b.kind === 'bullet'
      ? ((b.kw || []).filter((k) => wanted.includes(k)).length
        ? `matches the posting: ${(b.kw || []).filter((k) => wanted.includes(k)).join(', ')}`
        : `high priority for the ${track} track (${b.priority})`)
      : `${b.kind} for the ${track} track`,
  }));
  const printed = print ? await print(doc.html) : null;
  const lay = { ...layout, pages: printed ? printed.pages : null };
  const corpusText = corpus ?? loadCorpus((settings.documents && settings.documents.careerExportDir) || EXPORT_DIRS).text;
  const std = runStandards({ ...doc, corpus: corpusText, layout: lay });
  const approved = new Set((settings.documents && settings.documents.resumeBlocksApproved) || []);
  const unapproved = approvedOnly ? picked.map((b) => b.id).filter((id) => !approved.has(id)) : [];
  const problems = [
    ...std.results.filter((r) => !r.pass).map((r) => `${r.id}: ${r.problems.join('; ')}`),
    ...(unapproved.length ? [`${unapproved.length} block(s) not approved yet: ${unapproved.join(', ')}`] : []),
  ];
  return {
    ok: problems.length === 0, problems, track, fitScore, missing: wanted.filter((k) => !covered.has(k)),
    blocks, checklist: std.results.map(({ id, version, title: t, pass, problems: p }) => ({ id, version, title: t, pass, problems: p })),
    standardsVersion: std.version, layout: lay, pdfPath: (printed && printed.pdfPath) || null, html: doc.html, text: plain(doc.html.replace(/<style[\s\S]*?<\/style>/, '')),
  };
}

module.exports = { tailorForJob, loadCorpus, postingKeywords, EXPORT_DIRS };

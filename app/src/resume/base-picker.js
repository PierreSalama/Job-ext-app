'use strict';
// WHICH BASE RÉSUMÉ A JOB STARTS FROM (Pierre, 2 Dec 2026).
//
// His developer résumé stays the default. IT roles and dev+IT hybrid roles start from their own
// base, written from the same facts and approved by him, stored as ordinary documents and named in
// autoApply.resumeByFamily = { it: '<docId>', hybrid: '<docId>' }. Anything unconfigured, missing
// or unreadable falls back to the old choice, so a bad setting can never leave a job without a
// résumé.

const { roleFamily } = require('../role-family');

// Returns { family, doc } where doc is a document row WITH textContent, or null to use the default.
function familyBase(db, job, settings = null) {
  const family = roleFamily(job && job.title);
  let aa = {};
  try { aa = (settings || db.getSettings()).autoApply || {}; } catch { aa = {}; }
  const id = (aa.resumeByFamily || {})[family];
  if (!id || family === 'dev' || family === 'other') return { family, doc: null };
  let doc = null;
  try { doc = db.getDocument(id, { withText: true }); } catch { doc = null; }
  if (!doc || !doc.textContent || !String(doc.textContent).trim()) return { family, doc: null };
  return { family, doc };
}

// The résumé document for a job: its family base when one is configured, else the explicit pick
// (autoApply.resumeDocId), else the default résumé. Same order everywhere it is needed.
function resumeForJob(db, job, settings = null) {
  const s = settings || db.getSettings();
  const { family, doc } = familyBase(db, job, s);
  if (doc) return { family, doc, basis: `${family} base` };
  const aa = s.autoApply || {};
  const picked = aa.resumeDocId && db.getDocument(aa.resumeDocId, { withText: true });
  if (picked) return { family, doc: picked, basis: 'chosen résumé' };
  return { family, doc: db.defaultDocument('resume'), basis: 'default résumé' };
}

module.exports = { familyBase, resumeForJob };

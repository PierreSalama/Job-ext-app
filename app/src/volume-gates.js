'use strict';
// VOLUME GATES (v11.165.0, Pierre's slip 3 Dec 2026). Three small, pure rules, kept here so they can be
// unit-tested without a database:
//
// 1. Indeed is worked NEWEST first, and a posting first seen more than ~21 days ago is skipped before a
//    tab is opened. Measured live 3 Dec 2026: the queue walked oldest first, so Indeed's paced slot
//    (1 per hour) went to postings 25-44 days old, and 11 of 14 such rows on Pierre's node (19 of 19 on
//    Dad's) turned out external, "no Easy Apply" - a whole slot spent opening a dead page each time.
// 2. JobSpy does not search LinkedIn while Easy-Apply-only is in force. Its LinkedIn results carry no
//    LinkedIn job id and are skipped as predicted external (about 1 in 108 is Easy Apply), yet each
//    search spent the LinkedIn search budget the extension's browser lane - the only real Easy-Apply
//    source - then could not get (24/24 and 40/40 used on 3 Dec with ~1 LinkedIn submission a day).
// 3. The JobSpy refill gate is per board, like the extension's: a deep Indeed backlog no longer stops
//    searches on other boards, and a full board is simply left out of this tick.

const DAY_MS = 86400000;
const DEFAULT_INDEED_MAX_AGE_DAYS = 21;

function srcOf(t) {
  return String((t && t.job && t.job.source) || '').toLowerCase();
}

// autoApply.indeedMaxAgeDays: number of days (default 21); 0 or a negative value turns the rule off.
function indeedMaxAgeDays(settings) {
  const v = settings ? settings.indeedMaxAgeDays : undefined;
  if (v === undefined || v === null || v === '') return DEFAULT_INDEED_MAX_AGE_DAYS;
  const n = Number(v);
  if (!Number.isFinite(n)) return DEFAULT_INDEED_MAX_AGE_DAYS;
  return n > 0 ? n : 0;
}

// Age of an Indeed posting in whole days, from when JAT first saw the job (job.createdAt), falling back
// to the queue row. Returns null when it cannot tell - an unknown age is never treated as stale.
function postingAgeDays(job, task, nowMs = Date.now()) {
  const stamp = (job && job.createdAt) || (task && task.createdAt);
  const ms = Date.parse(stamp || '');
  if (!Number.isFinite(ms)) return null;
  return Math.floor((nowMs - ms) / DAY_MS);
}

// Is this an Indeed job older than the limit? Only Indeed: other sources are untouched.
function staleIndeed(job, task, settings, nowMs = Date.now()) {
  if (String((job && job.source) || '').toLowerCase() !== 'indeed') return null;
  const max = indeedMaxAgeDays(settings);
  if (!max) return null;
  const age = postingAgeDays(job, task, nowMs);
  if (age === null || age <= max) return null;
  return { age, max };
}

// The queue list arrives NEWEST first (DESC) and queueNext walks it from the END, i.e. oldest first.
// Reverse only the Indeed rows among themselves: every non-Indeed row keeps its exact position, and the
// slots Indeed rows held are refilled newest-Indeed-first. autoApply.indeedNewestFirst=false turns it off.
function orderIndeedNewestFirst(queued, settings) {
  if (!Array.isArray(queued) || (settings && settings.indeedNewestFirst === false)) return queued;
  const idx = [];
  for (let i = 0; i < queued.length; i++) if (srcOf(queued[i]) === 'indeed') idx.push(i);
  if (idx.length < 2) return queued;
  const out = queued.slice();
  const rows = idx.map((i) => queued[i]).reverse();
  idx.forEach((pos, k) => { out[pos] = rows[k]; });
  return out;
}

// JobSpy boards after rule 2. discovery.jobspyLinkedIn=true restores the old behaviour.
function jobspyBoards(boards, { easyApplyOnly, jobspyLinkedIn } = {}) {
  const list = Array.isArray(boards) ? boards : [];
  if (!easyApplyOnly || jobspyLinkedIn === true) return list.slice();
  return list.filter((b) => b !== 'linkedin');
}

// Rule 3: keep the boards whose own due, dispatchable queue is under refillBelow.
function boardsWithRoom(boards, dueBySource, refillBelow) {
  const cap = Number(refillBelow) || 3;
  const due = dueBySource || {};
  return (Array.isArray(boards) ? boards : []).filter((b) => (Number(due[b]) || 0) < cap);
}

module.exports = {
  DEFAULT_INDEED_MAX_AGE_DAYS, indeedMaxAgeDays, postingAgeDays, staleIndeed,
  orderIndeedNewestFirst, jobspyBoards, boardsWithRoom,
};

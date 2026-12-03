'use strict';
// EXTERNAL-ATS LANE (v11.166.0, Pierre's slip 3 Dec 2026).
//
// LinkedIn and Indeed postings that apply on the company's own Greenhouse, Lever or Ashby form were
// skipped as "no Easy Apply" (66 such LinkedIn rows on Pierre's node in 7 days, ~26 a day on Dad's)
// while the AI lane - which applies on exactly those forms, answers only from the career export -
// sat idle for hours with nothing to claim. This lane runs a few JobSpy searches a day WITHOUT the
// Easy-Apply filter, keeps only the results whose direct apply URL is a Greenhouse/Lever/Ashby
// posting, and ingests them as that ATS's job (the URL is the ATS form, never the board page), so the
// AI lane picks them up. Each company found this way also joins the ATS board feed automatically
// (ats-boards.js harvests every ATS URL in the jobs table).
//
// Hard limits: only Greenhouse, Lever and Ashby (never Workday or any site that needs an account),
// and its own budget - discovery.externalAtsPerDay (default 10) searches a day, at least
// discovery.externalAtsGapMinutes (default 90) apart - separate from the LinkedIn account budget,
// which this lane neither spends nor reads. discovery.externalAts=false turns it off.

const EXT_ATS = new Set(['greenhouse', 'lever', 'ashby']);
const DEFAULT_PER_DAY = 10;
const DEFAULT_GAP_MIN = 90;
// Default board list is Indeed only. Measured live 3 Dec 2026 through this worker: Indeed gave a direct apply
// URL on 73 of 82 results (3 of them Greenhouse/Lever/Ashby), LinkedIn's guest pages gave NONE on 10 results
// even with each posting opened - so a LinkedIn search here is traffic with nothing to show for it.
// discovery.externalAtsBoards = ['linkedin','indeed'] opts LinkedIn back in.
const DEFAULT_BOARDS = ['indeed'];
const KNOWN_BOARDS = new Set(['linkedin', 'indeed']);

function text(v) { return v == null ? '' : String(v).trim(); }

function settingsOf(aa) {
  const d = (aa && aa.discovery) || {};
  const perDayRaw = Number(d.externalAtsPerDay);
  const gapRaw = Number(d.externalAtsGapMinutes);
  return {
    enabled: d.externalAts !== false,
    perDay: Number.isFinite(perDayRaw) && perDayRaw >= 0 ? Math.min(50, Math.floor(perDayRaw)) : DEFAULT_PER_DAY,
    gapMinutes: Number.isFinite(gapRaw) && gapRaw >= 0 ? gapRaw : DEFAULT_GAP_MIN,
    boards: (() => {
      const b = Array.isArray(d.externalAtsBoards) ? d.externalAtsBoards.map((x) => String(x).toLowerCase()).filter((x) => KNOWN_BOARDS.has(x)) : [];
      return b.length ? [...new Set(b)] : DEFAULT_BOARDS.slice();
    })(),
  };
}

// Local calendar day on this machine, YYYY-MM-DD - the budget resets at local midnight.
function dayKey(nowMs = Date.now()) {
  const d = new Date(nowMs);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// May the lane search now? state = { day, used, lastAt } (as stored). Returns { ok, reason, used }.
function budgetDecision(state, cfg, nowMs = Date.now()) {
  if (!cfg.enabled) return { ok: false, reason: 'disabled', used: 0 };
  const today = dayKey(nowMs);
  const used = state && state.day === today ? (Number(state.used) || 0) : 0;
  if (used >= cfg.perDay) return { ok: false, reason: 'daily-budget', used };
  const last = Number(state && state.lastAt) || 0;
  if (last && nowMs - last < cfg.gapMinutes * 60000) return { ok: false, reason: 'gap', used };
  return { ok: true, reason: '', used };
}

function spend(state, nowMs = Date.now()) {
  const today = dayKey(nowMs);
  const used = state && state.day === today ? (Number(state.used) || 0) : 0;
  return { day: today, used: used + 1, lastAt: nowMs };
}

// Which board this search uses: rotate through the configured boards, skipping one this node does not own.
function pickBoard(index, allowed, boards = DEFAULT_BOARDS) {
  const ok = (Array.isArray(boards) ? boards : DEFAULT_BOARDS).filter((b) => !allowed || allowed(b));
  if (!ok.length) return null;
  return ok[(Number(index) || 0) % ok.length];
}

// Turn normalized JobSpy records into ATS jobs. classify(url) -> { ats, companyKey } (db.classifyAts).
// Keeps only records whose DIRECT apply URL is a Greenhouse/Lever/Ashby posting; drops the rest.
// opts.workday (3 Dec 2026): also keep Workday postings (source 'workday'), only when Pierre's standing OK
// for Workday account prep is on. They are never given to the AI lane: the extension prepares the account.
function toAtsJobs(records, classify, opts = {}) {
  const out = [];
  const seen = new Set();
  for (const r of Array.isArray(records) ? records : []) {
    const direct = text(r && r.directJobUrl);
    if (!/^https?:\/\//i.test(direct)) continue;
    let cls = null;
    try { cls = classify(direct); } catch { cls = null; }
    const ats = cls && String(cls.ats || '').toLowerCase();
    if (!ats || !(EXT_ATS.has(ats) || (opts.workday && ats === 'workday')) || !cls.companyKey) continue;
    if (seen.has(direct)) continue;
    seen.add(direct);
    out.push({
      ...r,
      jobUrl: direct,
      source: ats,
      boardUrl: text(r.jobUrl) || null,
      discoveryProvider: 'jobspy-ext-ats',
      applyCapability: 'external_ats',
    });
  }
  return out;
}

function groupBySource(jobs) {
  const g = {};
  for (const j of jobs) (g[j.source] = g[j.source] || []).push(j);
  return g;
}

module.exports = { EXT_ATS, DEFAULT_BOARDS, DEFAULT_PER_DAY, DEFAULT_GAP_MIN, settingsOf, dayKey, budgetDecision, spend, pickBoard, toAtsJobs, groupBySource };

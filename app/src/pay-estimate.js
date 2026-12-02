// PAY CHECK FOR IT AND HYBRID ROLES: the posted pay, else the pay in the text, else an estimate.
//
// Pierre, 2 Dec 2026: "you can add IT applying if it again reaches our money target of at least
// over 80K". The old floor (salary.js) rejects only what is DEMONSTRABLY below the line and passes
// every posting that says nothing, which is right for developer roles: most of them pay over 80K
// and most of them do not say so. IT is the opposite. Help desk and tier 1 support are a big share
// of IT postings, they pay well under 80K, and they rarely state it. A free pass there would fill
// his queue with jobs he would decline.
//
// So for the families named in autoApply.payCheckFamilies (default: none, so nothing changes for
// anyone who has not opted in), the order is:
//   1. pay the board gave us (job.compensation / job.salary)       judged on its TOP, as before
//   2. pay written in the posting text ("$85,000 - $100,000")    judged on its TOP
//      Ontario has required a pay range in public postings since 1 Jan 2026, so this is common.
//   3. an AI estimate, cached per posting URL                       judged on its TYPICAL figure
//   4. none of those yet -> PENDING: hold the job, estimate it in the background, decide after.
//
// An estimate is judged on its typical figure, not its top: the top of a guessed range is a guess
// about the best case, and judging on it would let nearly every IT role through.

const salary = require('./salary');
const { roleFamily } = require('./role-family');

const KEY = (url) => `payEst:${String(url || '').trim()}`;
const OK_TTL_MS = 30 * 24 * 3600 * 1000;     // an estimate is good for a month
const FAIL_RETRY_MS = 6 * 3600 * 1000;        // a failed estimate is retried after 6 hours
const MAX_INFLIGHT = 2;
const MAX_WAITING = 40;

// ---- 2. pay written in the posting text -------------------------------------------------------

const NUM = String.raw`\d{1,3}(?:[,\s]\d{3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?\s?[kK]\b|\d{2,6}(?:\.\d{1,2})?`;
const RANGE_RE = new RegExp(String.raw`\$\s?(${NUM})\s*(?:-|–|—|to)\s*\$?\s?(${NUM})`, 'g');
const SINGLE_RE = new RegExp(String.raw`\$\s?(${NUM})(?=\s*(?:CAD\s*)?(?:per|/|an|a)\s*(?:hour|hr|year|yr|annum))`, 'gi');
const CONTEXT_RE = /salary|pay|compensation|wage|rate|base|annual|range|per\s+(hour|year|annum)|\/\s*(hr|hour|year|yr)|CAD|hiring\s+range/i;
const NOISE_RE = /bonus|signing|revenue|funding|raised|series\s+[a-e]\b|billion|million|valuation|tuition|reimburse|stipend|allowance|401k|rrsp\s+match/i;

function toNumber(s) {
  let t = String(s).replace(/[,\s]/g, '');
  let mult = 1;
  if (/k$/i.test(t)) { mult = 1000; t = t.slice(0, -1); }
  const n = parseFloat(t) * mult;
  return Number.isFinite(n) ? n : null;
}

function intervalNear(text) {
  if (/per\s+hour|an\s+hour|\/\s*(h|hr|hour)\b|hourly/i.test(text)) return 'hour';
  if (/per\s+(year|annum)|\/\s*(y|yr|year)\b|annual|yearly|a\s+year/i.test(text)) return 'year';
  return null;
}

// Returns { max, min, interval, known } in CAD per year, or { known:false }.
function payFromText(text) {
  const miss = { known: false, max: null, min: null, interval: null };
  const s = String(text || '');
  if (!s) return miss;
  const found = [];
  const consider = (m, lo, hi) => {
    const before = s.slice(Math.max(0, m.index - 90), m.index);
    const after = s.slice(m.index, m.index + m[0].length + 40);
    const around = before + after;
    if (!CONTEXT_RE.test(around)) return;
    if (NOISE_RE.test(s.slice(Math.max(0, m.index - 40), m.index + m[0].length + 25))) return;
    const a = toNumber(lo); const b = toNumber(hi);
    if (a == null || b == null) return;
    const top = Math.max(a, b); const bottom = Math.min(a, b);
    const iv = intervalNear(after) || salary.inferInterval(top);
    const cur = (around.match(/\b(USD|EUR|GBP|AUD)\b/) || [])[1];
    const rate = cur ? (salary.TO_CAD[cur] || 1) : 1;
    let aMax = salary.annualize(top, iv); let aMin = salary.annualize(bottom, iv);
    if (aMax == null) return;
    aMax *= rate; if (aMin != null) aMin *= rate;
    // Sanity band: below 20K or above 400K a year is a misread (a year, a headcount, a budget).
    if (aMax < 20000 || aMax > 400000) return;
    found.push({ max: aMax, min: aMin == null ? aMax : aMin, interval: iv });
  };
  for (const m of s.matchAll(RANGE_RE)) consider(m, m[1], m[2]);
  if (!found.length) for (const m of s.matchAll(SINGLE_RE)) consider(m, m[1], m[1]);
  if (!found.length) return miss;
  // Several ranges (one per level) -> the widest true statement is the highest top.
  const best = found.reduce((a, b) => (b.max > a.max ? b : a));
  return { known: true, ...best };
}

// ---- 3. the cached estimate --------------------------------------------------------------------

function cached(db, url, now = Date.now()) {
  if (!url || !db || typeof db.kvGet !== 'function') return null;
  let v = null;
  try { v = JSON.parse(db.kvGet(KEY(url)) || 'null'); } catch { v = null; }
  if (!v || !v.at) return null;
  const age = now - Date.parse(v.at);
  if (v.failed) return age < FAIL_RETRY_MS ? v : null;
  return age < OK_TTL_MS ? v : null;
}

function store(db, url, value) {
  try { db.kvSet(KEY(url), JSON.stringify({ ...value, at: new Date().toISOString() })); } catch {}
}

// ---- the decision (pure) -----------------------------------------------------------------------

const fmt = (n) => Math.round(n).toLocaleString('en-US');

// job: { title, compensation|salary, description, payEstimate? }   aa: autoApply settings
// Returns { ok, reason, pending?, family, basis }.
function decide(job, aa) {
  const floor = Number(aa && aa.salaryFloor) || 0;
  const families = Array.isArray(aa && aa.payCheckFamilies) ? aa.payCheckFamilies : [];
  const family = roleFamily(job && job.title);
  if (floor <= 0 || !families.includes(family)) return { ok: true, family, basis: 'not checked' };

  const raw = job.compensation ?? job.salary;
  const posted = salary.parseCompensation(raw);
  // A posted figure over 400K a year is a board misread (seen live: a service desk analyst
  // "up to 1,450,000"), so it is treated as no posted pay rather than as a pass.
  if (posted.known && posted.max <= 400000) {
    return posted.max >= floor
      ? { ok: true, family, basis: 'posted', reason: `posted pay up to ${fmt(posted.max)} clears ${fmt(floor)}` }
      : { ok: false, family, basis: 'posted', reason: `stated pay tops out at ~${fmt(posted.max)} CAD/yr, below ${fmt(floor)}` };
  }
  // The title counts as text too: "Technical Support Engineer, Trilogy (Remote) - $60,000/year USD".
  const inText = payFromText(`${job.title || ''}\n${job.description || ''}`);
  if (inText.known) {
    return inText.max >= floor
      ? { ok: true, family, basis: 'text', reason: `pay in the posting up to ${fmt(inText.max)} clears ${fmt(floor)}` }
      : { ok: false, family, basis: 'text', reason: `pay in the posting tops out at ~${fmt(inText.max)} CAD/yr, below ${fmt(floor)}` };
  }
  const est = job.payEstimate;
  if (est && !est.failed && Number.isFinite(Number(est.typical))) {
    const typ = Number(est.typical);
    return typ >= floor
      ? { ok: true, family, basis: 'estimate', reason: `no pay listed; estimated ~${fmt(typ)} CAD/yr clears ${fmt(floor)}` }
      : { ok: false, family, basis: 'estimate', reason: `no pay listed; estimated ~${fmt(typ)} CAD/yr, below ${fmt(floor)}` };
  }
  return { ok: false, pending: true, family, basis: 'none', reason: est && est.failed ? 'pay unknown, estimate failed (retrying later)' : 'pay unknown, estimate pending' };
}

// ---- 4. the background estimator ---------------------------------------------------------------

const inflight = new Set();
const waiting = [];

function payEstimatePrompt(job) {
  const desc = String(job.description || '').replace(/\s+/g, ' ').slice(0, 5000);
  return {
    kind: 'pay-estimate',
    system: 'You estimate base salaries for job postings in Canada. Answer with JSON only. Use the posting text first; if it gives no pay, use typical 2026 market pay for this title, seniority and city. Never invent a stated range: if the text has none, say so in basis.',
    prompt: `Estimate the yearly BASE salary in CAD for this posting.

Title: ${job.title || ''}
Company: ${job.company || ''}
Location: ${job.location || ''}
Posting text: ${desc || '(none)'}

Return low, high and typical as whole CAD per year, your confidence, and a one-sentence basis.`,
    schema: {
      type: 'object',
      required: ['low', 'high', 'typical', 'confidence', 'basis'],
      additionalProperties: false,
      properties: {
        low: { type: 'integer', minimum: 0 },
        high: { type: 'integer', minimum: 0 },
        typical: { type: 'integer', minimum: 0 },
        confidence: { type: 'string', enum: ['low', 'medium', 'high'] },
        basis: { type: 'string' },
      },
    },
  };
}

// Validates what the model returned. A silly number is a failure, not an estimate.
function cleanEstimate(j) {
  const n = (x) => Math.round(Number(x));
  const low = n(j && j.low), high = n(j && j.high), typical = n(j && j.typical);
  if (![low, high, typical].every(Number.isFinite)) return null;
  if (typical < 20000 || typical > 400000) return null;
  if (low > typical || typical > high) return null;
  return { low, high, typical, confidence: String(j.confidence || 'low'), basis: String(j.basis || '').slice(0, 240) };
}

// Fire-and-forget. onDone(job) runs after a SUCCESSFUL estimate so the caller can re-run the gate.
function kick({ db, run, job, onDone, log = null }) {
  const url = job && job.jobUrl;
  if (!url || inflight.has(url) || waiting.some((w) => w.job.jobUrl === url)) return false;
  if (cached(db, url)) return false;
  if (waiting.length >= MAX_WAITING) return false;     // next discovery sweep will ask again
  waiting.push({ db, run, job, onDone, log });
  pump();
  return true;
}

function pump() {
  while (inflight.size < MAX_INFLIGHT && waiting.length) {
    const w = waiting.shift();
    const url = w.job.jobUrl;
    inflight.add(url);
    Promise.resolve()
      .then(() => w.run(payEstimatePrompt(w.job)))
      .then((r) => {
        const est = cleanEstimate(r && r.json);
        if (!est) throw new Error('estimate out of range or malformed');
        store(w.db, url, { ...est, provider: r.provider || null, model: r.model || null });
        if (w.onDone) { try { w.onDone({ ...w.job, payEstimate: est }); } catch (e) { w.log && w.log.warn('pay-estimate onDone failed', e.message); } }
      })
      .catch((e) => {
        store(w.db, url, { failed: true, error: String(e && e.message || e).slice(0, 200) });
        w.log && w.log.warn('pay-estimate failed', url, e && e.message);
      })
      .finally(() => { inflight.delete(url); pump(); });
  }
}

function _reset() { inflight.clear(); waiting.length = 0; }
function _state() { return { inflight: inflight.size, waiting: waiting.length }; }

module.exports = { decide, payFromText, cached, store, kick, payEstimatePrompt, cleanEstimate, KEY, _reset, _state };

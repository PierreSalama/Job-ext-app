// JAT v11 — HTTP server (REST + SSE) on 127.0.0.1.
//
// Security model (fixes the v10 hole where ANY web page could read/delete the DB):
//  • Every route except GET /health and POST /pair requires the per-install
//    token (header X-JAT-Token, or ?token= for the EventSource /stream route).
//  • Token is generated at first run and stored in the kv table. The Electron
//    renderer receives it via preload IPC; the extension gets it once through
//    the /pair flow, which pops a native consent dialog in the app.
//  • Host header must be localhost/127.0.0.1 (DNS-rebinding guard).
//  • CORS: we echo the Origin and allow X-JAT-Token — actual access control is
//    the token, not CORS. Bodies are capped at 15 MB (base64 document uploads).

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const db = require('./db');
const safety = require('./safety');
const wallQuietLib = require('./wall-quiet');   // 8 Dec 2026: walled sites go quiet; claims count as touches
const workdayGate = require('./workday-gate');
const { isNonAttemptSkip, isWallOnlyAttempt } = require('./apply-outcome');
const watchlist = require('./watchlist');
const salary = require('./salary');
const payEstimate = require('./pay-estimate');
const basePicker = require('./resume/base-picker');
const factGate = require('./resume/fact-gate');
const resumeDocs = require('./ai/tools/documents');
const { roleFamily } = require('./role-family');
const emailSweep = require('./email-sweep');
const provider = require('./ai/provider');
const prompts = require('./ai/prompts');
const codexProvider = require('./ai/codex');
const remoteAi = require('./ai/remote');
const applyRunner = require('./ai/apply-runner');
const jatTools = require('./ai/tools/jat');
const answerAudit = require('./answer-audit');
const guardrails = require('./ai/guardrails');   // lowestSalaryIn + SALARY_FIELD_RX for the autofill bundle
const answerShape = require('./answer-shape');    // staleStartDate for the autofill bundle
const profileBrowsers = require('./ai/profile-browsers');
const { extractText } = require('./ai/extract');
const hardware = require('./hardware');
const localsetup = require('./localsetup');
const fit = require('./fit');
const sessionBridge = require('./session-bridge');
const sessionSync = require('./session-sync');
const volumeGates = require('./volume-gates');
const { scope } = require('./logger');

const log = scope('server');

const MAX_BODY = 15 * 1024 * 1024;
const HOST_RX = /^(localhost|127\.0\.0\.1)(:\d+)?$/i;
// With LAN remote access ON, also accept PRIVATE-RANGE host headers (the LAN IP another machine
// on the same network dials). Public hostnames stay rejected — the rebinding guard's whole point.
const LAN_HOST_RX = /^(10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|100\.\d{1,3}\.\d{1,3}\.\d{1,3})(:\d+)?$/;
// The empty catch below is deliberate - the guard must FAIL CLOSED, and a settings read that throws
// is not permission to serve a request. But it must not fail SILENTLY.
//
// Live 2026-09-08: a stale jat.db.lock made db.getSettings() throw, so every remote request came
// back "403 bad host" while the app sat there listening. The 403 says the caller dialled a hostname
// the rebinding guard rejects, which was false and sent the investigation into networking for ten
// minutes. The real fault was a 500 one layer down, visible on localhost the whole time.
//
// So say so, once a minute at most, because a broken settings read means EVERY request takes this
// path and an unthrottled log would bury the machine.
let _lastHostGuardWarn = 0;
// Throttle for the /queue/next "handed out nothing" line below.
let _lastQueueNextWarn = 0;
function hostAllowed(hostHeader) {
  if (HOST_RX.test(hostHeader)) return true;
  try {
    if (db.getSettings().server.remoteAccess && LAN_HOST_RX.test(hostHeader)) return true;
  } catch (e) {
    if (Date.now() - _lastHostGuardWarn > 60000) {
      _lastHostGuardWarn = Date.now();
      log.error(`host guard could not read settings, so every remote request is being refused as "bad host": ${e?.message || e}`);
    }
  }
  return false;
}

let server = null;
let sseClients = new Set();
let pairAttempts = new Map();   // origin → { count, firstAt } for the /pair rate-limit

// ---- LIVE EXTENSION LINK -------------------------------------------------------------------
// What extension build is ACTUALLY running, and a pending request for it to reload itself.
//
// Why this exists: the applier laptop loads the extension UNPACKED from
// C:\ProgramData\JAT-Remote\chrome-extension-pierre. That copy sat at 11.118.0 while the working
// tree was on 11.121.0 — three versions of fixes were never live — and nothing surfaced it,
// because `extVersion` on /auto-apply/live was always empty. Reporting the loaded
// manifest.version is the more valuable half of this: a silent version gap is the failure that
// hides every other fix.
//
// In-memory on purpose: it describes a LIVE connection, so it should not survive an app restart.
// The extension re-reports within 60s (the jat11-flush alarm), and until it does the dashboard
// honestly shows "unknown" rather than a stale version.
const extLink = {
  version: '',          // manifest.version last reported by the running extension
  id: '',               // chrome.runtime.id (which unpacked copy is loaded)
  seenAt: 0,            // ms epoch of the last report
  reloadToken: '',      // armed, unacknowledged reload request (idempotency key)
  // FORGET THE WALLS. The extension's bot-challenge breaker is persisted in its own storage, which
  // nothing outside the extension can reach. That became a deadlock on 2026-09-08: indeed.com was
  // held by an escalated wall-count, the whole 42-job queue was on indeed.com, and the rule that
  // clears the count needs a dispatch to fire - which the wall prevents. The breaker was holding on
  // hour-old evidence while a run had already reached the site's form without a challenge.
  //
  // So the app can ask the extension to forget its walls. Same armed-token shape as the reload
  // above, for the same reason: the request must be idempotent across the extension's polling.
  clearBreakerToken: '',
  clearBreakerArmedAt: 0,
  reloadArmedAt: 0,
  lastReloadAt: 0,      // last time a reload was ARMED — drives the rate limit
  ack: null,            // { token, state, detail, at } — what the extension did with it
};
// A stuck caller must not be able to reload-loop the extension.
const EXT_RELOAD_MIN_INTERVAL_MS = 5 * 60 * 1000;
// An extension that has not polled in this long is not connected any more.
const EXT_STALE_MS = 3 * 60 * 1000;
function extLinkPublic() {
  const stale = !extLink.seenAt || (Date.now() - extLink.seenAt) > EXT_STALE_MS;
  return {
    version: extLink.version || '',
    id: extLink.id || '',
    seenAt: extLink.seenAt ? new Date(extLink.seenAt).toISOString() : '',
    connected: !!extLink.version && !stale,
    reloadPending: !!extLink.reloadToken,
    reloadArmedAt: extLink.reloadArmedAt ? new Date(extLink.reloadArmedAt).toISOString() : '',
    lastAck: extLink.ack ? { state: extLink.ack.state, detail: extLink.ack.detail, at: new Date(extLink.ack.at).toISOString() } : null,
  };
}
// Recently paired clients (in-memory, newest-first, capped) — lets the setup script confirm the
// Firefox extension actually connected (a moz-extension:// origin shows up here after it loads).
let pairedClients = [];
function recordPairedClient(info) {
  const entry = { client: info.client || '', origin: info.origin || '', at: Date.now() };
  pairedClients = [entry, ...pairedClients.filter((c) => c.origin !== entry.origin)].slice(0, 20);
}
let opts = {};   // { getVersion, userDataDir, confirmPair(info)→Promise<bool>, notify(type,payload) }

// ---------- token ----------
function getToken() {
  let t = db.kvGet('authToken');
  if (!t) {
    t = crypto.randomBytes(32).toString('hex');
    db.kvSet('authToken', t);
  }
  return t;
}

function authed(req, parsed) {
  const header = req.headers['x-jat-token'];
  const q = parsed.searchParams.get('token');
  const token = getToken();
  const candidate = header || q || '';
  return candidate.length === token.length &&
    crypto.timingSafeEqual(Buffer.from(candidate), Buffer.from(token));
}

// ---------- helpers ----------
function sendJson(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(data);
}

// Read a raw request body as UTF-8 text, capped at `max` bytes (for the setup-report ingest).
function readBodyText(req, max) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > max) { reject(Object.assign(new Error('too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); }
      catch { reject(Object.assign(new Error('invalid JSON body'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

// ---------- SSE ----------
function broadcast(type, data) {
  const payload = `event: ${type}\ndata: ${JSON.stringify(data || {})}\n\n`;
  for (const res of sseClients) {
    try { res.write(payload); } catch { sseClients.delete(res); }
  }
}

// The agent loop must not know what SSE is, so the runner is handed the broadcaster here. One
// wiring point: every ai-apply.step / ai-apply.run event on the page originates from this line.
applyRunner.setEmitter(broadcast);

// A pairing request must come from a browser extension, the desktop renderer, or
// localhost — never a remote web page (blocks the CSRF-from-evil.com vector). An empty
// Origin (some non-browser clients / file:// renderer) is allowed; the user still has to
// confirm the in-app prompt.
function pairOriginAllowed(origin) {
  if (!origin) return true;
  return /^(chrome-extension|moz-extension|chrome|edge|file):\/\//i.test(origin)
    || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin);
}

// Secrets never leave the process. db.getSettings() returns DECRYPTED values for internal
// use; these blank them for any client-facing response (GET /settings, GET /export).
function stripSettingSecrets(s) {
  if (s && s.ai && s.ai.claude) s.ai.claude.apiKey = '';
  if (s && s.ai && s.ai.chatgpt) s.ai.chatgpt.apiKey = '';
  if (s && s.ai && s.ai.remote) s.ai.remote.token = '';
  if (s && s.gmail) s.gmail.clientSecret = '';
  return s;
}
function publicSettings() {
  const s = JSON.parse(JSON.stringify(db.getSettings()));
  const secretsPresent = {
    claudeKey: !!(s.ai && s.ai.claude && s.ai.claude.apiKey),
    chatgptKey: !!(s.ai && s.ai.chatgpt && s.ai.chatgpt.apiKey),
    relayToken: !!(s.ai && s.ai.remote && s.ai.remote.token),
    gmailSecret: !!(s.gmail && s.gmail.clientSecret),
  };
  return { settings: stripSettingSecrets(s), secretsPresent };
}

// ---------- auto-apply pacing ----------
// Relevance: classify a title's seniority and skip roles above the user's max or
// matching an excluded keyword (so a junior dev doesn't get Senior/Lead/Manager/Game
// roles queued). 1=entry 2=mid 3=senior 4=lead+.
function jobLevel(title) {
  const t = String(title || '').toLowerCase();
  // level 4 = lead/management. "lead" only as a real eng-lead title ("Tech Lead",
  // "Lead Software Engineer") — NOT "Lead Generation" or "...at Principal Co".
  if (/\b(staff|principal|architect|manager|mgr|director|head of|vp|vice president|chief)\b/.test(t)
      || /\b(?:tech|technical|team|engineering|dev|development|squad)\s+lead\b/.test(t)
      || /\blead\s+(?:software|develop|engineer|back|front|full|data|ml|devops|sdet|qa|cloud|platform)/.test(t)) return 4;
  if (/\b(senior|sr\.?|sr)\b/.test(t)) return 3;
  if (/\b(intern(ship)?|co-?op|junior|jr\.?|entry[- ]?level|new ?grad|graduate|apprentice|trainee|student)\b/.test(t)) return 1;
  // UNLABELLED titles ("Software Engineer", "Network Technician") carry no seniority
  // signal — treat them as entry-eligible (1) so a sensible cap (entry/mid) doesn't
  // silently nuke perfectly applyable jobs. Only EXPLICIT senior/lead/staff get capped.
  return 1;
}
const SENIORITY_CAP = { any: 99, senior: 3, mid: 2, entry: 1 };
// LEVEL PREFERENCE - a ranking nudge, never a filter (seniorityMax above is the filter).
// Pierre, 2026-11-30: favour intermediate-level jobs, keep senior allowed. Measured on his 1,941
// applications: titles marked intermediate / II drew a human reply 2.1% of the time (3 of 143),
// senior 0.47% and unmarked titles 0.38%. With autoApply.preferLevel = 'intermediate' an explicit
// intermediate / II title gains LEVEL_PREF_BONUS and a senior-or-above title loses it, so a senior
// job only wins when its fit is clearly higher. 'any' (the default) returns 0: every other install,
// Ashraf's included, ranks exactly as before.
const INTERMEDIATE_RE = /\b(intermediate|interm[ée]diaire|mid[- ]?level|ii)\b|\b(?:engineer|developer|programmer|analyst|dev)\s+2\b/;
const LEVEL_PREF_BONUS = 0.2;
function levelPreference(title, pref) {
  if (pref !== 'intermediate') return 0;
  if (jobLevel(title) >= 3) return -LEVEL_PREF_BONUS;
  return INTERMEDIATE_RE.test(String(title || '').toLowerCase()) ? LEVEL_PREF_BONUS : 0;
}
// Academic/research roles (postdoc, PhD-track, faculty, research fellow) are never a
// fit for a software-dev candidate — they require a doctorate. Skip them outright
// (EN + FR, since LinkedIn QC postings are bilingual) so they never reach apply.
const ACADEMIC_RE = /\b(post-?doc|postdoctoral|post-?doctorale|ph\.?\s?d|doctorate|doctoral|doctorant|research fellow(ship)?|bourse de recherche|bourse postdoctorale|professor|professeur|faculty|tenure[- ]track|lecturer|chercheur|chercheuse|ma[iî]tre de conf)\b/i;
// Token-level keyword matching for the positive relevance gate, tolerant of the synonyms every job
// board uses interchangeably. A strict all-tokens-must-appear rule looked right in tests but
// over-filtered live: Pierre's keyword "frontend developer" missed the posting "Frontend Engineer",
// and "web developer" missed "Web Programmer" — 36 of 75 queued jobs were being dropped, several of
// them real matches. Developer/engineer/programmer are the SAME ROLE NOUN in postings, and
// front end / front-end / frontend are the same word, so normalize both before comparing.
// French forms matter on Canadian boards — a Montreal posting reads "Développeur(euse) Front-End",
// which is the same job as "Frontend Developer" and was being filtered out as off-target.
// WARNING FOR THE NEXT PERSON WHO EDITS THE KEYWORD LIST.
//
// This table collapses role words to a canonical token, which is what makes "software engineer"
// match "Software Developer". It also means a BARE foreign-language role word is a wildcard:
// 'développeur' normalises to the same `developer` token, so adding it as a keyword matches
// "Backend Engineer", "ServiceNow Developer", and essentially every engineering title. Measured
// 2026-08-10: adding bare 'développeur' + 'programmeur' let in 156 extra jobs of .NET/ServiceNow
// noise while looking like it had opened the Quebec market.
//
// So Pierre's French keywords are deliberately MULTI-WORD ONLY ('développeur full stack',
// 'analyste programmeur', …), which stay specific because every token must match. If you are here
// because the bare word looks "missing" — it is missing on purpose. Do not add it back.
const ROLE_SYNONYMS = new Map([
  ['engineer', 'developer'], ['programmer', 'developer'], ['dev', 'developer'], ['coder', 'developer'],
  ['developpeur', 'developer'], ['developpeuse', 'developer'], ['programmeur', 'developer'],
  ['ingenieur', 'developer'], ['ingenieure', 'developer'],
  ['gestionnaire', 'manager'], ['chef', 'manager'], ['directeur', 'manager'],
  ['projet', 'project'], ['projets', 'project'],
]);
// Strip accents so "développeur" / "ingénieur" reach the synonym table at all.
const stripAccents = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '');
function normalizeTitleText(s) {
  return stripAccents(String(s || '')).toLowerCase()
    .replace(/\bfront[\s-]?end\b/g, 'frontend')
    .replace(/\bback[\s-]?end\b/g, 'backend')
    .replace(/\bfull[\s-]?stack\b/g, 'fullstack');
}
const FIT_STOPWORDS = new Set(['and', 'or', 'the', 'a', 'an', 'of', 'for', 'in', 'to', 'with', 'at', 'on', 'sr', 'jr', 'senior', 'junior']);
function fitTokens(s) {
  return normalizeTitleText(s).split(/[^a-z0-9+#]+/)
    .filter((x) => x && !FIT_STOPWORDS.has(x))
    .map((x) => ROLE_SYNONYMS.get(x) || x);
}
// Every significant token of the keyword must appear in the title (order-independent, synonym-aware).
function keywordTokensMatch(keyword, title) {
  const kt = fitTokens(keyword);
  if (!kt.length) return false;
  const tt = new Set(fitTokens(title));
  return kt.every((x) => tt.has(x));
}

// Positive markers that a location IS in the target country, and that it is somewhere else.
// Only Canada is modelled today because that is the only country JAT clamps to; the shape
// generalises by adding a key.
const HOME_MARKERS = {
  canada: /\bcanada\b|\bontario\b|\bqu[eé]bec\b|\balberta\b|\bbritish columbia\b|\bmanitoba\b|\bsaskatchewan\b|\bnova scotia\b|\bnew brunswick\b|\bnewfoundland\b|\bprince edward\b|\byukon\b|\bnunavut\b|,\s*(on|qc|ab|bc|mb|sk|ns|nb|nl|pe|yt|nt|nu)\b|\bgta\b|\bgreater toronto\b/i,
};
const FOREIGN_MARKERS = /\bunited kingdom\b|\bengland\b|\bscotland\b|\bwales\b|,\s*uk\b|\(uk\)|\bunited states\b|,\s*usa?\b|\bindia\b|\baustralia\b|\bsingapore\b|\bireland\b|\bnetherlands\b|\bgermany\b|\bpoland\b|\bphilippines\b|\bpakistan\b|\bnew zealand\b|\bsouth africa\b|\bbrazil\b|\bmexico\b|\bspain\b|\bportugal\b|\bromania\b|\bukraine\b|\bnigeria\b|\bkenya\b|\bemirates\b|\bdubai\b/i;
// US STATE CODES, WHICH IS HOW AMERICAN POSTINGS ACTUALLY WRITE THEIR LOCATION.
//
// The clamp above was built on 2026-08-10 for a run of UK roles, and those spell out "United
// Kingdom". American postings almost never say "United States": they say "Ann Arbor, MI" or
// "Alpharetta, GA 30004". So the clamp read every one of them as unknown and let it through.
//
// Live 2026-09-06: 357 US-located jobs in the store, 70 of which entered the auto-apply queue and
// 51 finished as done. He is a Canadian citizen who needs sponsorship for a US role, so those are
// waste at best. They are also where the dangerous questions come from: every "are you authorized
// to work in the United States" and every H-1B question in his bank arrived on one of these.
//
// CALIFORNIA IS LEFT OUT ON PURPOSE. "CA" is both California and the ISO code for Canada, and the
// store holds 162 locations ending in ", CA". 138 of them are Canadian and already caught by a
// home marker ("Toronto, ON, CA"). The rest split into obvious California ("Goleta, CA 93117")
// and the genuinely unresolvable ("Remote, CA", "BC, CA"). So California counts only when a US
// ZIP follows it, and a bare ", CA" is left alone. That is the same fail-open choice the comment
// above makes, for the same reason: starving the queue is worse than an occasional foreign job.
//
// Measured before committing: this takes the clamp from 136 rejections to 470, and rejects ZERO
// jobs whose location names anywhere Canadian.
const US_STATE_MARKERS = /,\s*(?:al|ak|az|ar|co|ct|de|fl|ga|hi|id|il|in|ia|ks|ky|la|me|md|ma|mi|mn|ms|mo|mt|ne|nv|nh|nj|nm|ny|nc|nd|oh|ok|or|pa|ri|sc|sd|tn|tx|ut|vt|va|wa|wv|wi|wy|dc)\b|,\s*ca\s+\d{5}\b/i;

// True only when the location names a foreign place AND names nothing local. "London Area, United
// Kingdom" is foreign; "London, Ontario" is not, because Ontario is a home marker — the ambiguity
// that makes a city blocklist the wrong tool.
function foreignLocation(location, country) {
  const loc = String(location || '');
  if (!loc.trim()) return false;                       // unknown location → never reject
  const home = HOME_MARKERS[String(country || '').trim().toLowerCase()];
  if (!home) return false;                             // country we don't model → never reject
  if (home.test(loc)) return false;                    // says it's local → local wins
  return FOREIGN_MARKERS.test(loc) || US_STATE_MARKERS.test(loc);
}

// AI-LANE LEVEL CAP (v11.166.0, Pierre 3 Dec 2026: "Mid-level max"). Greenhouse/Lever/Ashby jobs go to the
// AI lane, and on 3 Dec 15+ of its 24 runs were Senior roles the agent then refused. autoApply.atsSeniorityMax
// caps ONLY those jobs; it can tighten seniorityMax, never loosen it. Unset = same cap as everything else.
const ATS_LANE_SOURCES = new Set(['greenhouse', 'lever', 'ashby', 'workday']);   // workday: 3 Dec 2026, the account-prep lane
function levelCapFor(job, aa) {
  const base = aa && aa.seniorityMax;
  const atsCap = aa && aa.atsSeniorityMax;
  if (!atsCap || SENIORITY_CAP[atsCap] === undefined) return base;
  const src = String((job && job.source) || '').toLowerCase();
  let host = '';
  try { host = new URL(String((job && job.jobUrl) || '')).hostname.toLowerCase(); } catch { host = ''; }
  const atsJob = ATS_LANE_SOURCES.has(src) || /(^|\.)(greenhouse\.io|lever\.co|ashbyhq\.com|myworkdayjobs\.com|myworkdaysite\.com)$/.test(host);
  if (!atsJob) return base;
  return (SENIORITY_CAP[atsCap] < (SENIORITY_CAP[base] ?? 99)) ? atsCap : base;
}

function jobFit(jobOrTitle, aa) {
  const job = (jobOrTitle && typeof jobOrTitle === 'object') ? jobOrTitle : { title: jobOrTitle };
  const title = job.title || '';
  const capName = levelCapFor(job, aa);
  const cap = SENIORITY_CAP[capName] ?? 99;
  if (jobLevel(title) > cap) return { ok: false, reason: `above your level cap (${capName})` };
  if (ACADEMIC_RE.test(String(title || ''))) return { ok: false, reason: 'academic/research role (postdoc/PhD/faculty) — off-target' };
  const t = String(title || '').toLowerCase();
  for (const kw of (aa && aa.excludeKeywords) || []) {
    const k = String(kw || '').trim().toLowerCase();
    if (!k) continue;
    // Single tokens match WHOLE-WORD so 'sales' no longer nukes 'Salesforce Developer' and
    // 'lead' doesn't hit 'Leadership Program'; multi-word phrases ('account executive') stay
    // plain substrings (already specific enough). Deliberately TITLE-ONLY — matching the
    // description would over-exclude on words like 'senior'/'manager'/'lead' that appear in
    // almost every JD body, silently killing legitimate eng roles.
    const hit = /\s/.test(k)
      ? t.includes(k)
      : new RegExp(`\\b${k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(t);
    if (hit) return { ok: false, reason: `excluded keyword "${k}"` };
  }
  const company = String(job.company || '').toLowerCase();
  for (const kw of (aa && aa.excludeCompanies) || []) {
    const k = String(kw || '').trim().toLowerCase();
    if (k && company.includes(k)) return { ok: false, reason: `excluded company "${k}"` };
  }
  const location = String(job.location || '').toLowerCase();
  for (const kw of (aa && aa.excludeLocations) || []) {
    const k = String(kw || '').trim().toLowerCase();
    if (k && location.includes(k)) return { ok: false, reason: `excluded location "${k}"` };
  }
  // COUNTRY CLAMP. `autoApply.country` was only ever passed to JobSpy as a search hint; nothing
  // re-checked what came back, so foreign postings walked straight through. Live 2026-08-10:
  // 25 non-Canadian jobs discovered in 30 days and 13 APPLIED TO — a run of "London Area, United
  // Kingdom" roles (Ventula, Few&Far, Client Server, Prism Digital), all pure waste.
  //
  // FAILS OPEN on purpose. A job is rejected only when its location POSITIVELY names a foreign
  // place and names nothing Canadian. "Remote", "Toronto, ON", and an empty location all pass —
  // over-rejecting here would silently starve the queue, which is a far worse failure than the
  // occasional foreign posting slipping through. Note "London, Ontario" must survive, which is
  // exactly why this cannot be a naive city-name blocklist.
  if (aa && aa.country && foreignLocation(location, aa.country)) {
    return { ok: false, reason: `outside ${aa.country} (${String(job.location || '').slice(0, 40)})` };
  }
  // SALARY FLOOR. Rejects only what is DEMONSTRABLY below the line — unknown pay always passes.
  // Measured before enabling, on 980 real postings: only 38 (3.9%) state a salary at all, so an
  // $80k floor rejects 5 jobs. It is correct and free, but it is NOT the lever it looks like: the
  // $60-70k roles Pierre wants to stop applying to are overwhelmingly the ones that say nothing.
  if (aa && Number(aa.salaryFloor) > 0) {
    const verdict = salary.meetsFloor(job.compensation ?? job.salary, aa.salaryFloor);
    if (!verdict.ok) return { ok: false, reason: `below your salary floor — ${verdict.reason}` };
  }
  // POSITIVE RELEVANCE GATE (opt-in via autoApply.requireKeywordMatch).
  //
  // Everything above is NEGATIVE-only: a posting passes unless it is explicitly banned. Keywords
  // were used solely to BUILD search queries — nothing ever re-checked what came back. So any job
  // the search dragged in that wasn't on an exclude list got applied to. Live 2026-07-25 on Ashraf's
  // machine: 36 of 42 queued jobs were off-field — "Call center agent", "Brand Ambassador",
  // "Emergency Communications Nurse", "iOS Developer", Stripe payments roles — for a telecom /
  // structured-cabling project manager. Banning each bad word is whack-a-mole (a Stripe finance
  // title still slipped through a 80-entry exclude list), so require a POSITIVE match instead.
  //
  // A keyword matches when ALL of its significant tokens appear in the title (order-independent),
  // or, for a single-token keyword, that token appears whole-word. Strict and predictable: to widen
  // the net you add a keyword, rather than guessing which junk word to ban next.
  if (aa && aa.requireKeywordMatch) {
    const kws = (aa.keywords || []).map((k) => String(k || '').trim().toLowerCase()).filter(Boolean);
    if (kws.length) {
      const matched = kws.some((k) => t.includes(k) || keywordTokensMatch(k, t));
      if (!matched) return { ok: false, reason: 'off-target: title matches none of your keywords' };
    }
  }
  // PAY CHECK FOR IT / HYBRID ROLES (pay-estimate.js, Pierre 2 Dec 2026). Opt-in per family via
  // autoApply.payCheckFamilies; LAST on purpose, so the cheap gates above reject first and no
  // estimate is ever spent on a posting that would have failed anyway. `pending` means "no pay
  // anywhere and no estimate yet": callers hold the job and estimate it, they do not discard it.
  if (aa && Array.isArray(aa.payCheckFamilies) && aa.payCheckFamilies.length) {
    const pay = payEstimate.decide(job, aa);
    if (!pay.ok) {
      return pay.pending
        ? { ok: false, pending: true, reason: `pay check pending — ${pay.reason}` }
        : { ok: false, reason: `below your salary floor — ${pay.reason}` };
    }
  }
  return { ok: true };
}

// Fix 5(b) + CONFIRMED ROOT CAUSE: is a discovered posting plausibly Easy-Apply, given
// easyApplyOnly? When easyApplyOnly is OFF this is always true (behaviour unchanged). When ON:
//
//  • NON-LinkedIn boards have no real Easy-Apply concept → drop (unchanged).
//  • LinkedIn is the ONLY board with an Easy-Apply filter, BUT the SOURCE of the LinkedIn
//    result matters. JobSpy CANNOT read LinkedIn's Easy-Apply flag (discovery/index.js sets
//    applyCapability:'unknown'), so it scrapes the UNFILTERED LinkedIn search and ingests
//    ~all results — most EXTERNAL ("Apply ↗" to the company, "Responses managed off
//    LinkedIn"). Those flooded the queue and the executor then burned ~20s/job skipping them.
//    So in Easy-Apply-only mode we ONLY keep LinkedIn results that are KNOWN/likely Easy
//    Apply: applyCapability 'easy-apply' (stamped by the extension's f_AL=true scrape path —
//    see content/discover.js) is kept; 'unknown' or 'external' (the JobSpy LinkedIn flood) is
//    DROPPED at ingest. A record with NO applyCapability at all is treated as 'unknown'.
//
// Pure + exported for tests. Back-compat: callable as (source, easyApplyOnly) — when no job
// record is passed the capability is treated as absent ('unknown'), so a bare LinkedIn call
// with easyApplyOnly ON is now (correctly) rejected unless the record proves Easy Apply.
// `source` falls back to the record's own source so the browser-fallback / ingest-endpoint
// path is covered too.
// ANY new discovery source must be added to this allowlist or it is SILENTLY DROPPED
// under easyApplyOnly (rejected++ in ingestDiscoveredJobs, no error, no log) — this bit
// us once already with Lever/Greenhouse/Ashby (0 done / ~4 jobs each all-time) before
// they were added below.
function easyApplyIngestEligible(source, easyApplyOnly, job = null) {
  if (!easyApplyOnly) return true;
  const src = String(source || (job && job.source) || '').toLowerCase();
  // Easy-Apply-only mode: KEEP LinkedIn AND Indeed (both have a native in-board apply: LinkedIn
  // Easy Apply, Indeed Indeed-Apply → smartapply). DROP pure aggregators (Glassdoor/Google/Zip).
  // We do NOT gate on a capability flag: discovery is JobSpy-only (applyCapability:'unknown'),
  // so a capability gate would drop EVERY job → empty queue → worse than the flood. Instead the
  // EXECUTOR fast-skips a posting that's external/off-board in ~35ms (detectLinkedInExternalPosting
  // for LinkedIn; the Indeed-host external fast-skip for Indeed) and terminal-skips it (non-retriable),
  // so the queue stays fed and the run blazes past externals to the real Easy-Apply/Indeed-Apply jobs.
  //
  // Greenhouse/Lever/Ashby (ats-boards.js) are ALSO genuinely in-board drivable — their postings
  // are fetched directly from the ATS's own JSON API and every result IS the company's own native
  // apply form (no board/aggregator layer to bounce off of), so they belong in the same allowlist.
  return src === 'linkedin' || src === 'indeed' || src === 'greenhouse' || src === 'lever' || src === 'ashby';
}

// One intake path for every discovery provider. JobSpy and the browser fallback
// therefore share relevance, punishment, ranking, dedup and provenance behavior.
function ingestDiscoveredJobs(source, jobs, { providerName = 'browser', batchId = null } = {}) {
  const s = db.getSettings().autoApply;
  // COOLDOWN FALLBACK: relax easyApplyOnly while LinkedIn Easy-Apply is cooled down (daily cap hit)
  // so external/ATS postings are ingested (and then applied) instead of the queue starving until the
  // cap resets. Reverts to Easy-Apply-only automatically once the cooldown lifts.
  // SUPPLY FALLBACK: the cap is only one way to run out. Far more often the cap is untouched and the
  // queue simply holds no one-click work, so every dispatch fast-skips and the node produces nothing.
  // Ingesting external postings then is what keeps it earning at a lower rate instead of idling.
  const easyApplyOnly = s.easyApplyOnly !== false && !db.easyApplyCooledDown() && !db.easyApplySupplyExhausted();
  const payFamilies = Array.isArray(s.payCheckFamilies) ? s.payCheckFamilies : [];
  let enqueued = 0, rejected = 0, punished = 0, duplicates = 0;
  // WHY each posting was rejected, not just how many. Measured 2026-09-08: four ATS batches in a
  // row reported "found 20, accepted 0" and there was no way to tell whether the filters were
  // working correctly on genuinely off-target roles or silently discarding every good one. The
  // whole queue was down to a single host by then, so knowing which gate was doing the rejecting
  // was the difference between "supply is fine, the postings are wrong" and "a filter is broken".
  //
  // Reasons carry specifics (a company name, a salary figure), so they are normalised down to the
  // GATE that fired before counting - otherwise every posting produces its own unique key and the
  // tally is as useless as the bare number was.
  const rejectReasons = {};
  const noteReject = (reason) => {
    rejected++;
    const r = String(reason || 'unknown');
    const gate = /above your level cap/.test(r) ? 'above-level-cap'
      : /academic\/research/.test(r) ? 'academic-role'
      : /excluded keyword/.test(r) ? 'excluded-keyword'
      : /excluded company/.test(r) ? 'excluded-company'
      : /excluded location/.test(r) ? 'excluded-location'
      : /^outside /.test(r) ? 'outside-country'
      : /below your salary floor/.test(r) ? 'below-salary-floor'
      : /^pay check pending/.test(r) ? 'pay-estimate-pending'
      : /matches none of your keywords/.test(r) ? 'title-keyword-miss'
      : r;
    rejectReasons[gate] = (rejectReasons[gate] || 0) + 1;
  };
  const ranked = [];
  // WATCHLIST — checked BEFORE jobFit, deliberately. A watched company is one where Pierre has a
  // relationship (Syntronic: phone screen 2026-07-23, recruiter Adam Ortner), and "anything they
  // post" is a different question from "anything matching my keywords". A posting from them must
  // surface even when its title sits outside the search list, so the keyword gate must not get a
  // vote. It raises a FLAG and never queues an application — auto-applying generically to a warm
  // contact's company spends the relationship instead of using it.
  const watchEntries = Array.isArray(s.watchlist) ? s.watchlist : [];
  const watchHits = [];
  const watchedUrls = new Set();
  for (const jd of (Array.isArray(jobs) ? jobs : []).slice(0, 100)) {
    if (!jd || !jd.jobUrl) continue;
    for (const entry of watchlist.watchesFor(jd, watchEntries)) {
      watchHits.push({ jd, entry });
      watchedUrls.add(jd.jobUrl);
    }
  }

  for (const jd of (Array.isArray(jobs) ? jobs : []).slice(0, 100)) {
    if (!jd || !jd.jobUrl) { noteReject('no job url'); continue; }
    if (payFamilies.length && payFamilies.includes(roleFamily(jd.title)) && !jd.payEstimate) {
      const est = payEstimate.cached(db, jd.jobUrl);
      if (est) jd.payEstimate = est;
    }
    const verdict = jobFit(jd, s);
    if (verdict.pending) {
      // No pay anywhere yet: estimate it in the background, then run THIS posting through the same
      // intake again. Nothing is stored now, so nothing is lost if the estimate never arrives;
      // the next discovery sweep simply asks again.
      noteReject(verdict.reason);
      payEstimate.kick({
        db, run: (p) => provider.run({ ...p, jobId: null }), job: jd, log,
        onDone: (withEst) => { try { ingestDiscoveredJobs(source, [withEst], { providerName, batchId }); } catch (e) { log.warn('pay-estimate re-ingest failed', e.message); } },
      });
      continue;
    }
    if (!verdict.ok) { noteReject(verdict.reason); continue; }
    // Fix 5(b) + CONFIRMED ROOT CAUSE: in Easy-Apply-only mode, drop postings that are not
    // known/likely Easy Apply — non-LinkedIn boards AND the JobSpy LinkedIn 'unknown'/'external'
    // flood — so they never dominate the queue (they'd only be skipped at dispatch anyway).
    if (!easyApplyIngestEligible(source || jd.source, easyApplyOnly, jd)) { noteReject('easy-apply-only: not one-click'); continue; }
    const probe = { id: null, title: jd.title, company: jd.company, jobUrl: jd.jobUrl, location: jd.location, source: source || jd.source || null };
    let isP = false, rank = 0;
    try { const pid = db.resolveProfileId(probe.source); isP = db.isPunished(probe, pid); rank = isP ? -1 : db.rankJob(probe, pid) + levelPreference(probe.title, s.preferLevel); } catch {}
    if (isP) { punished++; continue; }
    ranked.push({ jd, rank });
  }
  ranked.sort((a, b) => b.rank - a.rank);
  for (const { jd } of ranked) {
    const result = db.transaction(() => {
      const up = db.upsertJob({
        externalId: jd.externalId, source: source || jd.source || null,
        title: jd.title, company: jd.company, location: jd.location,
        jobUrl: jd.jobUrl, description: jd.description || '',
        compensation: jd.salary ? JSON.stringify(jd.salary) : (jd.compensation || ''),
        // SOURCE TAG. A watchlist-sourced application must be distinguishable from cold discovery,
        // because the whole case for the watchlist rests on a 12.5%-vs-4.5% response rate measured
        // over just 16 applications. A tag is unambiguous where a regex over titles is not — and a
        // regex over titles is exactly what I got wrong when first testing this.
        employmentType: jd.employmentType || '', status: 'started',
        tags: watchedUrls.has(jd.jobUrl) ? ['auto-apply', 'watchlist'] : ['auto-apply'],
      });
      if (!up.job) return up;   // refused (untitled) — a discovery row without a title is not a job
      if (up.action === 'created') {
        db.recordEvent({ jobId: up.job.id, type: 'created', source: 'auto-apply', summary: `Discovered via ${providerName}`, data: { provider: providerName, batchId } });
      }
      if (batchId) db.discoveryRecordJob({
        jobId: up.job.id, batchId, provider: providerName, source: source || jd.source || 'unknown',
        rawUrl: jd.jobUrl, applyCapability: jd.applyCapability || 'unknown',
      });
      return { action: up.action, task: db.queueAdd(up.job.id, { mode: s.mode }) };
    });
    if (result.task) enqueued++;
    else duplicates++;
  }
  // Raise the watch flags AFTER ingest, so each alert can carry the stored job id. Recorded and
  // notified once per (job, watch) — `watchSeen` is the dedupe, because discovery re-finds the same
  // posting on every sweep and an alert that cries wolf daily gets ignored, which defeats it.
  const watchAlerts = [];
  for (const { jd, entry } of watchHits) {
    const job = db.findJobByUrl ? db.findJobByUrl(jd.jobUrl) : null;
    const jobId = (job && job.id) || null;
    const key = `watchSeen:${entry.company}|${jd.jobUrl}`;
    if (db.kvGet(key)) continue;
    db.kvSet(key, new Date().toISOString());
    const alert = watchlist.alertFor({ ...jd, id: jobId }, entry);
    watchAlerts.push(alert);
    if (jobId) {
      db.recordEvent({
        jobId, type: 'note', source: 'watchlist',
        summary: `WATCHED COMPANY: ${entry.company} posted "${String(jd.title || '').slice(0, 70)}"`
          + (entry.contact ? ` — contact ${entry.contact}` : ''),
        data: alert,
      });
    }
  }
  if (watchAlerts.length) {
    const list = db.kvGet('watchlistAlerts') || [];
    db.kvSet('watchlistAlerts', [...watchAlerts, ...list].slice(0, 200));
    broadcast('watchlist.hit', { alerts: watchAlerts });
    log.info(`watchlist: ${watchAlerts.length} posting(s) from watched companies`);
  }

  broadcast('queue.updated', { action: 'discover', provider: providerName, batchId });
  broadcast('jobs.updated', { action: 'discover', provider: providerName, batchId });
  return { enqueued, rejected, punished, duplicates, watchAlerts, rejectReasons };
}

function withinWindow(settings) {
  if (settings.runAnytime !== false) return true;                  // 24/7 (default) — ignore the window
  if (!settings.windowStart || !settings.windowEnd) return true;   // no window = any time
  const [sh, sm] = String(settings.windowStart).split(':').map(Number);
  const [eh, em] = String(settings.windowEnd).split(':').map(Number);
  if (![sh, eh].every(Number.isFinite)) return true;   // unparseable window → 'any time' (the default), never a silent dead-stop
  const nowD = new Date();
  const mins = nowD.getHours() * 60 + nowD.getMinutes();
  return mins >= sh * 60 + (sm || 0) && mins <= eh * 60 + (em || 0);
}

// Decide whether a task may run now. Returns { task, context } or { wait }.
// force=true (the dashboard "Test: apply now" button) skips the window/cap/gap
// pacing so the user can shake it out immediately — but still needs enabled.
// Reduce a job URL to its registrable domain, mirroring the extension's registrableDomain() so the
// two agree on what "indeed.com" means (ca.indeed.com and smartapply.indeed.com are the same site).
const QN_MULTI_TLDS = new Set(['co.uk', 'com.au', 'co.jp', 'co.nz', 'co.in', 'com.br', 'co.za', 'com.mx', 'org.uk', 'gov.uk']);
// Account-budget status for every governed platform, for the dashboard and for anyone (human or
// monitor) asking "are we anywhere near the line". Reports searches and applies side by side on
// purpose: reading applies alone is precisely the mistake that let 281 LinkedIn scrapes a day pass
// unnoticed while every visible counter sat at a comfortable ~40.
function safetyStatus(settings) {
  const sfy = (settings && settings.safety) || {};
  const platforms = Object.keys((sfy.platforms) || {});
  const out = { enabled: sfy.enabled !== false, platforms: {} };
  for (const p of platforms) {
    try { out.platforms[p] = safety.budgetSummary({ safety: sfy, platform: p, counts: db.platformTouchCounts(p) }); } catch {}
  }
  out.primary = platforms.filter((p) => safety.ownsPlatform(sfy, p));
  return out;
}

function registrableDomainOf(url) {
  try {
    const h = new URL(String(url)).hostname.replace(/^www\./, '').toLowerCase();
    const parts = h.split('.').filter(Boolean);
    if (parts.length <= 2) return h;
    const last2 = parts.slice(-2).join('.');
    return QN_MULTI_TLDS.has(last2) ? parts.slice(-3).join('.') : last2;
  } catch { return ''; }
}

// A browser-search fallback request that must not open a tab (8 Dec 2026, wall-quiet.js). Returns the deferral to
// report, or null to let the governor decide. Browser search off for the platform: the request is retired. The site
// is quiet after a bot check: it stays claimed and the 5-minute stale sweep puts it back for a later turn.
function fallbackHold(request, s) {
  const src = String((request && request.source) || '').toLowerCase();
  if (!wallQuietLib.browserSearchAllowed(s && s.safety, src)) {
    try { db.discoveryFallbackComplete(request.id, { ok: false, error: 'browser search is off for this platform on this node' }); } catch {}
    return { ok: false, reason: 'browser-search-off', platform: src };
  }
  let wq = null;
  try { wq = db.wallQuiet(src); } catch { wq = null; }
  return wq && wq.quiet ? { ok: false, reason: 'wall-quiet', platform: src, until: wq.until, retryAfterMs: wq.retryAfterMs } : null;
}

async function queueNext(force = false, skipHosts = null) {
  // Free any pool slot held by a task stuck 'running'/'scheduled' (SW eviction / hung
  // tab) so a single stall can't freeze the whole pipeline — checked every dispatch tick.
  try { db.reconcileStaleRunning({ olderThanMinutes: 8 }); } catch {}
  const s = db.getSettings().autoApply;
  // The extension now runs each worker in its OWN dedicated window (one active/visible,
  // un-throttled tab per window — see acquireApplyWindow), so parallelism is safe again.
  // Clamp to a sane max of 3 (more windows = more flag risk + machine load).
  const rawConcurrency = Math.max(1, Math.min(5, Number(s.concurrency) || 1));
  // SAFETY KILL-SWITCH (v11.46.0). In live testing, >1 parallel apply WINDOWS fought for the
  // foreground (multiple windows + the front-to-hydrate net each yanking its window to the front)
  // and FROZE the machine / locked mouse input — the user couldn't even Stop it. Until that
  // focus-steal is made safe for >1 window, FORCE SERIAL regardless of the stored concurrency,
  // gated behind an explicit, default-OFF `parallelApplySafe` flag. The user's concurrency setting
  // is preserved (not reset) but stays INERT until parallel is proven safe again. See [freeze RCA].
  const concurrency = s.parallelApplySafe === true ? rawConcurrency : 1;
  // PER-SITE cap: how many applies may run concurrently on ONE siteKey. All LinkedIn jobs
  // share siteKey 'ats:linkedin', so this is the real LinkedIn parallelism. Default 2 (ban-safe);
  // clamped 1..concurrency. This REPLACES the old boolean "one-per-site" guard that collapsed the
  // whole LinkedIn-dominant queue to serial-of-1 even at concurrency=3. (Inert while serial-forced.)
  const perSiteCap = Math.max(1, Math.min(concurrency, Number(s.perSiteConcurrency) || 2));
  if (!s.enabled) return { task: null, reason: 'disabled', concurrency };
  if (!force) {
    if (!withinWindow(s)) return { task: null, reason: 'outside-window', concurrency };
    const stats = db.queueRunStats();
    if (stats.doneDay >= s.maxPerDay) return { task: null, reason: 'daily-cap', concurrency };
    if (stats.doneHour >= s.maxPerHour) return { task: null, reason: 'hourly-cap', concurrency };
    // SOFT DAILY CAP (anti-ban whole-session shaping): once we've DISPATCHED dailyCap
    // applies (submits + attempts) in the rolling 24h, pause until the window rolls — so an
    // aggressive maxPerHour can't drive a marathon session that throttles/bans the account.
    // Configurable; dailyCap<=0 disables it.
    const dailyCap = Number(s.dailyCap) || 0;
    if (dailyCap > 0 && stats.dispatchedDay >= dailyCap) {
      return { task: null, reason: 'daily-soft-cap', dailyCap, dispatchedDay: stats.dispatchedDay, concurrency };
    }
    // Pace launches from when the PREVIOUS application STARTED (not finished) —
    // otherwise a self-driving loop re-arms the gap on every completion and
    // collapses back to one-per-alarm-tick. The job's own runtime usually
    // absorbs the gap, so serial flows continuously; parallel spaces its starts.
    // SERIAL (concurrency<=1): single global start clock, as before. PARALLEL (concurrency>1):
    // skip the global clock here — pacing is done PER SITE in the candidate loop below, so two
    // DIFFERENT sites can start at once and a single site still can't burst.
    if (concurrency <= 1 && stats.lastStart) {
      const baseGap = s.minGapMinutes + Math.random() * Math.max(0, s.maxGapMinutes - s.minGapMinutes);
      const eligibleAt = new Date(stats.lastStart).getTime() + baseGap * 60000;
      const wait = eligibleAt - Date.now();
      // CLOCK-JUMP GUARD (headless laptop, 2026-07-27): the legitimate wait can NEVER exceed
      // maxGapMinutes. On a box whose system clock jumps ("system time changed" events), a prior
      // apply's `lastStart` can be recorded under a jumped-ahead clock, leaving `eligibleAt` hours
      // in the future — the pump then gets reason='gap' on every 1-min tick and auto-apply stalls
      // for hours (active=0, "stuck on pacing"). Only honour the gap when the wait is within the
      // real max gap (+2s); a larger value means a corrupt clock, so dispatch instead of stalling.
      const maxLegitWaitMs = Math.max(0, s.maxGapMinutes) * 60000 + 2000;
      if (wait > 0 && wait <= maxLegitWaitMs) {
        return { task: null, reason: 'gap', nextEligibleAt: new Date(eligibleAt).toISOString(), concurrency };
      }
    }
  }

  let queued = db.queueList({ state: 'queued' });
  if (!queued.length && !force) {
    // Self-heal: when the queue drains, pull stale retriable failures back in (20-min
    // cooldown, capped attempts) so the pool keeps working even between discovery
    // combos — the engine no longer sits idle on a transient failure pile.
    if (db.retryStaleQueue({ olderThanMinutes: 20, maxAttempts: 4, limit: 10 })) {
      queued = db.queueList({ state: 'queued' });
    }
  }
  if (!queued.length) return { task: null, reason: 'empty', concurrency };
  // INDEED NEWEST FIRST (v11.165.0): Indeed rows trade places among themselves so the walk below meets
  // the newest Indeed posting first; every other row keeps its place. See volume-gates.js.
  queued = volumeGates.orderIndeedNewestFirst(queued, s);
  // Oldest-first (the list is DESC). Retire dead tasks instead of opening a tab for
  // them: a job can become 'submitted' (passive capture / Gmail / applied-sync /
  // manual apply) or be deleted AFTER it was queued, but the task stays 'queued'.
  // P7: drop PUNISHED jobs (skipped 'punished'), then prefer the highest-rankJob
  // candidate among what's left (reward history ↑, geo/staleness ↓) — ADDITIVE: the
  // existing dead-task retirement + dispatch path is unchanged.
  // A1: when LinkedIn's Easy Apply daily cap is cooled down, PIVOT — don't dispatch
  // LinkedIn Easy-Apply jobs (we'd waste the cooldown), but keep flowing external/
  // company-site jobs. Purely additive: only filters while cooled down. We LEAVE the
  // LinkedIn tasks queued (not failed/skipped) so they resume after the cooldown.
  let cooledDown = false;
  try { cooledDown = db.easyApplyCooledDown(); } catch {}
  let easyApplyDeferred = false;
  let signedOutDeferred = false;
  let hostDeferred = false;
  let safetyDeferred = null;   // the first safety-governor refusal, kept so /queue/next can say WHY
  // Memoized per call: the loop below walks EVERY queued task (300+ on a full queue) but there are
  // only a handful of distinct platforms, and the answer cannot change mid-loop — nothing is
  // dispatched until after it. Without this it was 2 SQL reads per queued task, per pump.
  const safetyCache = new Map();
  const safetyGateFor = (platform) => {
    if (!safetyCache.has(platform)) {
      // Hand-outs not yet charged (their tab has not reported 'running') count as touches at hand-out time, so two
      // claims a second apart can no longer both pass the gap and the hourly budget (wall-quiet.js withClaimsInFlight).
      let inflight = null;
      try { inflight = db.platformClaimsInFlight(platform); } catch { inflight = null; }
      const adj = wallQuietLib.withClaimsInFlight({
        counts: db.platformTouchCounts(platform),
        lastTouchAt: db.lastPlatformTouchAt(platform, 'apply'),   // includes refunded page views — spacing
        lastApplyAt: db.lastPlatformApplyAt(platform),            // real applications only — pacing
        inflight,
      });
      safetyCache.set(platform, safety.decideTouch({
        safety: s.safety,
        platform,
        kind: 'apply',
        requireConfig: true,
        counts: adj.counts,
        lastTouchAt: adj.lastTouchAt,
        lastApplyAt: adj.lastApplyAt,
      }));
    }
    return safetyCache.get(platform);
  };
  // PER-JOB PASS-OVER DIAGNOSTIC. The deferral flags below collapse into ONE reason string, so a
  // queue that looks full while nothing dispatches gives no clue which guard excluded which job
  // (live: 69 Indeed jobs silently held during an Easy-Apply cooldown, reported only as
  // 'easyapply-cooldown' because the LinkedIn jobs set that flag first). Record why each job was
  // passed over so /queue/next can say it outright. Diagnostic only - never changes dispatch.
  const passedOver = [];
  // Grouped for the response: how many jobs each guard held back, with a couple of examples.
  const passOverSummary = () => {
    const by = {};
    for (const p of passedOver) {
      const key = String(p.why).split(':')[0];
      by[key] = by[key] || { count: 0, sources: {}, examples: [] };
      by[key].count++;
      by[key].sources[p.source || '?'] = (by[key].sources[p.source || '?'] || 0) + 1;
      if (by[key].examples.length < 2) by[key].examples.push(p.why);
    }
    return by;
  };
  const passOver = (t, j, why) => {
    if (passedOver.length < 40) passedOver.push({ taskId: t.id, source: (j && j.source) || '', why });
  };
  let siteDeferred = false;
  let workdayDeferred = false;
  const wdByTask = new Map();       // task id -> workdayGate.decide() for the Workday jobs that may go out
  const wdPrepTenants = new Set();  // one prepare-account task per employer per pick   // a Workday job waited on its employer's OK / sign-in (workday-gate.js)
  let siteGapDeferred = false;
  let siteGapNextAt = null;
  // PER-SITE in-flight COUNT (not a boolean) + per-site last-start clock — drives the cap +
  // pacing below. Recomputed every /queue/next (queueActiveSiteKeys reads scheduled+running, so
  // a freshly-scheduled task is counted, and queueNext returns one task per call → no over-pick).
  const siteKeyCounts = new Map();
  let siteLastStart = {};
  if (!force && concurrency > 1) {
    try { for (const x of db.queueActiveSiteKeys()) { if (x.siteKey) siteKeyCounts.set(x.siteKey, (siteKeyCounts.get(x.siteKey) || 0) + 1); } } catch {}
    try { siteLastStart = db.lastStartBySiteKey({ minutes: 30 }); } catch {}
  }
  // BOUNDED SCAN — how many dispatchable candidates to collect before stopping.
  // This loop used to walk EVERY queued task (getJob + isPunished + jobFit each), and then rankJob
  // ran per candidate. At 321 queued that is ~1000 SQL reads per pump, and live on the laptop
  // 2026-08-18 /queue/next simply stopped answering: 415 of 419 requests got NO response, the two
  // that did took 3.9-5.2s, and the pump asked once a minute forever while 312 LinkedIn jobs sat
  // queued. Budget (28/40), signed-out latch (0), Easy-Apply cooldown (expired) and the host breaker
  // (no skipHosts sent) were all clear - the endpoint was the stall, and 44 tasks stranded in-flight
  // because claims were made server-side that the pump never received.
  // We only need enough candidates to rank well, not all of them. Scanning oldest-first means the
  // window is the oldest N dispatchable jobs, so nothing starves. Every gate still runs on each
  // scanned task; the deferral reasons below are only consulted when NO candidate was found, and we
  // stop only AFTER finding candidates, so their meaning is unchanged.
  const SCAN_TARGET = Math.max(25, concurrency * 8);
  const candidates = [];
  // Jobs held back ONLY by the per-site pacing gap. The gap exists to space applies within one
  // site, which is right while other sites are available — but during an Easy-Apply cooldown
  // Indeed is the ONLY dispatchable source, and every Indeed job shares one site key, so that
  // single timer stalled the whole pipeline (live: 321 queued, nothing running all night).
  // Holding them here lets us fall back to one when there is genuinely nothing else to do.
  const gapOnly = [];
  // PREDICTED-EXTERNAL EARLY SKIP (v11.161.0). A JobSpy LinkedIn result with no LinkedIn job id is
  // almost never Easy Apply (live 30 Nov 2026: 1 done out of ~108), yet each one still took a dispatch
  // slot - open the tab, look, skip "no Easy Apply" - plus the pacing gap after it. Retire them here,
  // before dispatch, while Easy-Apply-only is genuinely in force (same expression as ingest: when the
  // cooldown or supply fallback has relaxed it, external postings are wanted and are left alone).
  // autoApply.skipPredictedExternal: 'on' (default) | 'shadow' (count only, change nothing) | 'off'.
  // The lastError wording deliberately avoids the supply-exhaustion regex, and 'skipped early:' rows
  // are excluded from both that window and the soft daily cap: no tab was opened, so no attempt.
  const predictedMode = ['on', 'shadow', 'off'].includes(s.skipPredictedExternal) ? s.skipPredictedExternal : 'on';
  let predictedGate = false;
  if (predictedMode !== 'off') {
    try { predictedGate = s.easyApplyOnly !== false && !cooledDown && !db.easyApplySupplyExhausted(); } catch {}
  }
  let predictedSkipped = 0;
  let predictedShadow = 0;
  // WALL BURST (2 Dec 2026): right after a real wall lift, that site's queued jobs are scanned first (the loop walks from
  // the END of the list) and ranked first below, so the fresh clearance turns into applications. Gates are unchanged.
  let burstIds = null;
  try { const wb = db.wallBurstTaskIds(); if (wb && wb.ids.size) burstIds = wb.ids; } catch { burstIds = null; }
  if (burstIds && !force) queued = [...queued.filter((t) => !burstIds.has(t.id)), ...queued.filter((t) => burstIds.has(t.id))];
  for (let i = queued.length - 1; i >= 0; i--) {
    const t = queued[i];
    const j = db.getJob(t.jobId);
    if (!j || !j.jobUrl) { db.queuePatch(t.id, { state: 'failed', lastError: 'job missing or has no URL' }); continue; }
    if (j.status === 'submitted') {
      db.queuePatch(t.id, { state: 'skipped', lastError: 'already applied' });
      broadcast('queue.updated', { taskId: t.id, state: 'skipped' });
      continue;
    }
    if (s.easyApplyOnly !== false && String(j.source || '').toLowerCase() === 'glassdoor') {
      db.queuePatch(t.id, { state: 'skipped', lastError: 'Glassdoor is skipped in Easy-Apply-only mode (no reliable Easy Apply badge)' });
      broadcast('queue.updated', { taskId: t.id, state: 'skipped' });
      continue;
    }
    // STALE INDEED (v11.165.0): a posting first seen more than autoApply.indeedMaxAgeDays (default 21)
    // ago is retired before a tab is opened - on 3 Dec most of them were external, no Easy Apply.
    const staleInd = volumeGates.staleIndeed(j, t, s);
    if (staleInd) {
      db.queuePatch(t.id, { state: 'skipped', lastError: `skipped early: stale Indeed posting (first seen ${staleInd.age} days ago, limit ${staleInd.max})` });
      broadcast('queue.updated', { taskId: t.id, state: 'skipped' });
      continue;
    }
    let predicted = false;
    if (predictedGate) { try { predicted = db.predictedExternalLinkedIn(j); } catch {} }
    if (predicted && predictedMode === 'on') {
      db.queuePatch(t.id, { state: 'skipped', lastError: 'skipped early: predicted external (JobSpy LinkedIn result without a LinkedIn job id)' });
      broadcast('queue.updated', { taskId: t.id, state: 'skipped' });
      predictedSkipped++;
      continue;
    }
    if (predicted) predictedShadow++;   // shadow: counted, still dispatchable
    let punished = false;
    try { punished = db.isPunished(j, db.resolveProfileId(j.source)); } catch {}
    if (punished) {
      db.queuePatch(t.id, { state: 'skipped', lastError: 'punished' });
      broadcast('queue.updated', { taskId: t.id, state: 'skipped' });
      continue;
    }
    // RE-APPLY the relevance gate at dispatch (not just at ingest). excludeCompanies/
    // excludeKeywords/seniority can be edited AFTER a job was queued; without this re-check the
    // old queue keeps dispatching jobs the user just excluded (e.g. ~140 staffing reposters).
    // This makes filter edits retroactive — they purge the standing queue on the next pump.
    const payFams = Array.isArray(s.payCheckFamilies) ? s.payCheckFamilies : [];
    if (payFams.length && payFams.includes(roleFamily(j.title))) {
      const est = payEstimate.cached(db, j.jobUrl);
      if (est) j.payEstimate = est;
    }
    const fitNow = jobFit(j, s);
    if (!fitNow.ok && !fitNow.pending) {
      db.queuePatch(t.id, { state: 'skipped', lastError: `filtered: ${fitNow.reason}` });
      broadcast('queue.updated', { taskId: t.id, state: 'skipped' });
      continue;
    }
    if (fitNow.pending) {
      // Queued before its pay was checked (the family was switched on later). Hold it, never skip
      // it: the estimate arrives in the background and the next pump decides.
      payEstimate.kick({ db, run: (p) => provider.run({ ...p, jobId: j.id || null }), job: j, log });
      passOver(t, j, 'pay-check: estimating pay before applying');
      continue;
    }
    // WORKDAY EMPLOYER GATE (workday-gate.js): a Workday job needs an account at that employer,
    // which needs Pierre's OK and his own sign-in. Until the employer is signed in, hold the job
    // queued (never skip it). Not force-bypassable: "run now" cannot create an account either.
    // 3 Dec 2026: under Pierre's standing OK a Workday job may go out in PREPARE-ACCOUNT mode: the
    // extension opens the employer's Create Account page, fills only the email and parks it for his 3
    // clicks in Nexus Pulse (Chrome's suggested password, "I agree", Create Account).
    const wd = workdayGate.decide(j, db.getSettings());
    if (wd.action === 'hold') { workdayDeferred = true; passOver(t, j, wd.reason); continue; }
    if (wd.action === 'prepare-account') {
      if (wdPrepTenants.has(wd.tenant)) { workdayDeferred = true; passOver(t, j, `workday-create: one ${wd.label} account page at a time`); continue; }
      wdPrepTenants.add(wd.tenant);
    }
    if (wd.action !== 'none') wdByTask.set(t.id, wd);
    if (cooledDown && !db.easyApplyEligible(j)) { easyApplyDeferred = true; passOver(t, j, 'easyapply-cooldown: LinkedIn job held while the daily cap is spent'); continue; }
    // SIGNED OUT: a signed-out browser cannot apply on LinkedIn, so dispatching LinkedIn jobs would
    // only generate sign-in-wall requests. Hold them (not skip — they are perfectly good jobs) and
    // let non-LinkedIn work continue. Clears itself the moment a LinkedIn task succeeds again.
    if (!db.signedOutEligible(j)) { signedOutDeferred = true; passOver(t, j, 'signed-out: LinkedIn job held until the browser is signed in again'); continue; }
    // NOT-BEFORE DEFERRAL: a queued task whose scheduled_at is in the FUTURE is waiting out a
    // transient site condition (the extension's host circuit breaker sets this when a host starts
    // serving a Cloudflare/verification wall). Leave it QUEUED and take the next candidate, the
    // same way the Easy-Apply cooldown defers instead of burning the job.
    //
    // Why this exists: the breaker used to PATCH those tasks to state 'skipped', which is terminal
    // and non-retriable. Live 2026-07-20, Indeed began serving a challenge and the breaker
    // destroyed 40+ queued jobs in ten minutes, all with attempts=0 -- never even attempted --
    // draining the Indeed queue from 60 to 16. A transient wall must never permanently discard a
    // job. Normal queued tasks carry a past scheduled_at, so this is a no-op for them.
    if (!force && t.scheduledAt && Date.parse(t.scheduledAt) > Date.now()) { hostDeferred = true; passOver(t, j, `scheduled-later: not due until ${t.scheduledAt}`); continue; }
    // WALL QUIET (8 Dec 2026, wall-quiet.js): BotView reported a bot check on this job's site, so no new page is
    // opened there until the quiet runs out or a person lifts the check. A manual "run now" (force) still goes: it is
    // a person's deliberate choice, not the automatic traffic that kept re-raising the check.
    if (!force) {
      let wq = null;
      try { wq = db.wallQuiet(j.jobUrl); } catch { wq = null; }
      if (wq && wq.quiet) { hostDeferred = true; passOver(t, j, `wall-quiet: ${wq.host} showed a bot check, no new page there until ${wq.until}`); continue; }
    }
    // NEVER HAND OUT A JOB FOR A HOST THE BREAKER IS ALREADY HOLDING DOWN.
    // The extension's circuit breaker lives in the SW, so the server used to dispatch walled jobs
    // blindly: the pump did GET /queue/next (which CLAIMS the task, marking it 'scheduled'), then
    // checked the breaker, then PATCHed it back to 'queued' — and that release PATCH is
    // `.catch(() => {})`, so any failure leaves the task claimed and stranded until the reconciler
    // reclaims it. Live 2026-08-09: ~12 stranded claims/hour, 106 of 164 on Indeed, and 11 of 12
    // sampled had host-wall history. The pump also churns through up to 25 of these per pump.
    // Passing the breaker's hosts up front removes the claim/release cycle entirely — no claim, no
    // PATCH, nothing to strand.
    if (!force && skipHosts && skipHosts.size) {
      const host = registrableDomainOf(j.jobUrl);
      if (host && skipHosts.has(host)) { hostDeferred = true; passOver(t, j, `host ${host} is under the extension's bot-challenge breaker — not claimed`); continue; }
    }
    // PLATFORM SAFETY GOVERNOR — the per-account budget that covers applies AND discovery searches
    // under one ceiling (app/src/safety.js). Deliberately NOT `force`-bypassable: a manual "run now"
    // is still a request LinkedIn counts, and the whole point of this brake is that no path around
    // it exists. Unconfigured platforms (Greenhouse/Lever/Ashby/company sites) are ungoverned and
    // keep flowing — see isConfiguredPlatform for why the two call sites default opposite ways.
    const platform = String(j.source || '').toLowerCase();
    const safetyGate = safetyGateFor(platform);
    if (!safetyGate.ok) {
      safetyDeferred = safetyDeferred || safetyGate;
      passOver(t, j, `safety-${safetyGate.reason}: ${platform} held by the account budget`
        + (safetyGate.used !== undefined ? ` (${safetyGate.used}/${safetyGate.budget})` : ''));
      continue;
    }
    const siteKey = db.taskSiteKey(j);
    if (!force && concurrency > 1 && siteKey) {
      // (1) PER-SITE CAP — never run more than perSiteCap applies on one site at once.
      if ((siteKeyCounts.get(siteKey) || 0) >= perSiteCap) { siteDeferred = true; passOver(t, j, `site-cap: ${siteKey} already at ${perSiteCap} in flight`); continue; }
      // (2) PER-SITE GAP — space starts WITHIN a site (anti-throttle/ban) without serializing
      // different sites. gapMin = baseGap/perSiteCap so the site fills to its cap over one window.
      const last = siteLastStart[siteKey];
      if (last) {
        const baseGap = s.minGapMinutes + Math.random() * Math.max(0, s.maxGapMinutes - s.minGapMinutes);
        const eligibleAt = new Date(last).getTime() + (baseGap / perSiteCap) * 60000;
        if (Date.now() < eligibleAt) {
          siteGapDeferred = true;
          if (!siteGapNextAt || eligibleAt < siteGapNextAt) siteGapNextAt = eligibleAt;
          passOver(t, j, `site-gap: ${siteKey} pacing until ${new Date(eligibleAt).toISOString()}`);
          gapOnly.push({ t, j, order: i });   // keep it: usable if NOTHING else can run
          continue;
        }
      }
    }
    candidates.push({ t, j, order: i });   // order = oldest-first index (lower = older)
    if (candidates.length >= SCAN_TARGET) break;   // window full - rank these rather than walk the rest
  }
  if (predictedSkipped) log.info(`queue: skipped early ${predictedSkipped} predicted-external LinkedIn job(s) before dispatch`);
  if (predictedShadow) log.info(`queue: shadow - would skip early ${predictedShadow} predicted-external LinkedIn job(s) (autoApply.skipPredictedExternal=shadow)`);
  // Nothing dispatchable BUT we held back LinkedIn jobs for the cooldown → tell the pump
  // why it's idling (it isn't out of work; it's waiting out the Easy-Apply cap).
  // Nothing at all is runnable but some jobs are only waiting on the intra-site gap → release the
  // oldest one. Pacing must never become a deadlock when a single site is all that is left.
  if (!candidates.length && gapOnly.length) {
    gapOnly.sort((a, b) => b.order - a.order);   // oldest-first (queue list is DESC)
    candidates.push(gapOnly[0]);
  }
  // Idling because the account budget says so. Ranked FIRST among the deferral reasons: it is the
  // most consequential one and the one whose invisibility caused the 2026-08-10 restriction. The
  // pump uses retryAfterMs to sleep for real (hours, during quiet hours) instead of re-asking.
  if (!candidates.length && safetyDeferred) {
    return {
      task: null, reason: `safety-${safetyDeferred.reason}`, concurrency,
      safety: safetyDeferred, retryAfterMs: safetyDeferred.retryAfterMs,
      passedOver: passOverSummary(),
    };
  }
  if (!candidates.length && easyApplyDeferred) return { task: null, reason: 'easyapply-cooldown', concurrency, passedOver: passOverSummary() };
  // Idling on purpose because the browser is signed out — a distinct, actionable reason rather than
  // the generic 'empty', so the dashboard and any monitor can say what is actually wrong.
  if (!candidates.length && signedOutDeferred) return { task: null, reason: 'signed-out', concurrency, signedOut: db.signedOutStatus(), passedOver: passOverSummary() };
  // Held back for a host serving a verification wall — idling on purpose, not out of work.
  if (!candidates.length && hostDeferred) return { task: null, reason: 'host-cooldown', concurrency, passedOver: passOverSummary() };
  // Only Workday jobs were waiting, on Pierre's OK or sign-in for their employer: say so, not 'empty'.
  if (!candidates.length && workdayDeferred && !siteGapDeferred && !siteDeferred) return { task: null, reason: 'workday-employer', concurrency, passedOver: passOverSummary() };
  // Per-site gap wins over site-busy as the idle reason so the pump's gapTimer wakes it exactly
  // when the next same-site start becomes eligible (bounded), instead of idling to the next alarm.
  if (!candidates.length && siteGapDeferred) return { task: null, reason: 'gap', nextEligibleAt: new Date(siteGapNextAt).toISOString(), concurrency };
  if (!candidates.length && siteDeferred) return { task: null, reason: 'site-busy', concurrency };
  if (!candidates.length) return { task: null, reason: 'empty', concurrency };
  // Rank candidates: highest rankJob first; ties broken by oldest-first (stable original order).
  for (const c of candidates) { try { c.rank = db.rankJob(c.j, db.resolveProfileId(c.j.source)) + levelPreference(c.j.title, s.preferLevel); } catch { c.rank = 0; } }
  if (burstIds) for (const c of candidates) if (burstIds.has(c.t.id)) c.rank += 1000;   // the burst site first, best fit first within it
  candidates.sort((a, b) => (b.rank - a.rank) || (a.order - b.order));
  let task = candidates[0].t, job = candidates[0].j;
  if (!task) return { task: null, reason: 'empty', concurrency };
  const wdSel = wdByTask.get(task.id) || null;
  if (wdSel && wdSel.action === 'prepare-account') {
    try { const p = workdayGate.prepareDispatchPatch(db.getSettings(), wdSel.tenant, { label: wdSel.label }); if (p.ok) db.patchSettings(p.patch); } catch { /* best effort: the in-flight mark only prevents a duplicate page */ }
    log.info(`workday: preparing the ${wdSel.label} ${wdSel.step === 'sign-in' ? 'Sign In' : 'Create Account'} page for task ${task.id}`);
  }

  // Honour the explicit picks from the Auto-apply page; fall back to the
  // source-matched profile, then to one DERIVED from learned answers (so it
  // works even with no saved profile), then the active résumé.
  let profile = (s.profileId && db.listProfiles().find((p) => p.id === s.profileId))
    || db.profileForSource(job.source);
  // The REAL profile whose memory this job reads/writes (resolveProfileId never
  // returns 'derived'); the executor scopes its qa lookups + answer-recording to it.
  const profileId = (profile && profile.id && profile.id !== 'derived') ? profile.id : db.resolveProfileId(job.source);
  if (!profile) profile = db.deriveProfileFromLearned(profileId);
  // Base résumé by role family (resume/base-picker.js): an IT or hybrid job uploads its approved
  // base; everything else keeps the explicit pick, then the default, exactly as before.
  const { doc: resume } = basePicker.resumeForJob(db, job, db.getSettings());
  // THE OTHER WAY AN ANSWER REACHES A REAL FORM.
  //
  // These harvested fields are shipped to the extension, which matches them against the page
  // itself. No recall path is involved, so the gate added to qaLookup on 2026-09-04 does not apply
  // here. The live bank held "are you legally authorized to work in the united states" answered
  // "Yes", scraped off a LinkedIn form. Pierre is a Canadian citizen who needs sponsorship for a US
  // role, and auto-apply would have typed that answer onto a real application.
  //
  // Work authorisation, sponsorship, citizenship and clearance never travel in this bundle. The
  // structured profile still carries his true, self-entered answers, and anything not covered by
  // that parks the application for him rather than being guessed at.
  //
  // THE SALARY FLOOR DID NOT REACH THIS PATH EITHER.
  //
  // guardrails.js refuses to let the AI agent type a number below his floor, and that guard is
  // real, but it only wraps the agent's `fill` tool. These harvested fields go straight to the
  // extension, which matches them against the page itself, so nothing checked them at all.
  //
  // Live on the laptop 2026-09-06, with autoApply.salaryFloor set to 90000 and his profile reading
  // "CAD 100,000-110,000": six distinct harvested answers were being shipped that start at 85,000.
  //     "85000"                                    what is your desired annual base salary
  //     "85000-110000"                             what are your salary requirements
  //     "Desired base salary: CAD 85,000-110,000." to help us understand your expectations
  //
  // Fixing those seven rows by hand would not have held, because the next one harvested tomorrow
  // ships again. The floor belongs on the path, not in the data.
  //
  // salaryBelowFloor is the agent guard's own rule, exported rather than reimplemented, because two
  // copies of a policy are two policies. One of the live rows here
  // has a neutral label ("to help us understand your expectations") and only its VALUE says salary.
  // lowestSalaryIn accepts only 4-7 digit numbers between 20,000 and 1,000,000, so years of
  // experience, dates, counts and phone numbers all return null and are untouched.
  const salaryFloor = Number(s.autoApply && s.autoApply.salaryFloor) || 0;
  const belowFloor = (f) => guardrails.salaryBelowFloor(f.label || f.key || '', f.value, salaryFloor) !== null;
  // ...and the same for a start date that has already passed. Thirteen live rows held one. This
  // bundle is the path with no recall in it, so recallOk's copy of the rule never runs here.
  const staleDate = (f) => answerShape.staleStartDate(f.label || f.key || '', f.value);
  // Since 3 Dec 2026 a stored start DATE is not withheld but served as today + notice
  // (answer-shape.rollStartDate), so staleDate below only ever sees rolled, current dates.
  const nDays = (() => { const n = Number(s.autoApply && s.autoApply.noticeDays); return n > 0 && n <= 120 ? n : answerShape.DEFAULT_NOTICE_DAYS; })();
  const harvestedAll = db.profileFieldList(profileId).filter((f) => f.value)
    .map((f) => { const v = answerShape.rollStartDate(f.label || f.key || '', f.value, new Date(), nDays); return v === f.value ? f : { ...f, value: v }; });
  const harvested = harvestedAll.filter((f) => !db.isHighStakesQuestion(f.label || f.key || '') && !belowFloor(f) && !staleDate(f));
  const withheld = harvestedAll.length - harvested.length;
  if (withheld) log.info(`autofill bundle: withheld ${withheld} harvested answer(s) (work authorisation, self-ID, below the salary floor, or a start date already past) from ${job.company || 'this job'}`);
  const siteCfg = s.sites?.[String(job.source || '').toLowerCase()] || {};
  let mode = siteCfg.mode || task.mode || s.mode;

  // "Watch & Teach the next application" armed from the dashboard? Make THIS dispatch run
  // supervised (Step/Run + Fix-this overlay, on-screen) and CLEAR the flag (one-shot). The
  // executor already handles mode === 'supervised'; context.supervised drives the SW's
  // supervised entry path (no 3.5-min hard cap — the human paces it).
  let superviseThis = false;
  try {
    if (db.kvGet('superviseNext')) {
      superviseThis = true;
      mode = 'supervised';
      db.kvSet('superviseNext', null);   // one-shot: consume it
    }
  } catch {}

  // ---- Apprenticeship Engine [P5]: resolve a replay recipe for this (ats, company) ----
  // Classify the live job URL to (ats, companyKey); companyKey falls back to a normalized
  // job.company when the ATS doesn't encode one (linkedin/indeed/direct). resolveRecipe
  // blends the ATS recipe + the company overlay. ALL of this is best-effort: a throw or a
  // missing recipe must NOT block dispatch — the executor's replay path is gated and
  // additive, so an absent/empty recipe simply means it runs today's discover flow.
  let recipe = null, recipeAts = null, recipeCompany = null;
  try {
    const cls = db.classifyAts(job.jobUrl);
    recipeAts = cls.ats || null;
    recipeCompany = cls.companyKey || db.normCompanyKey(job.company) || null;
    if (recipeAts) recipe = db.resolveRecipe(recipeAts, recipeCompany, profileId);
  } catch (e) { log.warn && log.warn('resolveRecipe failed (replay disabled for this task):', e?.message || e); }

  db.queuePatch(task.id, {
    state: 'scheduled',
    handoffToken: null,
    scheduledAt: new Date().toISOString(),
    transcriptAppend: { note: `scheduled (mode=${mode})` },
  });
  broadcast('queue.updated', { taskId: task.id, state: 'scheduled' });
  // Budget is spent when a REAL browser session starts (the PATCH to state='running' below), NOT
  // here at claim time.
  //
  // The original rule charged on claim, reasoning that an apply which fails or parks still cost the
  // platform a session's worth of page loads. That holds when a claim always opens a browser — but
  // it does not. Live 2026-08-14: LinkedIn tasks were claimed every ~10 min for 6+ hours, the
  // executor NEVER launched (no "executor started in tab", attempts=0), the watchdog recycled them,
  // and each recycle charged again. Result: 30/30 applies recorded, ZERO applications made, and the
  // governor then hard-blocked the platform on traffic that never happened. Raising the budget only
  // bought an hour before the phantom charges refilled it.
  //
  // Charging at 'running' keeps the original intent — a failed/parked apply still counts, because the
  // browser really did load the page — while a claim that never opens a browser costs nothing.

  return {
    task: { ...task, mode },
    concurrency,
    context: {
      job,
      profile: profile || null,
      profileId,
      // WORKDAY (workday-gate.js): null for every other job. prepare-account = open Create Account (or
      // Sign In when the account exists), fill ONLY the email, mark the tab for Nexus Pulse and park.
      // Never the password, the terms box or the Create button: those are Pierre's 3 clicks.
      workday: wdSel ? {
        mode: wdSel.action, step: wdSel.step || null, tenant: wdSel.tenant, label: wdSel.label,
        email: wdSel.action === 'prepare-account' ? workdayGate.profileEmail(profile) : '',
      } : null,
      bringToFront: !!s.bringToFrontToHydrate,   // SW focuses the apply window so an occluded page isn't throttled
      frontToHydrate: s.frontToHydrate !== false,  // reactive front-until-hydrated when the apply tab reports itself occluded (default ON)
      // HOLD THE WALL FOR PIERRE (2 Dec 2026). The executor gave a Cloudflare check 30 s before parking unless someone
      // moved the mouse IN that tab, so the tab was gone before Pierre could open the Nexus Pulse viewer, and his
      // click never landed on a live application. While BotView relays bot checks to him, hold it open this long
      // (autoApply.humanCheckHoldSeconds, default 300, 0 = the old 30 s probe); solved in place, the same tab carries on.
      humanCheckHoldMs: (() => {
        try {
          if (!db.humanRelayActive()) return 0;
          const sec = s.humanCheckHoldSeconds === undefined ? 300 : Number(s.humanCheckHoldSeconds);
          return Number.isFinite(sec) && sec > 0 ? Math.min(360, sec) * 1000 : 0;
        } catch { return 0; }
      })(),
      // COOLDOWN: relax easyApplyOnly for the EXECUTOR too, so it DRIVES external/company-site postings
      // instead of fast-skipping them ("External site skipped") while LinkedIn Easy-Apply is capped —
      // otherwise the dispatched external/Indeed jobs get skipped and the node still produces nothing.
      // ...and relax it for supply exhaustion too, otherwise the external jobs the ingest fallback
      // just let in would be dispatched and then fast-skipped by the executor - producing nothing.
      // Both flags must agree or the two halves fight each other.
      easyApplyOnly: s.easyApplyOnly !== false && !db.easyApplyCooledDown() && !db.easyApplySupplyExhausted(),
      // One-shot "Watch & Teach the next application" armed from the dashboard → run this
      // dispatch supervised, on-screen (Step/Run + Fix-this). bringToFront so it's visible.
      ...(superviseThis ? { supervised: true, bringToFront: true } : {}),
      harvested,
      // Replay recipe (P5) — gated + additive in the executor; null when none resolves.
      recipe,
      recipeAts,
      recipeCompany,
      resume: resume ? {
        id: resume.id, name: resume.name, mime: resume.mime,
      } : null,
      aiConfidenceMin: s.aiAnswerConfidenceMin,
      // Knockout-No skip (2 Dec 2026, Pierre: "Skip poor matches"): OFF unless autoApply.skipOnKnockoutNo
      // is true. The executor then skips a job whose REQUIRED core-requirement question is honestly No.
      skipOnKnockoutNo: s.skipOnKnockoutNo === true,
      // Fit filters the executor re-checks against the live job page (a manually
      // queued job can bypass the discovery gate; and only the page has the
      // "needs N years" requirement text).
      fit: {
        experienceYears: s.experienceYears || 0,
        seniorityMax: s.seniorityMax || 'any',
        excludeKeywords: s.excludeKeywords || [],
        excludeCompanies: s.excludeCompanies || [],
        excludeLocations: s.excludeLocations || [],
        company: job.company || '',
        location: job.location || '',
      },
    },
  };
}

// ============================================================
// Document-folder indexing (read-only crawl of a user-linked directory).
// Smart: classifies each file by its name AND the folders above it, scores how
// likely it's a real/current application document, skips junk, and auto-rescans
// on startup + on filesystem changes (debounced fs.watch).
// ============================================================
const FOLDER_EXT_RX = /\.(pdf|docx?|txt|md|rtf|odt)$/i;
const MAX_INDEX_FILE_BYTES = 15 * 1024 * 1024;
const IGNORE_FILE_RX = /(^~\$|^\.~|\.tmp$|\.bak$|^thumbs\.db$|^desktop\.ini$|\(conflicted copy| - copy|backup of )/i;
const SKIP_DIR_RX = /^(node_modules|\$recycle\.bin|system volume information|\.git|appdata)$/i;
const RESUME_RX = /\b(resumes?|résumés?|cv|cvs|curriculum)\b/i;
const COVER_RX  = /\b(cover\s*letters?|coverletters?|lettres?\s*de\s*motivation|motivation)\b/i;

// Deterministic résumé fields (contacts + links) — pure module, merged with the
// AI parse so the obvious things always come through. See resumefields.js.
const { deterministicResumeFields } = require('./resumefields');

function isUnsafeFolder(p) {
  const r = path.resolve(p);
  if (/^[A-Za-z]:\\?$/.test(r) || r === path.parse(r).root) return true;   // drive/filesystem root
  const lower = r.toLowerCase();
  const banned = [
    'c:\\windows', 'c:\\program files', 'c:\\program files (x86)', 'c:\\programdata',
    '/system', '/usr', '/bin', '/sbin', '/etc', '/var', '/private',
  ];
  return banned.some((b) => lower === b || lower.startsWith(b + path.sep));
}

// Classify a file from its name + the folder names above it. Returns
// { role, importance } where importance ranks how likely it's a real, current
// application document (drives ordering + which docs surface as candidates).
function classifyDoc(relDir, name, mtimeMs) {
  const fileHay = ' ' + name.toLowerCase() + ' ';
  const dirHay = ' ' + relDir.toLowerCase().replace(/[\\/]+/g, ' ') + ' ';
  let role = 'other', importance = 10;

  if (COVER_RX.test(fileHay)) { role = 'cover_letter'; importance = 60; }
  else if (RESUME_RX.test(fileHay)) { role = 'resume'; importance = 75; }
  // A file living in a "Resumes"/"Cover letters" folder takes that role even if
  // the filename is generic, and gets a confidence boost.
  if (RESUME_RX.test(dirHay)) { if (role === 'other') role = 'resume'; importance += 25; }
  if (COVER_RX.test(dirHay)) { if (role === 'other') role = 'cover_letter'; importance += 22; }

  if (/\b(application|applications|job|jobs|career|careers|postul)/.test(fileHay + dirHay)) importance += 15;
  if (/\b(final|current|latest|master|active|signed|20\d\d)\b/.test(fileHay)) importance += 18;
  if (/\b(old|older|archive|archived|draft|drafts|backup|copy|previous|outdated|sample|example|test)\b/.test(fileHay + dirHay)) importance -= 28;
  if (/\b(template|templates|boilerplate)\b/.test(fileHay + dirHay)) importance -= 8;   // useful but not "current"

  const ageDays = (Date.now() - mtimeMs) / 86400000;
  if (ageDays < 90) importance += 15;
  else if (ageDays < 540) importance += 6;
  else if (ageDays > 1460) importance -= 12;

  return { role, importance: Math.max(0, importance) };
}

// Walk a linked folder, classify + extract text + keywords per supported file,
// upsert into the library (deduped by path; unchanged files skip re-extraction),
// and prune entries whose source file vanished. Returns { indexed, summary }.
async function scanFolder(folder) {
  const s = db.getSettings().documents;
  const maxFiles = s.maxFolderFiles || 2000;
  const maxDepth = s.maxFolderDepth || 6;
  const topN = s.keywordCount || 12;

  const found = [];
  const walk = (dir, depth) => {
    if (depth > maxDepth || found.length >= maxFiles) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (found.length >= maxFiles) break;
      if (e.name.startsWith('.') || SKIP_DIR_RX.test(e.name)) continue;
      if (e.isSymbolicLink && e.isSymbolicLink()) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full, depth + 1);
      else if (e.isFile() && FOLDER_EXT_RX.test(e.name) && !IGNORE_FILE_RX.test(e.name)) found.push(full);
    }
  };
  walk(folder.path, 0);

  const summary = { resume: 0, cover_letter: 0, other: 0, skipped: 0, total: found.length };
  let indexed = 0, processed = 0;
  for (const full of found) {
    // Yield to the event loop every few files so a big index doesn't starve SSE
    // keep-alives / other REST requests on this single-threaded process.
    if (processed++ % 6 === 0) await new Promise((r) => setImmediate(r));
    let st; try { st = fs.statSync(full); } catch { continue; }
    if (st.size > MAX_INDEX_FILE_BYTES || st.size < 16) { summary.skipped++; continue; }
    const mtime = st.mtime.toISOString();
    const rel = path.relative(folder.path, path.dirname(full));
    let { role, importance } = classifyDoc(rel, path.basename(full), st.mtime.getTime());
    if (folder.roleHint && folder.roleHint !== 'auto') role = folder.roleHint;   // explicit override
    const prev = db.documentByPath(full);
    if (prev && prev.lastModified === mtime && prev.hasText) { summary[role] = (summary[role] || 0) + 1; indexed++; continue; }
    let text = '';
    try { text = await extractText(full, ''); } catch {}
    db.upsertFolderDocument({
      folderId: folder.id, name: path.basename(full), filePath: full, role,
      textContent: text, sizeBytes: st.size, mime: '', lastModified: mtime,
      keywords: db.extractKeywords(text, topN), importance,
    });
    summary[role] = (summary[role] || 0) + 1;
    indexed++;
  }
  summary.removed = db.pruneMissingFolderDocs(folder.id);
  db.folderTouch(folder.id, indexed);
  return { indexed, summary };
}

// ---- auto-index: rescan on startup + a debounced fs.watch per linked folder ----
const folderWatchers = new Map();
const folderRescanTimers = new Map();

async function rescanAllFolders() {
  for (const f of db.folderList()) {
    if (!f.enabled) continue;
    try { await scanFolder(f); broadcast('documents.updated', { folderId: f.id }); }
    catch (e) { log.warn('folder rescan failed', f.path, e.message); }
  }
}

function scheduleFolderRescan(folder) {
  clearTimeout(folderRescanTimers.get(folder.id));
  folderRescanTimers.set(folder.id, setTimeout(async () => {
    try { await scanFolder(db.folderGet(folder.id) || folder); broadcast('documents.updated', { folderId: folder.id }); }
    catch (e) { log.warn('folder auto-rescan failed', e.message); }
  }, 4000));
}

function startFolderWatchers() {
  for (const w of folderWatchers.values()) { try { w.close(); } catch {} }
  folderWatchers.clear();
  for (const f of db.folderList()) {
    if (!f.enabled) continue;
    try {
      const w = fs.watch(f.path, { recursive: true, persistent: false }, () => scheduleFolderRescan(f));
      w.on('error', () => {});
      folderWatchers.set(f.id, w);
    } catch (e) { log.warn('folder watch unavailable', f.path, e.message); }
  }
}

// ============================================================
// Router
// ============================================================
async function handle(req, res, parsed) {
  const pathname = parsed.pathname.replace(/\/+$/, '') || '/';
  const m = (re) => pathname.match(re);
  let jm;

  // ---- unauthenticated ----
  if (req.method === 'GET' && pathname === '/health') {
    // EXTENSION IDENTITY + REMOTE SELF-RELOAD ride this probe.
    //
    // Why /health and not /queue/next: /health is polled every minute by the jat11-flush alarm
    // UNCONDITIONALLY, while /queue/next only runs while auto-apply is ENABLED. A reload channel
    // that only works on a busy node is the wrong way round — an idle node is exactly when it is
    // safe to reload. No new transport is introduced either way.
    try {
      const v = String(parsed.searchParams.get('extVersion') || '').slice(0, 32);
      if (v) {
        extLink.version = v;
        extLink.id = String(parsed.searchParams.get('extId') || '').slice(0, 64) || extLink.id;
        extLink.seenAt = Date.now();
      }
    } catch {}
    return sendJson(res, 200, {
      ok: true, version: opts.getVersion(), ts: Date.now(),
      requiresAuth: true,
      // Present ONLY while a reload is armed and unacknowledged. The token makes the request
      // idempotent: the extension records the token it acted on and ignores a repeat.
      ...(extLink.reloadToken ? { extReload: { token: extLink.reloadToken, armedAt: extLink.reloadArmedAt } } : {}),
      ...(extLink.clearBreakerToken ? { extClearBreaker: { token: extLink.clearBreakerToken, armedAt: extLink.clearBreakerArmedAt } } : {}),
    });
  }
  if (req.method === 'POST' && pathname === '/pair') {
    const origin = req.headers.origin || '';
    if (!pairOriginAllowed(origin)) { log.warn('rejected /pair from origin', origin); return sendJson(res, 403, { ok: false, error: 'origin not allowed' }); }
    // per-origin rate-limit: max 5 attempts / 5 min, so a page can't spam consent prompts.
    const now = Date.now();
    for (const [k, v] of pairAttempts) if (now - v.firstAt > 5 * 60000) pairAttempts.delete(k);   // bound the map
    const a = pairAttempts.get(origin) || { count: 0, firstAt: now };
    if (now - a.firstAt > 5 * 60000) { a.count = 0; a.firstAt = now; }
    a.count++; pairAttempts.set(origin, a);
    if (a.count > 5) return sendJson(res, 429, { ok: false, error: 'too many pairing attempts — wait a few minutes' });
    const body = await readJson(req);
    const info = { client: String(body.client || 'unknown').slice(0, 60), origin };
    const allowed = await opts.confirmPair(info);
    if (!allowed) return sendJson(res, 403, { ok: false, error: 'pairing rejected' });
    log.info('paired client', info);
    recordPairedClient(info);   // remembered so setup can verify the extension actually connected
    return sendJson(res, 200, { ok: true, token: getToken() });
  }

  // ---- the dashboard over HTTP (support/debug surface) ----
  // The SAME SPA the Electron window loads: http://127.0.0.1:7744/app/#/settings
  // Served WITHOUT the token gate: these are the same static shell files that ship inside the
  // public extension zip (no data in them); sub-resources (app.js/app.css) load token-less from
  // the HTML. Every DATA route below stays token-gated — the SPA itself carries the token
  // (?token= in the URL) for its API calls. Loopback-only server; serve-the-dir with a
  // confinement guard — never an enumerated whitelist (the v13 blank-dashboard scar).
  // A directory URL without its trailing slash makes every RELATIVE asset in app.html resolve
  // one level too high. At `/app` the browser reads `href="app.css"` as `/app.css` — which is not
  // this route, so it falls through to the token-gated API and 401s. Same for app.js. The result
  // is an unstyled shell with no scripts: a BLANK PAGE, indistinguishable from "the app is broken",
  // and the only clue is two 401s in the network tab. `/app/` has always worked, which is why this
  // survived — everyone who hit it had a trailing slash from a bookmark.
  //
  // One redirect fixes every asset at once, and is exactly what a static file server does with a
  // directory. The query string is carried over because the dashboard reads ?token= from it.
  // NOTE the RAW parsed.pathname. `pathname` above has already had its trailing slash stripped
  // (line ~1093), so by the time it reaches here `/app` and `/app/` are the SAME string — testing
  // it would redirect the directory form to itself, forever. A first version of this fix did
  // exactly that, and the e2e test below caught it as "redirect count exceeded": an infinite loop
  // that would have made the dashboard unreachable rather than merely unstyled.
  if (req.method === 'GET' && parsed.pathname === '/app') {
    res.writeHead(302, { Location: '/app/' + (parsed.search || ''), 'Cache-Control': 'no-store' });
    return res.end();
  }
  if (req.method === 'GET' && (pathname === '/app' || pathname === '/app/' || pathname.startsWith('/app/'))) {
    const fs2 = require('fs');
    const appDir = path.join(__dirname, 'app');
    const rel = pathname.replace(/^\/app\/?/, '') || 'app.html';
    const file = path.normalize(path.join(appDir, rel));
    if (!file.startsWith(appDir)) return sendJson(res, 403, { ok: false, error: 'forbidden' });
    const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml' };
    try {
      const data = fs2.readFileSync(file);
      // WAS no-store, with the reasoning "a stale cached SPA is worse than a re-download". The
      // goal was right; the mechanism was the costly way to get it. `no-store` forbids the browser
      // from KEEPING the response at all, so it could never ask "has this changed?" and re-fetched
      // everything on every load. Measured on this node: app.js 289 KB + app.css 85 KB +
      // themes.js 17 KB + the shell = **394,710 bytes on every single dashboard load**.
      //
      // An ETag gets the same guarantee for free. The tag is a hash OF THE BYTES, so editing any
      // of these files changes the tag, misses the cache, and serves the new copy — a stale SPA is
      // impossible by construction, not by policy. `no-cache` still revalidates on every load; it
      // just answers with a bodyless 304 when nothing moved. Same fix, same reasoning, as
      // etag_asset in the Plex Hub server.
      const etag = '"' + crypto.createHash('sha1').update(data).digest('hex').slice(0, 16) + '"';
      const headers = {
        'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
        'Cache-Control': 'no-cache',
        ETag: etag,
      };
      const inm = req.headers['if-none-match'];
      if (inm && inm.split(',').some((t) => t.trim() === etag)) {
        res.writeHead(304, headers);
        return res.end();
      }
      res.writeHead(200, headers);
      return res.end(data);
    } catch {
      return sendJson(res, 404, { ok: false, error: 'not found' });
    }
  }

  // ---- setup-report INGEST (Pierre's machine receives Dad's setup report over the LAN) ---------
  // Deliberately NOT token-gated: the pushing machine (Dad's setup script) can't know THIS machine's
  // token. Guarded instead by (a) remoteAccess must be ON here, (b) the host guard already limited us
  // to private-range callers, (c) a hard body-size cap, (d) it only ever WRITES a plain-text file into
  // a dedicated setup-reports/ dir — no code path reads it back or executes it. Off by default.
  if (req.method === 'POST' && pathname === '/remote/report') {
    let remoteOn = false;
    try { remoteOn = !!db.getSettings().server.remoteAccess; } catch {}
    if (!remoteOn) return sendJson(res, 403, { ok: false, error: 'remote access is off on this machine' });
    let text = '';
    try { text = await readBodyText(req, 512 * 1024); } catch { return sendJson(res, 413, { ok: false, error: 'too large' }); }
    const fsR = require('fs');
    const dir = path.join(opts.userDataDir, 'setup-reports');
    try { fsR.mkdirSync(dir, { recursive: true }); } catch {}
    const from = String(parsed.searchParams.get('from') || 'unknown').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 40);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const file = path.join(dir, `setup-${from}-${stamp}.txt`);
    try { fsR.writeFileSync(file, text); } catch (e) { return sendJson(res, 500, { ok: false, error: 'write failed' }); }
    try { if (opts.notify) opts.notify('status', { kind: 'setup-report', from, file }); } catch {}
    log.info('received setup report', { from, bytes: text.length });
    return sendJson(res, 200, { ok: true, saved: path.basename(file) });
  }

  // ---- everything else requires the token ----
  if (!authed(req, parsed)) {
    return sendJson(res, 401, { ok: false, error: 'unauthorized', pairHint: 'POST /pair' });
  }

  // ---- remote intel: network info + logs over the API (the watch-Dad's-machine surface) --------
  // GET /netinfo → the URLs another machine on the LAN can open (Settings shows these).
  if (req.method === 'GET' && pathname === '/netinfo') {
    const os2 = require('os');
    const ips = [];
    try {
      for (const [name, addrs] of Object.entries(os2.networkInterfaces())) {
        for (const a of addrs || []) {
          if (a.family === 'IPv4' && !a.internal) ips.push({ iface: name, ip: a.address });
        }
      }
    } catch {}
    let remoteAccess = false;
    try { remoteAccess = !!db.getSettings().server.remoteAccess; } catch {}
    let port = 7744;
    try { port = db.getSettings().server.port || 7744; } catch {}
    const extensionConnected = pairedClients.some((c) => /^moz-extension:\/\//.test(c.origin) || /^chrome-extension:\/\//.test(c.origin));
    return sendJson(res, 200, { ok: true, hostname: (() => { try { return os2.hostname(); } catch { return ''; } })(), port, remoteAccess, ips, pairedClients, extensionConnected });
  }
  // ---- session bridge: serve THIS machine's logged-in LinkedIn session so another node
  // (the server laptop running Dad's search) can assume it — no password, no new-device login.
  // Opt-in per node (default OFF): the response carries li_at, which is full account access, so it
  // is only ever exposed when explicitly enabled AND to a token-holder over the private tailnet.
  // POST /session/bridge { enabled } → turn the source on/off for this node.
  if (req.method === 'POST' && pathname === '/session/bridge') {
    let body = {};
    try { body = JSON.parse(await readBodyText(req, 4 * 1024) || '{}'); } catch { return sendJson(res, 400, { ok: false, error: 'bad json' }); }
    db.kvSet('sessionBridgeEnabled', body.enabled ? 1 : 0);
    if (body.firefoxProfilesRoot != null) db.kvSet('firefoxProfilesRoot', String(body.firefoxProfilesRoot || ''));
    return sendJson(res, 200, { ok: true, enabled: !!body.enabled });
  }
  // GET /session/linkedin → the extracted LinkedIn session cookies (only when the bridge is on).
  if (req.method === 'GET' && pathname === '/session/linkedin') {
    if (!db.kvGet('sessionBridgeEnabled')) return sendJson(res, 403, { ok: false, error: 'session bridge is disabled on this node (POST /session/bridge {enabled:true})' });
    const root = db.kvGet('firefoxProfilesRoot') || undefined;
    const r = sessionBridge.extractLinkedInSession({ profilesRoot: root });
    // Never put the local profile path on the wire.
    const { source, ...safe } = r;
    return sendJson(res, r.ok ? 200 : 404, safe);
  }

  // ---- session sync (laptop Dad-instance): keep Dad's Chrome logged in via the bridge ----
  // GET /session/sync → is the loop running + its last result.
  if (req.method === 'GET' && pathname === '/session/sync') {
    return sendJson(res, 200, { ok: true, ...sessionSync.status() });
  }
  // POST /session/sync/config { enabled, sourceBaseUrl, sourceToken, cdpPort, intervalMinutes }
  // → persist + (re)start the loop. How the laptop's Dad-instance gets pointed at Dad's node.
  if (req.method === 'POST' && pathname === '/session/sync/config') {
    let body = {};
    try { body = JSON.parse(await readBodyText(req, 8 * 1024) || '{}'); } catch { return sendJson(res, 400, { ok: false, error: 'bad json' }); }
    db.patchSettings({ sessionSync: body });
    const applied = sessionSync.applyFromSettings(db.getSettings(), { log: (lvl, m) => ((log[lvl] || log.info).call(log, m)) });
    return sendJson(res, 200, { ok: true, applied, status: sessionSync.status() });
  }
  // POST /session/sync/now → force one pull+inject immediately (setup / debugging).
  if (req.method === 'POST' && pathname === '/session/sync/now') {
    const a = sessionSync.active();
    if (!a) return sendJson(res, 409, { ok: false, error: 'session sync is not enabled on this node' });
    const r = await a.syncOnce();
    return sendJson(res, r.ok ? 200 : 502, { ok: r.ok, result: r });
  }

  // GET /logs → the app's log files (name/size/mtime, newest first).
  if (req.method === 'GET' && pathname === '/logs') {
    const fsL = require('fs');
    const dir = path.join(opts.userDataDir, 'logs');
    let files = [];
    try {
      files = fsL.readdirSync(dir)
        .map((name) => { const st = fsL.statSync(path.join(dir, name)); return { name, size: st.size, mtime: st.mtimeMs }; })
        .sort((a, b) => b.mtime - a.mtime);
    } catch {}
    return sendJson(res, 200, { ok: true, files });
  }
  // GET /logs/tail?file=<name>&lines=500 → the tail of one log file, as text.
  if (req.method === 'GET' && pathname === '/logs/tail') {
    const fsL = require('fs');
    const dir = path.join(opts.userDataDir, 'logs');
    const name = String(parsed.searchParams.get('file') || '');
    const lines = Math.min(Math.max(parseInt(parsed.searchParams.get('lines') || '500', 10) || 500, 1), 5000);
    const file = path.normalize(path.join(dir, name));
    if (!name || !file.startsWith(dir)) return sendJson(res, 400, { ok: false, error: 'bad file' });
    try {
      const raw = fsL.readFileSync(file, 'utf8');
      const all = raw.split(/\r?\n/);
      const text = all.slice(Math.max(0, all.length - lines)).join('\n');
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(text);
    } catch {
      return sendJson(res, 404, { ok: false, error: 'not found' });
    }
  }

  // ---- SSE stream ----
  if (req.method === 'GET' && pathname === '/stream') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.write(':connected\n\n');
    sseClients.add(res);
    const ka = setInterval(() => { try { res.write(':ka\n\n'); } catch {} }, 25000);
    req.on('close', () => { clearInterval(ka); sseClients.delete(res); });
    return;
  }

  // ---- jobs ----
  if (req.method === 'GET' && pathname === '/jobs') {
    return sendJson(res, 200, {
      ok: true,
      items: db.listJobs({
        status: parsed.searchParams.get('status') || undefined,
        source: parsed.searchParams.get('source') || undefined,
        needsReview: parsed.searchParams.has('needsReview')
          ? parsed.searchParams.get('needsReview') === '1' : undefined,
        q: parsed.searchParams.get('q') || undefined,
        // Boundary safety cap when the caller omits a limit: keeps a stray no-limit /jobs from
        // materializing every row. Generous (1000) — the UI's largest explicit list fetch is 500,
        // so this never truncates a real view; internal callers (exportAll/backfill) bypass the
        // HTTP layer entirely and stay unbounded. See perf audit (v11.82.0).
        limit: parsed.searchParams.get('limit') || 1000,
        offset: parsed.searchParams.get('offset') || undefined,
      }),
    });
  }
  if (req.method === 'GET' && (jm = m(/^\/jobs\/([^/]+)$/))) {
    const job = db.getJob(jm[1]);
    if (!job) return sendJson(res, 404, { ok: false, error: 'not found' });
    return sendJson(res, 200, { ok: true, job });
  }
  if (req.method === 'POST' && pathname === '/jobs') {
    const body = await readJson(req);
    // Job upsert + its timeline event commit atomically — never a job without
    // its creation/status event, nor an orphan event.
    const result = db.transaction(() => {
      const r = db.upsertJob(body, { manual: !!body._manual });
      if (!r.job) return r;   // refused (see upsertJob: never CREATE an untitled job)
      if (r.statusChanged || r.action === 'created' || r.action === 'reopened') {
        db.recordEvent({
          jobId: r.job.id,
          type: r.action === 'created' ? 'created'
              : r.action === 'reopened' ? 'reopened' : 'status_changed',
          source: body._source || 'extension',
          summary: r.action === 'created'
            ? `Captured as ${r.job.status}`
            : `${r.previousStatus} → ${r.job.status}`,
          data: { from: r.previousStatus, to: r.job.status },
        });
      }
      return r;
    });
    if (!result.job) return sendJson(res, 200, { ok: true, ...result });
    if (result.statusChanged || result.action === 'created' || result.action === 'reopened') {
      if (opts.notify) opts.notify('status', result);
    }
    broadcast('jobs.updated', { jobId: result.job.id, action: result.action });
    return sendJson(res, 200, { ok: true, ...result });
  }
  if (req.method === 'PATCH' && (jm = m(/^\/jobs\/([^/]+)$/))) {
    const body = await readJson(req);
    const result = db.transaction(() => {
      const r = db.patchJob(jm[1], body);
      if (r && r.statusChanged) {
        db.recordEvent({
          jobId: r.job.id, type: 'status_changed', source: body._source || 'manual',
          summary: `${r.previousStatus} → ${r.job.status}`,
          data: { from: r.previousStatus, to: r.job.status },
        });
      }
      return r;
    });
    if (!result) return sendJson(res, 404, { ok: false, error: 'not found' });
    broadcast('jobs.updated', { jobId: result.job.id, action: 'updated' });
    return sendJson(res, 200, { ok: true, ...result });
  }
  if (req.method === 'DELETE' && (jm = m(/^\/jobs\/([^/]+)$/))) {
    const existed = db.deleteJob(jm[1]);
    if (!existed) return sendJson(res, 404, { ok: false, error: 'not found' });
    broadcast('jobs.updated', { jobId: jm[1], action: 'deleted' });
    return sendJson(res, 200, { ok: true });
  }

  // ---- events ----
  if (req.method === 'GET' && pathname === '/events') {
    const jobId = parsed.searchParams.get('jobId');
    if (!jobId) return sendJson(res, 400, { ok: false, error: 'jobId required' });
    return sendJson(res, 200, { ok: true, items: db.listEvents(jobId, parsed.searchParams.get('limit') || undefined) });
  }
  if (req.method === 'GET' && pathname === '/events/recent') {
    return sendJson(res, 200, { ok: true, items: db.listRecentEvents(parsed.searchParams.get('limit') || 100) });
  }
  if (req.method === 'POST' && pathname === '/events') {
    const body = await readJson(req);
    if (!body.jobId || !body.type) return sendJson(res, 400, { ok: false, error: 'jobId + type required' });
    if (!db.getJob(body.jobId)) return sendJson(res, 404, { ok: false, error: 'job not found' });
    const ev = db.recordEvent(body);
    broadcast('jobs.updated', { jobId: body.jobId, action: 'event' });
    return sendJson(res, 200, { ok: true, event: ev });
  }

  // ---- stats ----
  if (req.method === 'GET' && pathname === '/stats') {
    return sendJson(res, 200, { ok: true, ...db.stats() });
  }
  if (req.method === 'GET' && pathname === '/stats/activity') {
    const days = Number(parsed.searchParams.get('days')) || 14;
    return sendJson(res, 200, { ok: true, days, items: db.activityTrend({ days }) });
  }

  // ---- settings ----
  if (req.method === 'GET' && pathname === '/settings') {
    const { settings, secretsPresent } = publicSettings();
    return sendJson(res, 200, { ok: true, settings, secretsPresent });
  }
  if (req.method === 'PATCH' && pathname === '/settings') {
    const body = await readJson(req);
    // Stamp/clear the "running for" timer on the auto-apply on→off transition.
    if (body.autoApply && typeof body.autoApply.enabled === 'boolean') {
      const wasOn = !!db.getSettings().autoApply.enabled;
      if (body.autoApply.enabled && !wasOn) body.autoApply.startedAt = new Date().toISOString();
      else if (!body.autoApply.enabled) body.autoApply.startedAt = '';
      // WHO TURNED THE ENGINE OFF? Auto-apply was found OFF after an update restart four times on
      // 2026-08-09 and an hour of elimination could not name the culprit — because nothing recorded
      // the transition. Every flip is now attributed (caller UA + IP) so the next occurrence is one
      // query instead of an investigation. Cheap, and only on an actual state change.
      if (wasOn !== body.autoApply.enabled) {
        const who = `${req.headers['user-agent'] || 'unknown-agent'} via ${req.socket?.remoteAddress || '?'}`;
        try { db.kvSet('autoApplyLastToggle', { to: body.autoApply.enabled, at: new Date().toISOString(), by: who.slice(0, 200) }); } catch {}
        log.warn(`[settings] auto-apply ${wasOn ? 'ON→OFF' : 'OFF→ON'} by ${who.slice(0, 120)}`);
      }
    }
    db.patchSettings(body);
    try { opts.onSettingsChanged?.(body); } catch {}
    broadcast('settings.updated', {});
    const { settings, secretsPresent } = publicSettings();   // never echo decrypted secrets back in the PATCH response
    return sendJson(res, 200, { ok: true, settings, secretsPresent });
  }

  // ---- qa ----
  if (req.method === 'GET' && pathname === '/qa') {
    const pid = parsed.searchParams.get('profileId') || db.ensureDefaultProfileId();
    return sendJson(res, 200, { ok: true, items: db.qaList(pid, Number(parsed.searchParams.get('limit')) || 500) });
  }
  if (req.method === 'POST' && pathname === '/qa') {
    const body = await readJson(req);
    if (!body.question || body.answer == null) return sendJson(res, 400, { ok: false, error: 'question + answer required' });
    return sendJson(res, 200, { ok: true, item: db.qaRecord({ ...body, profileId: body.profileId || db.resolveProfileId(body.source) }) });
  }
  if (req.method === 'POST' && pathname === '/qa/lookup') {
    const body = await readJson(req);
    const pid = body.profileId || db.resolveProfileId(body.source);
    const q = body.question || '';
    // Check the locked profile-fields (the answers the user explicitly gave) in ADDITION to the
    // qa store, so the executor's deterministic ladder reuses saved answers without an AI call.
    // Profile-fields are higher trust (user-locked) → prefer on tie. Normalize their `.value` to
    // the `.answer` shape the executor reads.
    const pf = db.profileFieldLookup(pid, q);
    const qa = db.qaLookup(pid, q);
    const pfn = pf ? { ...pf, answer: pf.value } : null;
    const match = (pfn && qa) ? (pfn.score >= qa.score ? pfn : qa) : (pfn || qa);
    // THE THIRD PATH THE SALARY FLOOR DID NOT REACH.
    //
    // executor.js calls this endpoint to fill a field directly (content/executor.js:1537 and
    // :2233). Whatever comes back is typed. Both halves of the answer here are already gated for
    // work authorisation and self-ID, because qaLookup and profileFieldLookup both run recallOk.
    // Neither knows anything about money.
    //
    // Live 2026-09-06 against a floor of 90,000: 72 rows in the answer bank sit below it and the
    // shape gate would serve 64, among them a flat "85,000." and "CAD 85,000 annually." for
    // "desired salary?". The agent's fill tool refuses those, the autofill bundle now withholds
    // them, and this endpoint handed them straight to the executor.
    //
    // Same exported rule as both of those, deliberately. This is the third place tonight where a
    // correct policy simply did not reach a path, and a fourth copy of it would be a fourth
    // chance to miss one.
    if (match && match.answer != null) {
      let floor = 0;
      try { floor = Number(db.getSettings().autoApply.salaryFloor) || 0; } catch { /* unset */ }
      const low = guardrails.salaryBelowFloor(q, match.answer, floor);
      if (low !== null) {
        log.info(`qa/lookup: withholding a remembered ${low.toLocaleString()} for "${String(q).slice(0, 60)}" — below the ${floor.toLocaleString()} floor`);
        return sendJson(res, 200, { ok: true, match: null });
      }
    }
    return sendJson(res, 200, { ok: true, match });
  }
  if (req.method === 'DELETE' && (jm = m(/^\/qa\/([^/]+)$/))) {
    return sendJson(res, db.qaDelete(jm[1]) ? 200 : 404, { ok: true });
  }
  // ---- answer bank audit ----
  // Auto-apply answers screening questions out of this bank, so a wrong row is submitted under
  // Pierre's name. This surfaces the rows worth his attention; it never changes one by itself.
  if (req.method === 'GET' && pathname === '/qa/audit') {
    const pid = parsed.searchParams.get('profileId') || db.ensureDefaultProfileId();
    const rows = db.qaList(pid, 5000);
    return sendJson(res, 200, { ok: true, profileId: pid, ...answerAudit.auditAll(rows) });
  }
  if (req.method === 'PATCH' && (jm = m(/^\/qa\/([^/]+)$/))) {
    const body = await readJson(req);
    if (body.answer == null) return sendJson(res, 400, { ok: false, error: 'answer required' });
    const updated = db.qaSetAnswer(jm[1], String(body.answer));
    if (!updated) return sendJson(res, 404, { ok: false, error: 'no such answer' });
    return sendJson(res, 200, { ok: true, item: updated, audit: answerAudit.auditAnswer(updated) });
  }
  if (req.method === 'POST' && pathname === '/qa/bulk-delete') {
    const body = await readJson(req);
    const ids = Array.isArray(body.ids) ? body.ids.slice(0, 2000).map(String) : [];
    if (!ids.length) return sendJson(res, 400, { ok: false, error: 'ids required' });

    // A bulk action may ONLY remove rows the audit calls junk. Anything needing judgement — every
    // work-authorization, sponsorship, citizenship or salary row — has to be handled one at a time,
    // deliberately, even if the client asks otherwise. A UI bug must not be able to wipe them.
    const pid = body.profileId || db.ensureDefaultProfileId();
    const byId = new Map(db.qaList(pid, 5000).map((r) => [String(r.id), r]));
    let deleted = 0;
    const refused = [];
    for (const id of ids) {
      const row = byId.get(id);
      if (!row) { refused.push({ id, why: 'not found' }); continue; }
      const verdict = answerAudit.auditAnswer(row);
      if (verdict.severity !== 'junk') { refused.push({ id, why: `severity ${verdict.severity} — review it individually` }); continue; }
      if (db.qaDelete(id)) deleted++;
    }
    return sendJson(res, 200, { ok: true, deleted, refused });
  }

  // ---- observe (Apprenticeship Engine: always-on nav recorder) [P2] ----
  // The extension POSTs every top-frame navigation here; db.recordNavEvent classifies
  // the (ats, company) and detects board→ATS handoff edges. Defensive: an unknown kind
  // or a bad url never errors (classifyAts is try/catch-wrapped). Profile resolves from
  // the source/company the same way /qa does, so attribution stays per-profile.
  if (req.method === 'POST' && pathname === '/observe') {
    const body = await readJson(req);
    // Teach & Correct T2: a full-fidelity manual-apply demonstration step. Resolve the
    // profile the same way nav does, classify the (ats, company) from the apply URL
    // (companyKey falls back to a normalized body.company), and record it. The credential
    // rail (value/html nulling) is enforced inside db.recordDemonstration. Fully guarded.
    if (body.kind === 'step') {
      try {
        const profileId = body.profileId || db.resolveProfileId(body.company || body.source);
        const cls = db.classifyAts(body.url);
        const companyKey = cls.companyKey || db.normCompanyKey(body.company) || null;
        const demo = db.recordDemonstration({
          profileId, sessionId: body.sessionId, jobId: body.jobId,
          ats: cls.ats, companyKey,
          stepIndex: body.stepIndex, action: body.action, label: body.label, fieldType: body.fieldType,
          selector: body.selector, xpath: body.xpath, attrs: body.attrs, html: body.html,
          value: body.value, screenshotId: body.screenshotId, delayMs: body.delayMs,
          source: body.source || 'manual',
        });
        // T3: when a teach/apply step looks terminal (an advance/submit), fold this
        // session's demonstrations into enriched recipes — best-effort, lazy-required,
        // fully guarded so a distiller hiccup never breaks the observe write.
        const act = String(body.action || '').toLowerCase();
        if (act === 'advance' || act === 'submit') {
          try {
            const { distillDemonstrations } = require('./distiller');
            distillDemonstrations(profileId, { sessionId: body.sessionId, jobId: body.jobId });
          } catch {}
        }
        return sendJson(res, 200, { ok: true, demonstration: { id: demo && demo.id } });
      } catch (e) { return sendJson(res, 200, { ok: false, error: String(e && e.message || e) }); }
    }
    if (body.kind && body.kind !== 'nav') return sendJson(res, 400, { ok: false, error: 'unsupported observe kind' });
    const profileId = body.profileId || db.resolveProfileId(body.company || body.source);
    const event = db.recordNavEvent({
      profileId, url: body.url, referrer: body.referrer,
      kind: body.navKind, sessionId: body.sessionId, company: body.company,
    });
    return sendJson(res, 200, { ok: true, event });
  }

  // Teach & Correct T2 — best-effort screenshot for a Teach-Mode step. Accepts the full
  // visible-tab PNG (dataUrl) + the apply-form rect, crops to the form via Electron
  // nativeImage, saves a PNG under userData/teach-shots/, records the teach_screenshot
  // row, and returns its id (the recorder posts the step separately; this only enriches
  // it). EVERYTHING is guarded: no Electron / no permission / crop error → {ok:false} and
  // the step simply has no screenshot.
  if (req.method === 'POST' && pathname === '/observe/screenshot') {
    const body = await readJson(req);
    try {
      if (!body.dataUrl) return sendJson(res, 200, { ok: false, error: 'no dataUrl' });
      let nativeImage;
      try { ({ nativeImage } = require('electron')); } catch { nativeImage = null; }
      if (!nativeImage || !nativeImage.createFromDataURL) return sendJson(res, 200, { ok: false, error: 'no electron' });
      let img = nativeImage.createFromDataURL(body.dataUrl);
      if (!img || img.isEmpty()) return sendJson(res, 200, { ok: false, error: 'empty image' });
      const full = img.getSize();
      const r = body.rect || {};
      // Clamp the crop rect into the captured image bounds (a partially-offscreen form
      // would otherwise throw); skip the crop if the rect is degenerate.
      const x = Math.max(0, Math.min(Math.round(r.x || 0), Math.max(0, full.width - 1)));
      const y = Math.max(0, Math.min(Math.round(r.y || 0), Math.max(0, full.height - 1)));
      const w = Math.max(1, Math.min(Math.round(r.w || full.width), full.width - x));
      const h = Math.max(1, Math.min(Math.round(r.h || full.height), full.height - y));
      let crop = img;
      try { crop = img.crop({ x, y, width: w, height: h }); } catch { crop = img; }
      const png = crop.toPNG();
      const dir = path.join(opts.userDataDir, 'teach-shots');
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const id = `shot-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const filePath = path.join(dir, `${id}.png`);
      fs.writeFileSync(filePath, png);
      const size = crop.getSize();
      const profileId = body.profileId || db.resolveProfileId(body.company || body.source);
      const screenshotId = db.recordTeachScreenshot({ profileId, path: filePath, w: size.width, h: size.height, bytes: png.length });
      return sendJson(res, 200, { ok: true, screenshotId });
    } catch (e) { return sendJson(res, 200, { ok: false, error: String(e && e.message || e) }); }
  }

  // ---- recipe correction (Apprenticeship Engine: replay divergence feedback) [P5 + T4] ----
  // Two modes (recordRecipeCorrection decides by payload):
  //   • DECAY (P5): the executor POSTs {recipeId, labelPattern} on AUTO-replay divergence
  //     → confidence decays + fail_count++ so the recipe self-corrects toward fall-back.
  //   • AUTHORITATIVE REWRITE (T4 Live Teach & Correct): the supervised-run overlay POSTs a
  //     replacement bundle {labelPattern, selector, xpath, attrs, html, value, fieldType,
  //     action} → the matching step is rewritten (right locator + value) at high confidence.
  // The caller may name the recipe directly (recipeId) OR by {ats, companyKey, profileId}
  // (the overlay knows the ATS/company, not the internal id) — we resolve-or-create it.
  // Token-guarded like every route below /pair.
  if (req.method === 'POST' && pathname === '/recipe/correction') {
    const body = await readJson(req);
    let recipeId = body.recipeId;
    if (!recipeId && body.ats) {
      // Resolve (or create) the recipe by ats/company so a correction can land even when
      // the caller only knows the ATS/company. A named company → company overlay; else the
      // cross-company ATS recipe.
      const pid = body.profileId || undefined;
      const scope = body.companyKey ? 'company' : 'ats';
      let recipe = db.getRecipe(pid, scope, body.ats, body.companyKey || null);
      if (!recipe) recipe = db.upsertRecipe({ profileId: pid, scope, ats: body.ats, companyKey: body.companyKey || null });
      recipeId = recipe && recipe.id;
    }
    if (!recipeId) return sendJson(res, 400, { ok: false, error: 'recipeId or {ats[,companyKey]} required' });
    return sendJson(res, 200, { ok: true, recipe: db.recordRecipeCorrection(recipeId, {
      labelPattern: body.labelPattern,
      selector: body.selector, xpath: body.xpath, attrs: body.attrs, html: body.html,
      value: body.value, fieldType: body.fieldType, action: body.action,
    }) });
  }
  // The replayer POSTs here on a clean mechanical completion of a recipe walk so the
  // recipe's success_count is credited (markRecipeOutcome). Best-effort + token-guarded.
  if (req.method === 'POST' && pathname === '/recipe/outcome') {
    const body = await readJson(req);
    if (!body.recipeId) return sendJson(res, 400, { ok: false, error: 'recipeId required' });
    return sendJson(res, 200, { ok: true, recipe: db.markRecipeOutcome(body.recipeId, { success: body.success !== false }) });
  }

  // ---- Taught Procedures review/audit dashboard [T5] ----
  // GET /recipes?profileId= — every recipe (ats|company) for the profile, each with its
  // ordered steps + per-step needsAttention flag (the full review bundle).
  if (req.method === 'GET' && pathname === '/recipes') {
    const pid = parsed.searchParams.get('profileId') || db.ensureDefaultProfileId();
    return sendJson(res, 200, { ok: true, profileId: pid, recipes: db.listRecipesWithSteps(pid) });
  }
  // PATCH /recipe-step/:id — edit one step (value / label / scope flip / reorder / action).
  // The credential rail (no value on a sensitive label) is enforced inside the db helper.
  if (req.method === 'PATCH' && (jm = m(/^\/recipe-step\/([^/]+)$/))) {
    const body = await readJson(req);
    const step = db.updateRecipeStepFields(jm[1], {
      defaultValue: body.defaultValue, labelPattern: body.labelPattern,
      scope: body.scope, stepIndex: body.stepIndex, action: body.action,
    });
    if (!step) return sendJson(res, 404, { ok: false, error: 'not found' });
    broadcast('recipes.updated', { stepId: jm[1] });
    return sendJson(res, 200, { ok: true, step });
  }
  // DELETE /recipe-step/:id — remove a step (and clean its orphaned screenshot).
  if (req.method === 'DELETE' && (jm = m(/^\/recipe-step\/([^/]+)$/))) {
    const okDel = db.deleteRecipeStep(jm[1]);
    if (okDel) broadcast('recipes.updated', { stepId: jm[1] });
    return sendJson(res, okDel ? 200 : 404, { ok: okDel });
  }
  // GET /teach-shot/:id — serve a teach screenshot PNG so the dashboard can render thumbnails.
  if (req.method === 'GET' && (jm = m(/^\/teach-shot\/([^/]+)$/))) {
    const p = db.getTeachScreenshotPath(jm[1]);
    if (!p) return sendJson(res, 404, { ok: false, error: 'not found' });
    // Defense-in-depth: only ever serve from userData/teach-shots, never an arbitrary path.
    const shotsDir = path.resolve(opts.userDataDir, 'teach-shots');
    const real = path.resolve(p);
    if (real !== shotsDir && !real.startsWith(shotsDir + path.sep)) {
      return sendJson(res, 403, { ok: false, error: 'access denied' });
    }
    try {
      const buf = fs.readFileSync(real);
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'private, max-age=60' });
      return res.end(buf);
    } catch { return sendJson(res, 404, { ok: false, error: 'file missing on disk' }); }
  }

  // ---- profiles ----
  if (req.method === 'GET' && pathname === '/profiles') {
    return sendJson(res, 200, { ok: true, items: db.listProfiles() });
  }
  if (req.method === 'GET' && pathname === '/profiles/for-source') {
    return sendJson(res, 200, { ok: true, profile: db.profileForSource(parsed.searchParams.get('source') || '') });
  }
  if (req.method === 'POST' && pathname === '/profiles') {
    const body = await readJson(req);
    return sendJson(res, 200, { ok: true, profile: db.saveProfile(body) });
  }
  if (req.method === 'DELETE' && (jm = m(/^\/profiles\/([^/]+)$/))) {
    return sendJson(res, db.deleteProfile(jm[1]) ? 200 : 404, { ok: true });
  }

  // ---- profile fields (dynamic, auto-harvested) ----
  if (req.method === 'GET' && pathname === '/profile-fields') {
    const pid = parsed.searchParams.get('profileId') || db.ensureDefaultProfileId();
    return sendJson(res, 200, { ok: true, items: db.profileFieldList(pid) });
  }
  if (req.method === 'POST' && pathname === '/profile-fields') {
    const body = await readJson(req);
    if (!body.question) return sendJson(res, 400, { ok: false, error: 'question required' });
    // A manual add/edit from the dashboard is authoritative → high confidence + locked.
    const item = db.profileFieldUpsert({ ...body, profileId: body.profileId || db.ensureDefaultProfileId(), confidence: 1, fromUser: true });
    broadcast('profileFields.updated', {});
    return sendJson(res, 200, { ok: true, item });
  }
  if (req.method === 'PATCH' && (jm = m(/^\/profile-fields\/([^/]+)$/))) {
    const body = await readJson(req);
    const item = db.profileFieldSet(jm[1], body);
    if (!item) return sendJson(res, 404, { ok: false, error: 'not found' });
    broadcast('profileFields.updated', {});
    return sendJson(res, 200, { ok: true, item });
  }
  if (req.method === 'DELETE' && (jm = m(/^\/profile-fields\/([^/]+)$/))) {
    const okDel = db.profileFieldDelete(jm[1]);
    broadcast('profileFields.updated', {});
    return sendJson(res, okDel ? 200 : 404, { ok: okDel });
  }
  // Build a profile's memory from EVERY past application's answers.
  if (req.method === 'POST' && pathname === '/profile-fields/backfill') {
    const body = await readJson(req);
    const r = db.backfillProfileFromJobs(body.profileId || db.ensureDefaultProfileId());
    broadcast('profileFields.updated', {});
    return sendJson(res, 200, { ok: true, ...r });
  }
  // Bridge (memory → profile): structured values derived from a profile's own memory.
  if (req.method === 'GET' && pathname === '/profile/from-memory') {
    const pid = parsed.searchParams.get('profileId') || db.ensureDefaultProfileId();
    return sendJson(res, 200, { ok: true, data: db.memoryToProfileData(pid) });
  }
  // Bridge (profile → memory): push a profile's structured fields into its memory.
  if (req.method === 'POST' && pathname === '/profile/to-memory') {
    const body = await readJson(req);
    const r = db.pushProfileDataToMemory(body.profileId || db.ensureDefaultProfileId(), body.data || {});
    broadcast('profileFields.updated', {});
    return sendJson(res, 200, { ok: true, ...r });
  }

  // Everything the extension needs to pre-fill a new application (gated by the
  // autofill setting — returns disabled:true when off so the client no-ops).
  if (req.method === 'GET' && pathname === '/autofill/bundle') {
    const af = db.getSettings().autofill;
    if (!af.enabled) return sendJson(res, 200, { ok: true, enabled: false });
    const bundle = db.profileAutofillBundle(parsed.searchParams.get('source') || '');
    return sendJson(res, 200, { ok: true, enabled: true, settings: af, ...bundle });
  }

  // ---- documents ----
  if (req.method === 'GET' && pathname === '/documents') {
    return sendJson(res, 200, { ok: true, items: db.listDocuments({
      role: parsed.searchParams.get('role') || undefined,
      source: parsed.searchParams.get('source') || undefined,
      folderId: parsed.searchParams.get('folderId') || undefined,
      q: parsed.searchParams.get('q') || undefined,
    }) });
  }
  if (req.method === 'GET' && (jm = m(/^\/documents\/([^/]+)$/))) {
    const withText = parsed.searchParams.get('text') === '1';
    const doc = db.getDocument(jm[1], { withText });
    if (!doc) return sendJson(res, 404, { ok: false, error: 'not found' });
    if (parsed.searchParams.get('raw') === '1') {
      // Defense-in-depth: never read outside userData/documents even if the
      // stored path was tampered with (local DB edit / corruption recovery).
      const docsDir = path.resolve(opts.userDataDir, 'documents');
      const real = path.resolve(doc.filePath);
      if (real !== docsDir && !real.startsWith(docsDir + path.sep)) {
        return sendJson(res, 403, { ok: false, error: 'access denied' });
      }
      try {
        const buf = fs.readFileSync(real);
        res.writeHead(200, {
          'Content-Type': doc.mime || 'application/octet-stream',
          'Content-Disposition': `attachment; filename="${encodeURIComponent(doc.name)}"`,
        });
        return res.end(buf);
      } catch { return sendJson(res, 410, { ok: false, error: 'file missing on disk' }); }
    }
    return sendJson(res, 200, { ok: true, document: doc });
  }
  // ---- résumés sent with an application (application_documents) ----
  if (req.method === 'GET' && (jm = m(/^\/jobs\/([^/]+)\/documents$/))) {
    return sendJson(res, 200, { ok: true, items: db.appDocsForJob(jm[1]) });
  }
  if (req.method === 'POST' && pathname === '/application-documents/backfill') {
    const body = await readJson(req);
    const root = String(body.root || resumeDocs.APPLICATIONS_ROOT);
    const r = db.appDocsBackfill(root);
    return sendJson(res, 200, { ok: true, root, ...r });
  }
  // ---- library résumé for one job (plan v2 chunk D) ----
  // Builds a one-page résumé from the block library, prints it, runs every writing standard and
  // returns it with the fit score and why each block was picked. It is a PREVIEW: it is stored on
  // application_documents only when the caller asks (save:true), every check passed, every block is
  // approved, and documents.libraryTailoring is switched on (off by default).
  if (req.method === 'POST' && pathname === '/resume/library/tailor') {
    const body = await readJson(req);
    const job = body.jobId ? db.getJob(body.jobId) : null;
    if (!job) return sendJson(res, 404, { ok: false, error: 'job not found' });
    const settings = db.getSettings();
    const { tailorForJob } = require('./resume/tailor');
    const { measureFill, pdfPages } = require('./resume/measure');
    const chrome = require('./browser/cdp').findChrome();
    if (!chrome) return sendJson(res, 503, { ok: false, error: 'Chrome not found, cannot measure the page' });
    const outDir = path.join(opts.userDataDir || require('os').tmpdir(), 'library-resumes');
    fs.mkdirSync(outDir, { recursive: true });
    const stem = `${String(job.id).replace(/[^\w-]/g, '')}-${Date.now()}`;
    let r;
    try {
      r = await tailorForJob(job, {
        settings,
        measure: (html) => measureFill(html, chrome),
        print: async (html) => {
          const htmlPath = path.join(outDir, `${stem}.html`); const pdfPath = path.join(outDir, `${stem}.pdf`);
          fs.writeFileSync(htmlPath, html, 'utf8');
          await resumeDocs.renderPdf(htmlPath, pdfPath);
          return { pdfPath, pages: pdfPages(pdfPath) };
        },
      });
    } catch (e) { return sendJson(res, 500, { ok: false, error: `library résumé failed: ${e.message}` }); }
    const enabled = !!(settings.documents && settings.documents.libraryTailoring);
    let saved = null; let notSaved = null;
    if (body.save) {
      if (!r.ok) notSaved = 'not every check passed';
      else if (!enabled) notSaved = 'documents.libraryTailoring is off';
      else {
        saved = db.appDocAdd({ jobId: job.id, kind: 'resume', family: r.track, baseName: 'block-library', company: job.company,
          pdfPath: r.pdfPath, sourceText: r.text, fitScore: r.fitScore, blocks: r.blocks, checklist: r.checklist,
          standardsVersion: r.standardsVersion });
      }
    }
    // ok:true means the preview was built; usable says whether it passed every gate (the dashboard's
    // api() treats ok:false as a failed request and would hide the preview and its reasons).
    const { html, ok: usable, ...rest } = r;
    return sendJson(res, 200, { ...rest, ok: true, usable, saved, notSaved, html: body.html ? html : undefined });
  }
  if (req.method === 'GET' && (jm = m(/^\/application-documents\/([^/]+)$/))) {
    const withText = parsed.searchParams.get('text') === '1';
    const doc = db.appDocGet(jm[1], { withText });
    if (!doc) return sendJson(res, 404, { ok: false, error: 'not found' });
    if (parsed.searchParams.get('raw') === '1') {
      // Only a PDF this ledger recorded, and only inside the folders résumés are written to.
      const real = doc.pdfPath ? path.resolve(doc.pdfPath) : '';
      const roots = [resumeDocs.APPLICATIONS_ROOT, opts.userDataDir].filter(Boolean).map((r) => path.resolve(r).toLowerCase());
      const inside = real && roots.some((r) => real.toLowerCase().startsWith(r + path.sep));
      if (!real || !/\.pdf$/i.test(real) || !inside) return sendJson(res, 403, { ok: false, error: 'access denied' });
      try {
        const buf = fs.readFileSync(real);
        res.writeHead(200, {
          'Content-Type': 'application/pdf',
          'Content-Disposition': `attachment; filename="${encodeURIComponent(path.basename(real))}"`,
        });
        return res.end(buf);
      } catch { return sendJson(res, 410, { ok: false, error: 'file missing on disk' }); }
    }
    return sendJson(res, 200, { ok: true, document: doc });
  }
  if (req.method === 'POST' && pathname === '/documents') {
    const body = await readJson(req);
    if (!body.name || !body.dataBase64) return sendJson(res, 400, { ok: false, error: 'name + dataBase64 required' });
    const dir = path.join(opts.userDataDir, 'documents');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const safeName = String(body.name).replace(/[^\w.\- ()]/g, '_').slice(0, 150);
    const filePath = path.join(dir, `${Date.now()}-${safeName}`);
    const buf = Buffer.from(body.dataBase64, 'base64');
    fs.writeFileSync(filePath, buf);
    const text = await extractText(filePath, body.mime || '');
    const doc = db.addDocument({
      name: safeName, role: body.role || 'resume', filePath,
      textContent: text, sizeBytes: buf.length, mime: body.mime || '',
      isDefault: !!body.isDefault,
    });
    broadcast('documents.updated', { id: doc.id });
    return sendJson(res, 200, { ok: true, document: doc, extractedChars: text.length });
  }
  if (req.method === 'PATCH' && (jm = m(/^\/documents\/([^/]+)$/))) {
    const body = await readJson(req);
    const doc = db.patchDocument(jm[1], body);
    if (!doc) return sendJson(res, 404, { ok: false, error: 'not found' });
    broadcast('documents.updated', { id: doc.id });
    return sendJson(res, 200, { ok: true, document: doc });
  }
  if (req.method === 'DELETE' && (jm = m(/^\/documents\/([^/]+)$/))) {
    const okDel = db.deleteDocument(jm[1]);
    broadcast('documents.updated', { id: jm[1] });
    return sendJson(res, okDel ? 200 : 404, { ok: okDel });
  }

  // ---- document folders (link + index a local directory) ----
  if (req.method === 'GET' && pathname === '/document-folders') {
    return sendJson(res, 200, { ok: true, items: db.folderList() });
  }
  if (req.method === 'POST' && pathname === '/document-folders') {
    const body = await readJson(req);
    const dir = String(body.path || '').trim();
    if (!dir) return sendJson(res, 400, { ok: false, error: 'path required' });
    let st; try { st = fs.statSync(dir); } catch { return sendJson(res, 400, { ok: false, error: 'folder not found' }); }
    if (!st.isDirectory()) return sendJson(res, 400, { ok: false, error: 'not a folder' });
    if (isUnsafeFolder(dir)) return sendJson(res, 400, { ok: false, error: 'that folder is not allowed (system directory)' });
    const folder = db.folderAdd({ path: dir, label: body.label, roleHint: body.roleHint });
    const { indexed, summary } = await scanFolder(folder);
    startFolderWatchers();
    broadcast('documents.updated', { folderId: folder.id });
    return sendJson(res, 200, { ok: true, folder: db.folderGet(folder.id), indexed, summary });
  }
  if (req.method === 'POST' && (jm = m(/^\/document-folders\/([^/]+)\/scan$/))) {
    const folder = db.folderGet(jm[1]);
    if (!folder) return sendJson(res, 404, { ok: false, error: 'not found' });
    const { indexed, summary } = await scanFolder(folder);
    broadcast('documents.updated', { folderId: folder.id });
    return sendJson(res, 200, { ok: true, folder: db.folderGet(folder.id), indexed, summary });
  }
  if (req.method === 'DELETE' && (jm = m(/^\/document-folders\/([^/]+)$/))) {
    const okDel = db.folderDelete(jm[1], { pruneDocs: parsed.searchParams.get('prune') === '1' });
    startFolderWatchers();
    broadcast('documents.updated', { folderId: jm[1] });
    return sendJson(res, okDel ? 200 : 404, { ok: okDel });
  }

  // ---- auto-apply queue ----
  // Counts only. The Dashboard renders one chip from three of these numbers and used to pull
  // the entire queue (1.1 MB on the real node) to compute them in the browser. Registered
  // BEFORE /queue so the more specific path wins.
  if (req.method === 'GET' && pathname === '/queue/counts') {
    return sendJson(res, 200, { ok: true, counts: db.queueCounts() });
  }
  if (req.method === 'GET' && pathname === '/queue') {
    return sendJson(res, 200, { ok: true, items: db.queueList({ state: parsed.searchParams.get('state') || undefined }) });
  }
  if (req.method === 'GET' && pathname === '/queue/next') {
    // skipHosts: registrable domains the extension's bot-challenge breaker is currently holding.
    // Sent by the pump so a walled job is never claimed in the first place (see queueNext).
    const skipHosts = new Set(String(parsed.searchParams.get('skipHosts') || '')
      .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));
    const result = await queueNext(parsed.searchParams.get('force') === '1', skipHosts);
    // WHO IS REFUSING THE WORK, THE APP OR THE EXTENSION?
    //
    // Twice on 2026-09-08 the node sat with 42 runnable jobs, the app willing to hand any of them
    // out, the service worker checking in every minute, and NOTHING dispatching for 40 minutes. From
    // the app's side those two situations look identical: an extension that never asks, and an
    // extension that asks while excluding every host it could be given. They need opposite fixes,
    // and there was no way to tell them apart without guessing - which is what I did, twice.
    //
    // So record the ask. Only when the pump got nothing, and at most once a minute, because a busy
    // node polls this constantly and an unthrottled line would drown the log it is meant to clarify.
    if (!result.task) {
      const nowMs = Date.now();
      if (nowMs - _lastQueueNextWarn > 60000) {
        _lastQueueNextWarn = nowMs;
        log.info(`/queue/next handed out nothing: reason=${result.reason || 'none'}`
          + ` skipHosts=[${[...skipHosts].join(',') || 'none'}]`
          + ` passedOver=${JSON.stringify(result.passedOver || null)}`);
      }
    }
    return sendJson(res, 200, { ok: true, ...result });
  }
  if (req.method === 'POST' && pathname === '/queue') {
    const body = await readJson(req);
    if (!body.jobId) return sendJson(res, 400, { ok: false, error: 'jobId required' });
    const task = db.queueAdd(body.jobId, { mode: body.mode, force: true });
    if (!task) return sendJson(res, 404, { ok: false, error: 'job not found' });
    broadcast('queue.updated', { taskId: task.id, state: task.state });
    return sendJson(res, 200, { ok: true, task });
  }
  if (req.method === 'PATCH' && (jm = m(/^\/queue\/([^/]+)$/))) {
    const body = await readJson(req);
    const wasRunning = (() => { try { return db.queueGet(jm[1])?.state === 'running'; } catch { return false; } })();
    const task = db.queuePatch(jm[1], body);
    if (!task) return sendJson(res, 404, { ok: false, error: 'not found' });
    // SPEND THE PLATFORM BUDGET HERE — the moment a real browser session begins (see the note at the
    // claim site). The executor PATCHes state='running' only after its tab is open, so this is the
    // first point where page loads genuinely hit the platform. Guarded on the transition
    // (!wasRunning) so an executor that reports progress repeatedly cannot charge more than once.
    if (body.state === 'running' && !wasRunning) {
      try {
        // rowToTask returns jobId, NOT a nested job — reading task.job.source here would be
        // undefined, the charge would never fire, and the governor would silently stop protecting
        // the account. Resolve the job explicitly.
        const src = String(db.getJob(task.jobId)?.source || '').toLowerCase();
        // Tag the charge with the task so it can be reclassified later if this session turns out
        // never to have been offered an application form (see NON_ATTEMPT_SKIP_RX below).
        if (src) db.recordPlatformTouch(src, 'apply', new Date(), task.id);
      } catch {}
    }
    // NON-ATTEMPT REFUND. We charged an application the moment the tab opened, because that is the
    // only honest moment to charge one. These reasons all mean the same thing in hindsight: the
    // posting had no form for us — we read the page and left. That is a page view, so reclassify
    // the charge to 'visit' (db.downgradePlatformTouch) and give the allowance back.
    //
    // Deliberately narrow. A park, a mid-form failure, a CAPTCHA wall, a sign-in gate and a
    // submission are all REAL sessions and stay charged. Under-refunding only costs throughput;
    // over-refunding would under-count the account's real footprint, and that is the mistake that
    // gets an account restricted.
    if (isNonAttemptSkip(body.state, body.lastError)) {
      try { db.downgradePlatformTouch(jm[1]); } catch {}
    }
    // WALL-ONLY REFUND (Pierre, 2 Dec 2026): a run that met only the Cloudflare check never saw a
    // form, so its charge becomes a page view and the hour's slot is free for the run after the lift.
    // Only this run's charge is refunded (the latest one), and only when its transcript shows no form.
    try {
      const after = db.queueGet(jm[1]);
      if (isWallOnlyAttempt({ state: body.state, lastError: body.lastError, botChallenge: body.botChallenge, transcript: after && after.transcript })) {
        db.downgradeLatestPlatformTouch(jm[1]);
      }
    } catch {}
    // LinkedIn Easy Apply daily cap hit (executor reports `easyapply-limit …`): set the
    // cooldown + learn the observed threshold, so queueNext pivots to external jobs.
    if (typeof body.lastError === 'string' && /^easyapply-limit/.test(body.lastError)) {
      try { db.setEasyApplyCooldown(); } catch {}
      broadcast('queue.updated', { action: 'easyapply-limit' });
    }
    // ACCOUNT RESTRICTION — the hardest stop we have.
    //
    // Live 2026-08-10 02:28 LinkedIn restricted Pierre's account for "an unusually high volume of
    // LinkedIn profile data" and nothing detected it; the engine kept dispatching into a sanctioned
    // account until he happened to look at the screen.
    //
    // Deliberately NOT modelled on the signed-out latch. That one holds only LinkedIn work and
    // clears itself on the next successful apply. Here both would be wrong: every further request is
    // evidence against the account, and silently resuming after a sanction is how a temporary
    // restriction becomes a permanent ban. So this turns the ENGINE off — all sources — and records
    // it. Restarting is a human decision, taken with the restriction's expiry in mind.
    if (body.parkReason === 'account_restricted' || (typeof body.lastError === 'string' && /^linkedin-account-restricted/.test(body.lastError))) {
      const wasRestricted = !!db.kvGet('linkedInRestrictedAt');
      try {
        db.kvSet('linkedInRestrictedAt', Date.now());
        db.kvSet('linkedInRestrictedReason', String(body.lastError || 'account restricted').slice(0, 300));
        // Stop the engine itself. startedAt cleared so the "running for" timer does not lie.
        db.patchSettings({ autoApply: { enabled: false, startedAt: '', discovery: { enabled: false } } });
      } catch {}
      broadcast('queue.updated', { action: 'account-restricted' });
      log.error('[settings] LinkedIn ACCOUNT RESTRICTED — auto-apply and discovery stopped; no auto-resume');
      if (!wasRestricted && opts.notify) { try { opts.notify('accountRestricted', task); } catch {} }
    }
    // SIGNED-OUT LATCH. The executor saw LinkedIn's sign-in wall: stop dispatching LinkedIn work at
    // once. Latching here (rather than letting each worker rediscover it) is the whole point — the
    // 31-hour outage happened because every worker independently hit the wall, reported a generic
    // failure, and the next one tried again.
    if (body.parkReason === 'signed_out' || (typeof body.lastError === 'string' && /^linkedin-signed-out/.test(body.lastError))) {
      // Notify only on the clear→set TRANSITION. Every held task reports this, so notifying per
      // report would fire a native popup dozens of times for one sign-out.
      const wasSignedOut = db.isSignedOut();
      try { db.setSignedOut(body.lastError || 'signed out of LinkedIn'); } catch {}
      broadcast('queue.updated', { action: 'signed-out' });
      if (!wasSignedOut && opts.notify) { try { opts.notify('signedOut', task); } catch {} }
    }
    // ...and clear it the moment a LinkedIn task genuinely succeeds. Self-healing: signing back in
    // needs no button anywhere, the first successful apply proves the session and releases the latch.
    if (['done', 'awaiting_review'].includes(String(body.state || '')) && db.isSignedOut()) {
      try {
        const j = task && task.job_id ? db.getJob(task.job_id) : null;
        if (!j || String(j.source || '').toLowerCase() === 'linkedin') { db.clearSignedOut(); broadcast('queue.updated', { action: 'signed-in' }); }
      } catch {}
    }
    broadcast('queue.updated', { taskId: task.id, state: task.state });
    if (opts.notify && ['awaiting_review', 'awaiting_input', 'parked', 'done', 'failed'].includes(task.state)) {
      opts.notify('autoApply', task);
    }
    return sendJson(res, 200, { ok: true, task });
  }
  if (req.method === 'DELETE' && (jm = m(/^\/queue\/([^/]+)$/))) {
    const okDel = db.queueDelete(jm[1]);
    broadcast('queue.updated', { taskId: jm[1], state: 'deleted' });
    return sendJson(res, okDel ? 200 : 404, { ok: okDel });
  }

  // ---- auto-apply: discovery enqueue + self-healing intake ----
  // Driver hands over jobs found via a keyword/Easy-Apply search → upsert each
  // (tagged auto-apply) and enqueue, deduped.
  if (req.method === 'POST' && pathname === '/queue/discover') {
    const body = await readJson(req);
    const jobs = Array.isArray(body.jobs) ? body.jobs : [];
    const result = ingestDiscoveredJobs(body.source, jobs, {
      providerName: body.provider || 'browser', batchId: body.batchId || null,
    });
    // THE ONE DISCOVERY LANE NOBODY COULD SEE INTO.
    //
    // This is the extension's own search: it opens a real search page in Pierre's logged-in
    // session and posts what it scraped. It is also the lane that spends the LinkedIn search
    // budget - 8 of 8 in an hour, measured 2026-09-08 - while the runnable queue held zero
    // LinkedIn jobs and was 100% Indeed, which left the node helpless the moment Indeed started
    // serving Cloudflare.
    //
    // The reject reasons were already being computed here. They were simply thrown away, because
    // this caller passes batchId:null and the tally is only ever persisted onto a batch. So a
    // search could bring back thirty jobs, drop all thirty, and leave no trace anywhere.
    //
    // Logged only when a search FOUND something and kept none of it, which is the case worth
    // explaining. A search that legitimately found nothing says so through its own telemetry.
    if (jobs.length && !result.enqueued) {
      log.info(`/queue/discover kept nothing from ${body.source || 'unknown'}: ${jobs.length} found,`
        + ` ${result.duplicates || 0} already known, ${result.rejected || 0} filtered`
        + ` ${JSON.stringify(result.rejectReasons || {})}`);
    }
    return sendJson(res, 200, { ok: true, ...result, filtered: result.rejected });
  }
  // The deduped list of questions parked jobs are waiting on (the intake form).
  if (req.method === 'GET' && pathname === '/queue/parked') {
    // ?count=1 returns ONLY the number. The Auto-apply cockpit prints that number in a
    // one-line strip and renders none of the questions (they live on #/needs-you), but it
    // was still pulling the whole list on every visit: 236 questions, 91 KB, ~0.8s on a
    // real queue. Old nodes ignore the param and return items, so callers must accept both.
    if (parsed.searchParams.get('count') === '1') {
      return sendJson(res, 200, { ok: true, count: db.queueParkedQuestions().length });
    }
    return sendJson(res, 200, { ok: true, items: db.queueParkedQuestions() });
  }
  // Single FULL task incl. transcript — the queue list is lean (no transcript blob), so the
  // Transcript panel lazily fetches it here on first open. MUST come AFTER the specific
  // /queue/next + /queue/parked GET routes above so it never shadows them.
  if (req.method === 'GET' && (jm = m(/^\/queue\/([^/]+)$/))) {
    const task = db.queueGet(jm[1]);
    if (!task) return sendJson(res, 404, { ok: false, error: 'not found' });
    return sendJson(res, 200, { ok: true, task });
  }
  // Auto-apply tasks that need the user (parked / needs-input / review) WITH their job +
  // outstanding questions — surfaced in the Applications page to finish in place.
  if (req.method === 'GET' && pathname === '/auto-apply/needs-you') {
    return sendJson(res, 200, { ok: true, items: db.queueNeedsYou() });
  }
  // WORKDAY EMPLOYERS (workday-gate.js). One card per employer whose jobs are held, plus the stored
  // state. approve records Pierre's OK for ONE employer and must say who gave it; it creates no
  // account. signed-in / signed-out are reported by the applier when it sees the employer's account
  // menu or its sign-in page.
  if (req.method === 'GET' && pathname === '/workday/employers') {
    const settings = db.getSettings();
    const queued = db.queueList({ state: 'queued' }).map((t) => ({ ...t, job: t.job || db.getJob(t.jobId) || {} }));
    return sendJson(res, 200, {
      ok: true,
      employers: (settings.autoApply && settings.autoApply.workday && settings.autoApply.workday.employers) || {},
      standingOk: workdayGate.standingOk(settings),
      cards: workdayGate.employerCards(queued, settings),
    });
  }
  // Pierre's standing OK for account prep (3 Dec 2026). Must say who gave it; {on:false} withdraws it.
  if (req.method === 'POST' && pathname === '/workday/standing-ok') {
    const body = await readJson(req);
    const r = workdayGate.standingOkPatch(db.getSettings(), { by: body.by, on: body.on !== false });
    if (!r.ok) return sendJson(res, 409, { ok: false, error: r.error });
    if (r.patch) db.patchSettings(r.patch);
    log.info(`workday standing OK ${body.on === false ? 'withdrawn' : 'on'}${body.by ? ` by ${String(body.by).slice(0, 60)}` : ''}`);
    return sendJson(res, 200, { ok: true, standingOk: workdayGate.standingOk(db.getSettings()), unchanged: !!r.unchanged });
  }
  if (req.method === 'POST' && (jm = m(/^\/workday\/employers\/([a-z0-9-]+)\/(approve|signed-in|signed-out|prepared|prepare-failed|verify)$/))) {
    const body = await readJson(req);
    const settings = db.getSettings();
    const r = jm[2] === 'approve'
      ? workdayGate.approvePatch(settings, jm[1], { label: body.label, by: body.by })
      : jm[2] === 'signed-in'
        ? workdayGate.signedInPatch(settings, jm[1], { evidence: body.evidence })
        : jm[2] === 'prepared'
          ? workdayGate.preparedPatch(settings, jm[1], { email: body.email, label: body.label })
          : jm[2] === 'prepare-failed'
            ? workdayGate.prepareFailedPatch(settings, jm[1], { why: body.why })
            : jm[2] === 'verify'
              ? workdayGate.verifyPatch(settings, jm[1], {})
              : workdayGate.signedOutPatch(settings, jm[1], {});
    if (!r.ok) return sendJson(res, 409, { ok: false, error: r.error });
    if (r.patch) db.patchSettings(r.patch);
    // Signed in (Pierre finished the account page, or a session was seen): every Workday job at this
    // employer that parked on its account goes back in the queue.
    let requeued = 0;
    if (jm[2] === 'signed-in') {
      for (const t of db.queueList({ state: 'awaiting_input' })) {
        if (!/^workday_account_(prepared|required)$/.test(String(t.parkReason || ''))) continue;
        const jj = t.job || db.getJob(t.jobId) || {};
        if (workdayGate.workdayTenantOf(jj.jobUrl) !== jm[1]) continue;
        if (db.queuePatch(t.id, { state: 'queued', parkReason: null, pendingQuestions: [], lastError: null, transcriptAppend: { note: `workday: signed in at ${jm[1]}, back in the queue` } })) requeued++;
      }
      if (requeued) broadcast('queue.updated', { reason: 'workday-signed-in', requeued });
    }
    log.info(`workday employer ${jm[1]} ${jm[2]}${requeued ? ` (${requeued} job(s) re-queued)` : ''}${r.unchanged ? ' (unchanged)' : ''}${body.by ? ` by ${String(body.by).slice(0, 60)}` : ''}`);
    return sendJson(res, 200, { ok: true, employer: workdayGate.employerState(db.getSettings(), jm[1]), unchanged: !!r.unchanged, requeued });
  }
  // Auto-apply outcome history (the "submissions data" view): ?days=N[&state=]
  if (req.method === 'GET' && pathname === '/auto-apply/history') {
    const days = Number(parsed.searchParams.get('days')) || 7;
    const state = parsed.searchParams.get('state') || undefined;
    return sendJson(res, 200, { ok: true, ...db.queueHistory({ days, state }) });
  }
  // Aggregated breakdown for the Auto-apply chart (outcome / board / route / reasons): ?days=N
  if (req.method === 'GET' && pathname === '/auto-apply/breakdown') {
    const days = Number(parsed.searchParams.get('days')) || 30;
    // R3: additively attach the honest run-scoped summary (current run, or fall back to the
    // window). Existing fields (total/byOutcome/byBoard/…) are untouched for back-compat.
    const s = db.getSettings().autoApply;
    const runSummary = db.queueRunSummary({ startedAt: s.startedAt || '' });
    return sendJson(res, 200, { ok: true, ...db.queueBreakdown({ days }), runSummary });
  }
  // A1: LinkedIn Easy Apply daily-cap status — cooldown state, when it resumes, the
  // learned per-account threshold, and the rolling 24h submit count, for the dashboard.
  // Signed-out latch state — so a monitor (or the dashboard) can say "the browser is signed out"
  // instead of inferring it from a pile of generic failures, which is what took 31 hours last time.
  if (req.method === 'GET' && pathname === '/auto-apply/signed-out') {
    return sendJson(res, 200, { ok: true, ...db.signedOutStatus() });
  }
  if (req.method === 'POST' && pathname === '/auto-apply/signed-out/clear') {
    db.clearSignedOut();
    broadcast('queue.updated', { action: 'signed-in' });
    return sendJson(res, 200, { ok: true, ...db.signedOutStatus() });
  }
  // SIGNED IN AGAIN (8 Dec 2026). Proof that the applier browser is signed in to LinkedIn: the extension posts this when a
  // LinkedIn search page it opened carries the signed-in global nav (BotView can post it too once Pierre finishes a
  // sign-in from the viewer). Releases the signed-out latch, which otherwise waits for a LinkedIn success that the latch
  // itself prevents. Only `site: 'linkedin'` + `state: 'signed-in'` counts, and only for a page seen after the latch.
  if (req.method === 'POST' && pathname === '/auto-apply/signed-in') {
    const body = await readJson(req);
    if (String(body.site || '').toLowerCase() !== 'linkedin' || body.state !== 'signed-in') {
      return sendJson(res, 400, { ok: false, error: 'only site linkedin with state signed-in is accepted' });
    }
    const wasSignedOut = db.isSignedOut();
    const r = db.noteLinkedInSignedIn({ seenAt: body.seenAt, source: body.source, evidence: body.evidence });
    if (r.cleared) {
      log.info(`LinkedIn signed-out latch released: signed-in page seen (${String(body.source || 'unknown').slice(0, 30)}, ${String(body.evidence || '').slice(0, 40)})`);
      broadcast('queue.updated', { action: 'signed-in' });
    } else if (wasSignedOut) {
      log.info(`LinkedIn signed-in report ignored: ${r.reason}`);
    }
    return sendJson(res, 200, { ok: true, ...r });
  }
  // BOT CHECK ANSWERED (Pierre, 30 Nov 2026). BotView watches the applier Chrome; when the "Verify you are human" page
  // Pierre ticked himself (from the Nexus Pulse viewer) turns back into the real page, it posts here. The jobs that wall
  // held go back in the queue now, and the extension is told to forget its walls so it does not sit out the breaker.
  // Never solves anything itself: it only runs after a human already answered the page.
  if (req.method === 'POST' && pathname === '/auto-apply/wall-lifted') {
    const body = await readJson(req);
    // BotView 1.1.0 called every closed walled tab a lift (61 of Pierre's 65, 30 Nov - 2 Dec). Only 1.2.0+ checks that the
    // page really turned real, and only it sends `clicks`; an older BotView's lift still requeues but opens no burst.
    const src = String(body.source || 'unknown').slice(0, 20);
    const r = db.wallLifted({
      site: body.site, limit: Math.min(Math.max(Number(body.limit) || 300, 1), 1000),
      source: src === 'botview' && body.clicks === undefined ? 'botview-1.1' : src, waitedS: body.waited_s, clicks: body.clicks,
    });
    if (!r.ok) return sendJson(res, 400, r);
    if (!extLink.clearBreakerToken) {
      extLink.clearBreakerToken = `cb_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
      extLink.clearBreakerArmedAt = Date.now();
    }
    log.info(`wall lifted on ${r.host} (${String(body.source || 'unknown').slice(0, 20)}): ${r.requeued} requeued, ${r.pulledForward} pulled forward; ext clear-breaker armed`
      + (r.burstUntil ? `; ${r.host} jobs go first until ${r.burstUntil}` : ''));
    broadcast('queue.updated', { action: 'wall-lifted', host: r.host });
    return sendJson(res, 200, { ...r, clearBreaker: extLink.clearBreakerToken });
  }
  // The wall is back (BotView saw a bot check go up). Ends that site's burst and closes the lift's window in the stats.
  if (req.method === 'POST' && pathname === '/auto-apply/wall-up') {
    const body = await readJson(req).catch(() => ({}));
    const r = db.wallUp({ site: body.site, source: String(body.source || 'unknown').slice(0, 20) });
    if (!r.ok) return sendJson(res, 400, r);
    log.info(`wall up on ${r.host}${r.burstEnded ? ' - burst ended' : ''}`);
    return sendJson(res, 200, r);
  }
  // What each lift bought: applications started and confirmed before the next wall.
  if (req.method === 'GET' && pathname === '/auto-apply/wall-lifts') {
    const days = Number(parsed.searchParams.get('days')) || 3;
    const lifts = db.wallLiftStats({ days, host: parsed.searchParams.get('host') || null });
    const sum = (k) => lifts.reduce((a, l) => a + (Number(l[k]) || 0), 0);
    return sendJson(res, 200, {
      ok: true, days, burst: db.wallBurst(), humanRelay: db.humanRelayActive(),
      totals: { lifts: lifts.length, attempted: sum('attempted'), confirmed: sum('confirmed'), confirmedAnySite: sum('confirmedAnySite') },
      lifts,
    });
  }
  if (req.method === 'GET' && pathname === '/auto-apply/easyapply-status') {
    return sendJson(res, 200, { ok: true, ...db.easyApplyStatus() });
  }
  // LIVE pool snapshot for the "Running now" panel — in-flight workers + their step,
  // queue depth, session tally, and the EFFECTIVE throughput (so a stale-pacing
  // throttle is visible). Polled + refreshed on the queue.updated SSE.
  if (req.method === 'GET' && pathname === '/auto-apply/live') {
    const s = db.getSettings().autoApply;
    // Mirror queueNext's serial kill-switch so the displayed effective rate is honest.
    const concurrency = (s.parallelApplySafe === true) ? Math.max(1, Math.min(5, Number(s.concurrency) || 1)) : 1;   // per-worker windows (see queueNext)
    // Effective parallelism for a single-site (LinkedIn-dominant) queue is bounded by perSiteCap,
    // not raw concurrency — the gap now paces per site at baseGap/perSiteCap. Use it for the rate
    // estimate so the dashboard's "effective per hour" stays honest.
    const perSiteCap = concurrency > 1 ? Math.max(1, Math.min(concurrency, Number(s.perSiteConcurrency) || 2)) : 1;
    // The extension pump gates dispatch on THIS endpoint's active+scheduled counts (its busy-slot
    // signal). Reclaim stranded in-flight rows BEFORE counting — a 'scheduled' task interrupted right
    // after dispatch (MV3 evicted the SW before the executor flipped it to 'running') would otherwise
    // pin the serial slot for 8 min and re-create the ~9-min apply gap. Mirror queueNext's self-heal so
    // the pump never gates on a phantom busy slot. Scheduled rows reclaim fast (2 min); running keeps 8.
    try { db.reconcileStaleRunning({ olderThanMinutes: 8, scheduledOlderThanMinutes: 2 }); } catch {}
    const live = db.queueLive({ startedAt: s.startedAt || '' });
    const stats = db.queueRunStats();
    // R3 — honest, run-scoped breakdown (verified submits vs. site-gates vs. our failures).
    const runSummary = db.queueRunSummary({ startedAt: s.startedAt || '' });
    const maxPerHour = Number(s.maxPerHour) || 0;
    const avgGap = Math.max(0.05, (Number(s.minGapMinutes) + Number(s.maxGapMinutes)) / 2);
    const gapPerHour = Math.round((60 / avgGap) * perSiteCap);   // gap divides by perSiteCap (per-site pacing)
    const effectivePerHour = maxPerHour ? Math.min(maxPerHour, gapPerHour) : gapPerHour;
    const bindingCap = maxPerHour && maxPerHour <= gapPerHour ? 'hourly-cap' : 'gap';
    const dailyCap = Number(s.dailyCap) || 0;
    const softCapReached = dailyCap > 0 && stats.dispatchedDay >= dailyCap;
    // HOW MANY OF THE WAITING TASKS MAY THIS MACHINE ACTUALLY TOUCH?
    //
    // Queue depth alone cannot answer that, and the difference is not academic: on the PC all 21
    // queued tasks are LinkedIn or Indeed, both deliberately role:'none' there so it can never
    // re-trigger the LinkedIn restriction. They are permanently undispatchable on that node --
    // only a human changing the role frees them -- yet it reported "pacing" with 21 queued, which
    // reads as "about to work through them" rather than "has nothing it is allowed to touch".
    // Same rule the discovery refill gate and decideTouch already use, so the three agree.
    let queuedBlocked = 0;
    try {
      const bySrc = db.queuedBySource();
      for (const [src, n] of Object.entries(bySrc)) {
        if (s.safety && s.safety.enabled !== false && safety.isConfiguredPlatform(s.safety, src)
            && String(safety.platformConfig(s.safety, src).role).toLowerCase() !== 'primary') {
          queuedBlocked += n;
        }
      }
    } catch { queuedBlocked = 0; }
    const queuedRunnable = Math.max(0, live.queuedDepth - queuedBlocked);

    let status;
    if (!s.enabled) status = 'off';
    else if (live.active > 0) status = 'running';
    else if (live.queuedDepth === 0 && live.scheduled === 0) status = 'queue-empty';
    // Distinct from queue-empty: there IS a queue, and none of it belongs to this machine.
    // Saying "pacing" here is the same class of untruth as a status light that reports fine
    // because it has no data -- it describes waiting, when nothing is coming.
    else if (queuedRunnable === 0 && live.scheduled === 0) status = 'queue-blocked';
    else if (softCapReached) status = 'daily-soft-cap';
    else if (maxPerHour && stats.doneHour >= maxPerHour) status = 'hourly-cap';
    else status = 'pacing';
    return sendJson(res, 200, {
      ok: true, enabled: !!s.enabled, startedAt: s.startedAt || '', mode: s.mode || 'auto',
      concurrency, status, ...live, queuedBlocked, queuedRunnable,
      runSummary,
      health: db.pipelineHealth(),
      pacing: {
        maxPerHour, maxPerDay: Number(s.maxPerDay) || 0,
        minGapMinutes: Number(s.minGapMinutes) || 0, maxGapMinutes: Number(s.maxGapMinutes) || 0,
        concurrency, effectivePerHour, bindingCap, doneHour: stats.doneHour, doneDay: stats.doneDay,
        dailyCap, dispatchedDay: stats.dispatchedDay, softCapReached,
      },
      // Where each governed platform's account budget stands right now — searches AND applies, the
      // two numbers that had to be read together to see the 2026-08-10 restriction coming.
      safety: safetyStatus(s),
      // WHICH EXTENSION BUILD IS ACTUALLY RUNNING. This was always empty, which is exactly why
      // nobody noticed the applier was three versions behind for three days.
      extVersion: extLink.version || '',
      extLink: extLinkPublic(),
    });
  }
  // ---- EXTENSION SELF-RELOAD -----------------------------------------------------------------
  // Ask the running extension to reload itself (chrome.runtime.reload). The applier laptop's
  // Chrome is launched with no --remote-debugging-port and no --load-extension, so there is no
  // CDP path in, and restarting that Chrome is off-limits — it holds the real logged-in LinkedIn
  // session. Without this the only way to pick up a code change is a human clicking Reload on
  // that specific machine.
  //
  // ARMING IS NOT RELOADING. This only sets a token; the extension decides when to act, and it
  // MUST NOT act mid-application (see background.js). The response says which it will be.
  if (req.method === 'POST' && pathname === '/ext/reload') {
    const now = Date.now();
    if (!extLink.version) {
      return sendJson(res, 409, { ok: false, error: 'no extension has reported in yet — cannot target a reload', extLink: extLinkPublic() });
    }
    if (extLink.reloadToken) {
      // Idempotent: a second call while one is still pending returns the SAME token.
      return sendJson(res, 200, { ok: true, already: true, token: extLink.reloadToken, extLink: extLinkPublic() });
    }
    const since = now - (extLink.lastReloadAt || 0);
    if (extLink.lastReloadAt && since < EXT_RELOAD_MIN_INTERVAL_MS) {
      return sendJson(res, 429, {
        ok: false, error: 'rate-limited',
        retryAfterMs: EXT_RELOAD_MIN_INTERVAL_MS - since,
        extLink: extLinkPublic(),
      });
    }
    extLink.reloadToken = `rl_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    extLink.reloadArmedAt = now;
    extLink.lastReloadAt = now;
    extLink.ack = null;
    log.info(`ext reload armed (token ${extLink.reloadToken}) for extension ${extLink.version}`);
    return sendJson(res, 200, { ok: true, token: extLink.reloadToken, extLink: extLinkPublic() });
  }
  // The extension reports what it DID with an armed token. This is what makes a deferral
  // observable instead of silent: 'deferred' means it saw the request and is waiting for the
  // in-flight application(s) to finish, and it keeps saying so on every poll until it acts.
  if (req.method === 'POST' && pathname === '/ext/reload-ack') {
    const body = await readJson(req);
    const token = String(body.token || '');
    if (!token || token !== extLink.reloadToken) {
      return sendJson(res, 200, { ok: true, stale: true });   // an old token: nothing to do
    }
    const state = String(body.state || '').slice(0, 24);
    extLink.ack = { token, state, detail: String(body.detail || '').slice(0, 200), at: Date.now() };
    // 'deferred' keeps the token ARMED so the extension is asked again next poll. Anything
    // terminal ('reloading' / 'refused') clears it so the request cannot repeat.
    if (state !== 'deferred') { extLink.reloadToken = ''; extLink.reloadArmedAt = 0; }
    log.info(`ext reload ack: ${state}${extLink.ack.detail ? ' — ' + extLink.ack.detail : ''}`);
    return sendJson(res, 200, { ok: true });
  }
  if (req.method === 'GET' && pathname === '/ext/link') {
    return sendJson(res, 200, { ok: true, extLink: extLinkPublic() });
  }

  // User answers the parked questions → saved to the profile (locked) → parked
  // jobs whose questions are now all answerable flip back to 'queued'.
  if (req.method === 'POST' && pathname === '/auto-apply/intake') {
    const body = await readJson(req);
    const answers = Array.isArray(body.answers) ? body.answers : [];
    let saved = 0;
    for (const a of answers) {
      if (db.saveIntakeAnswer(a)) saved++;   // routes to the memory of each profile that parked it
    }
    const requeued = db.queueRetryParked();
    broadcast('profileFields.updated', {});
    broadcast('queue.updated', { action: 'intake' });
    return sendJson(res, 200, { ok: true, saved, requeued });
  }
  // Discovery telemetry — the extension SW reports what each search saw so the
  // dashboard can show it (found N, enqueued N, any note) and we can tune.
  if (req.method === 'GET' && pathname === '/auto-apply/discovery-status') {
    return sendJson(res, 200, {
      ok: true, status: db.kvGet('discoveryStatus') || null,
      health: db.discoveryHealth(), batches: db.discoveryBatchList({ limit: 30 }),
    });
  }
  if (req.method === 'POST' && pathname === '/auto-apply/discovery-status') {
    const body = await readJson(req);
    db.kvSet('discoveryStatus', { ...body, at: new Date().toISOString() });
    broadcast('queue.updated', { action: 'discovery-status' });
    return sendJson(res, 200, { ok: true });
  }
  if (req.method === 'POST' && pathname === '/auto-apply/discover-now') {
    if (!opts.discovery?.runTick) return sendJson(res, 503, { ok: false, error: 'app discovery service unavailable' });
    const result = await opts.discovery.runTick({ force: true });
    return sendJson(res, 200, result);
  }
  // The extension polls this small queue. It only opens a browser search after the
  // primary provider produced a typed failure; normal/empty JobSpy results never cause
  // duplicate browser scans.
  // SEARCH PERMIT — the governor's answer for the extension's OWN browser search lane.
  //
  // background.js `discoverTick` opens a real LinkedIn search tab in Pierre's logged-in session on
  // every pump tick, and its own comment calls it "primary supply". It is the highest-fidelity,
  // most attributable traffic the whole system produces — an authenticated human session loading
  // LinkedIn's real search UI — and it was outside every counter in the app, including the JobSpy
  // gate, because it never goes through the app at all. Of the three LinkedIn lanes (JobSpy,
  // browser fallback, this), this is the one most likely to be what LinkedIn actually measured.
  //
  // The extension asks here BEFORE opening the tab; a permit spends budget immediately, because
  // by the time we'd hear back the request has already happened.
  if (req.method === 'GET' && pathname === '/auto-apply/search-permit') {
    const source = String(parsed.searchParams.get('source') || '').toLowerCase();
    const s = db.getSettings().autoApply || {};
    // Browser searches switched off for this platform on this node (safety.platforms.<p>.browserSearch = false).
    if (!wallQuietLib.browserSearchAllowed(s.safety, source)) {
      return sendJson(res, 200, { ok: true, allowed: false, reason: 'browser-search-off', retryAfterMs: 24 * 3600e3 });
    }
    // The site is quiet after a bot check (wall-quiet.js): a search page would only re-serve the check.
    let wq = null;
    try { wq = db.wallQuiet(source); } catch { wq = null; }
    if (wq && wq.quiet) return sendJson(res, 200, { ok: true, allowed: false, reason: 'wall-quiet', retryAfterMs: wq.retryAfterMs, until: wq.until });
    const gate = safety.decideTouch({
      safety: s.safety, platform: source, kind: 'search',
      counts: db.platformTouchCounts(source),
      lastTouchAt: db.lastPlatformTouchAt(source, 'search'),
    });
    if (gate.ok) db.recordPlatformTouch(source, 'search');
    return sendJson(res, 200, { ok: true, allowed: !!gate.ok, reason: gate.reason || '', retryAfterMs: gate.retryAfterMs || 0, used: gate.used, budget: gate.budget });
  }
  if (req.method === 'GET' && pathname === '/auto-apply/discovery-fallback/next') {
    const request = db.discoveryFallbackNext();
    // THE SECOND LINKEDIN LANE. This one opens a REAL browser search in Pierre's logged-in session,
    // and it is queued precisely when JobSpy got rate-limited or blocked — i.e. it retries harder,
    // in a more attributable way, at the exact moment the platform has started pushing back. It was
    // never counted anywhere. Put it under the same budget as everything else.
    if (request) {
      const s = db.getSettings().autoApply || {};
      const held = fallbackHold(request, s);   // browser search off here, or the site is quiet after a bot check
      if (held) return sendJson(res, 200, { ok: true, request: null, deferred: held });
      const gate = safety.decideTouch({
        safety: s.safety,
        platform: String(request.source || '').toLowerCase(),
        kind: 'search',
        counts: db.platformTouchCounts(request.source),
        lastTouchAt: db.lastPlatformTouchAt(request.source, 'search'),
      });
      if (!gate.ok) return sendJson(res, 200, { ok: true, request: null, deferred: gate });
      db.recordPlatformTouch(request.source, 'search');
    }
    return sendJson(res, 200, { ok: true, request });
  }
  if (req.method === 'POST' && (jm = m(/^\/auto-apply\/discovery-fallback\/([^/]+)\/complete$/))) {
    const body = await readJson(req);
    const fallback = db.discoveryFallbackComplete(jm[1], { ok: body.ok !== false, error: body.error });
    if (!fallback) return sendJson(res, 404, { ok: false, error: 'fallback request not found' });
    const batch = db.discoveryBatchStart({
      provider: 'browser', source: fallback.source, keyword: fallback.keyword,
      location: fallback.location, fallbackOf: fallback.batch_id,
    });
    let intake = { enqueued: 0, rejected: 0, duplicates: 0, punished: 0 };
    const jobs = Array.isArray(body.jobs) ? body.jobs : [];
    if (body.ok !== false) intake = ingestDiscoveredJobs(fallback.source, jobs, { providerName: 'browser', batchId: batch.id });
    const done = db.discoveryBatchComplete(batch.id, {
      status: body.ok === false ? 'failed' : (jobs.length ? 'ok' : 'empty'),
      found: jobs.length, accepted: intake.enqueued, duplicates: intake.duplicates,
      rejected: intake.rejected + intake.punished, error: body.error,
      diagnostics: { fallbackFor: fallback.batch_id },
    });
    broadcast('discovery.updated', { batch: done });
    return sendJson(res, 200, { ok: true, batch: done, ...intake });
  }
  // "Watch & Teach the next application" FROM THE DASHBOARD. The Electron window can't send
  // chrome.runtime messages, so it sets a one-shot kv flag here; queueNext reads + clears it
  // on the very next dispatch and marks that task mode:'supervised' (Step/Run + Fix-this
  // overlay, on-screen). GET peeks the flag (so the button can reflect "armed").
  if (req.method === 'POST' && pathname === '/auto-apply/supervise-next') {
    db.kvSet('superviseNext', { at: new Date().toISOString() });
    broadcast('queue.updated', { action: 'supervise-next-armed' });
    return sendJson(res, 200, { ok: true, armed: true });
  }
  if (req.method === 'GET' && pathname === '/auto-apply/supervise-next') {
    const flag = db.kvGet('superviseNext') || null;
    return sendJson(res, 200, { ok: true, armed: !!flag, at: flag?.at || null });
  }
  // Pool refresh: re-queue stale retriable (failed, transient) tasks when discovery
  // is exhausted, so the workers aren't starved by an empty queue of already-tried jobs.
  if (req.method === 'POST' && pathname === '/auto-apply/retry-stale') {
    const requeued = db.retryStaleQueue({});
    if (requeued) broadcast('queue.updated', { action: 'retry-stale', requeued });
    return sendJson(res, 200, { ok: true, requeued });
  }

  // ---- punishments [P7] — strict relevance: punish a job / job-type / company ----
  // POST /punish {kind, pattern, profileId?, decayDays?} → insert a punishment; when kind is
  // 'company', immediately cascade-skip that company's QUEUED/scheduled tasks so the block
  // takes effect on the live queue. decayDays defaults to a 90-day decay; 0/null = permanent.
  if (req.method === 'POST' && pathname === '/punish') {
    const body = await readJson(req);
    const profileId = body.profileId || db.ensureDefaultProfileId();
    const p = db.punish({ profileId, kind: body.kind, pattern: body.pattern, weight: body.weight, decayDays: body.decayDays });
    if (!p) return sendJson(res, 400, { ok: false, error: 'invalid kind/pattern (kind ∈ job|job_type|company)' });
    let cascaded = 0;
    if (p.kind === 'company') cascaded = db.punishCompanyCascade(profileId, body.pattern);
    broadcast('queue.updated', { action: 'punish', kind: p.kind, cascaded });
    return sendJson(res, 200, { ok: true, punishment: p, cascaded });
  }
  // POST /unpunish {id} → lift a punishment (restores eligibility).
  if (req.method === 'POST' && pathname === '/unpunish') {
    const body = await readJson(req);
    const removed = db.unpunish(body.id);
    if (removed) broadcast('queue.updated', { action: 'unpunish', id: body.id });
    return sendJson(res, removed ? 200 : 404, { ok: removed });
  }
  // GET /punishments[?profileId=] → the ACTIVE punishments (the "punished" dashboard view).
  if (req.method === 'GET' && pathname === '/punishments') {
    const profileId = parsed.searchParams.get('profileId') || db.ensureDefaultProfileId();
    return sendJson(res, 200, { ok: true, items: db.listPunishments(profileId) });
  }

  // ---- AI ----
  if (req.method === 'GET' && pathname === '/ai/status') {
    return sendJson(res, 200, { ok: true, ...(await provider.statusAll(parsed.searchParams.get('force') === '1')) });
  }
  // "Is the AI approach working?" behind one GET. Windowed on purpose — the lifetime provider
  // totals are dominated by history and still read as broken after the chain has been fixed.
  // WHAT THE AI DID FOR ONE APPLICATION.
  //
  // The per-job counterpart to /ai/usage. Opening an application and seeing which questions were
  // answered, by which model, how long each took and which failed is the difference between
  // trusting the pipeline and hoping.
  if (req.method === 'GET' && pathname.startsWith('/jobs/') && pathname.endsWith('/ai')) {
    const jobId = pathname.slice('/jobs/'.length, -'/ai'.length);
    const items = db.aiLogForJob(jobId, Number(parsed.searchParams.get('limit')) || 200);
    const ok = items.filter((x) => x.ok).length;
    return sendJson(res, 200, {
      ok: true,
      jobId,
      calls: items.length,
      okCalls: ok,
      failed: items.length - ok,
      totalMs: items.reduce((a, x) => a + (x.ms || 0), 0),
      items,
    });
  }
  if (req.method === 'GET' && pathname === '/ai-apply/performance') {
    const days = Number(parsed.searchParams.get('days')) || 7;
    return sendJson(res, 200, { ok: true, ...db.aiPerformance({ days }) });
  }
  if (req.method === 'GET' && pathname === '/ai/usage') {
    return sendJson(res, 200, { ok: true, usage: db.aiUsage(), recent: db.aiLogList(50) });
  }

  // ---- AI Apply (chunk 3) ----
  // The engine strip reads THIS, not /ai/status directly, so the page shows one reconciled view:
  // provider health (already folded with the last REAL call by provider.honest), the live run, and
  // recent history. Cheap enough to poll; the actual step stream rides SSE.
  if (req.method === 'GET' && pathname === '/ai-apply/status') {
    const profileId = parsed.searchParams.get('profileId') || '';
    const st = await provider.statusAll(parsed.searchParams.get('force') === '1');
    return sendJson(res, 200, {
      ok: true,
      providers: {
        // subscription cards only — AI Apply runs on the CLIs, not on API keys
        codex: st.chatgpt ? st.chatgpt.subscription : null,
        claude: st.claude ? st.claude.subscription : null,
        order: st.order || [],
        canAnswer: st.canAnswer,
        disabled: !!st.disabled,
      },
      run: applyRunner.getActive(profileId),
      running: applyRunner.activeRuns(),
      recent: db.aiRunList({ profileId: profileId || null, limit: 15 }),
      blocks: db.aiBlockCounts(profileId || null),
    });
  }
  if (req.method === 'POST' && pathname === '/ai-apply/start') {
    const body = await readJson(req).catch(() => ({}));
    // CONSENT IS ENFORCED HERE, not only in the page. A UI gate stops the button; it does not stop
    // a scheduled task, another node, or a stale tab. On an applicant install nothing may be
    // applied for until that person has agreed, and the agreement is a dated record.
    try {
      const appCfg = db.getSettings().app || {};
      if (appCfg.role === 'applicant' && !appCfg.consentAt) {
        return sendJson(res, 403, {
          ok: false, code: 'NO_CONSENT',
          error: 'this person has not agreed to applications being made on their behalf yet',
        });
      }
    } catch { /* if settings cannot be read, fall through to the normal error path */ }
    try {
      const view = await applyRunner.start({
        profileId: body.profileId || '',
        autonomy: body.autonomy === 'auto' ? 'auto' : 'prepare',
        goal: typeof body.goal === 'string' ? body.goal.slice(0, 4000) : '',
        limits: body.limits && typeof body.limits === 'object' ? body.limits : {},
        toolset: ['browser', 'apply'].includes(body.toolset) ? body.toolset : 'sandbox',
        headless: body.headless === true,
      });
      return sendJson(res, 200, { ok: true, run: view });
    } catch (e) {
      // A second Start while one is live is a user mistake, not a server error — say so plainly.
      // Both of these are the operator getting it wrong, not the server breaking. A 500 sends
      // someone reading logs looking for a fault that is not there.
      const userError = e.code === 'RUN_IN_PROGRESS' ? 409 : e.code === 'NO_GOAL' ? 400 : 500;
      return sendJson(res, userError, { ok: false, error: e.message, code: e.code });
    }
  }
  if (req.method === 'POST' && pathname === '/ai-apply/stop') {
    const body = await readJson(req).catch(() => ({}));
    return sendJson(res, 200, { ok: true, ...applyRunner.stop(body.profileId || '') });
  }
  // "Have you already applied to this employer?" asked by ANOTHER machine.
  //
  // Each node keeps its own ledger. Before this existed the laptop could not see the 56
  // applications made by hand from the PC, so its duplicate check would have said "fresh" for an
  // employer Pierre had already interviewed with. Read-only, and it answers with rows rather than a
  // yes/no so the asking node can say WHAT it found.
  if (req.method === 'GET' && pathname === '/ai-apply/engaged') {
    const company = parsed.searchParams.get('company') || '';
    const url = parsed.searchParams.get('url') || '';
    const title = parsed.searchParams.get('title') || '';
    const dup = jatTools.duplicateOf({ url, company, title });
    return sendJson(res, 200, {
      ok: true,
      node: db.getSettings().app?.nodeName || require('os').hostname(),
      items: dup ? [{
        company: dup.company, title: dup.title, status: dup.status,
        matchedOn: dup.matchedOn, slug: dup.slug, sameRole: dup.sameRole, count: dup.count,
      }] : [],
    });
  }

  if (req.method === 'GET' && pathname === '/ai-apply/runs') {
    // One run WITH its transcript is GET /ai-apply/runs/<runId>, further down. This is the list.
    const profileId = parsed.searchParams.get('profileId') || '';
    return sendJson(res, 200, {
      ok: true,
      items: db.aiRunList({ profileId: profileId || null, limit: Number(parsed.searchParams.get('limit')) || 30 }),
    });
  }
  // ---- per-person browsers (chunk 10) ----
  // Every profile, with whether its browser has ever been signed in and whether a run is using it.
  // This is the screen that answers "can the agent apply as me, and as Dad, right now?"
  if (req.method === 'GET' && pathname === '/ai-apply/profiles') {
    const profiles = db.listProfiles() || [];
    return sendJson(res, 200, {
      ok: true,
      items: profiles.map((p) => ({
        id: p.id, name: p.name, isDefault: !!p.is_default,
        ...profileBrowsers.status(p.id),
        running: applyRunner.isRunning(p.id),
        openBlocks: db.aiBlockCounts(p.id),
      })),
    });
  }
  if (req.method === 'POST' && (jm = m(/^\/ai-apply\/profiles\/([^/]+)\/signin$/))) {
    const body = await readJson(req).catch(() => ({}));
    try {
      const r = await profileBrowsers.openSignin(jm[1], {
        url: typeof body.url === 'string' && /^https:\/\//.test(body.url) ? body.url : undefined,
        isRunning: (id) => applyRunner.isRunning(id),
      });
      return sendJson(res, 200, { ok: true, ...r });
    } catch (e) {
      return sendJson(res, e.code === 'PROFILE_BUSY' ? 409 : 500, { ok: false, error: e.message, code: e.code });
    }
  }
  if (req.method === 'POST' && (jm = m(/^\/ai-apply\/profiles\/([^/]+)\/signin\/close$/))) {
    return sendJson(res, 200, { ok: true, ...(await profileBrowsers.closeSignin(jm[1])) });
  }

  // ---- escalation blocks (chunk 7) ----
  if (req.method === 'GET' && pathname === '/ai-apply/blocks') {
    const profileId = parsed.searchParams.get('profileId') || '';
    const status = parsed.searchParams.get('status') || 'open';
    return sendJson(res, 200, {
      ok: true,
      counts: db.aiBlockCounts(profileId || null),
      items: db.aiBlockList({ profileId: profileId || null, status }),
    });
  }
  if (req.method === 'POST' && (jm = m(/^\/ai-apply\/blocks\/([^/]+)\/answer$/))) {
    const body = await readJson(req).catch(() => ({}));
    try {
      const b = db.aiBlockResolve(jm[1], body.answer);
      if (!b) return sendJson(res, 404, { ok: false, error: 'no such block' });
      broadcast('ai-apply.block', { block: b });
      return sendJson(res, 200, { ok: true, block: b });
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: e.message });
    }
  }
  // ---- pending confirmations for emailed codes (Nexus Pulse's final click) ----
  // Loopback only, like every route here, and behind the same token. Nexus Pulse reaches it through
  // the server agent, which adds its own token and a LAN/Tailscale address check.
  if (req.method === 'GET' && pathname === '/ai-apply/code-holds') {
    return sendJson(res, 200, {
      ok: true,
      items: db.codeHoldList({
        view: parsed.searchParams.get('view') || 'recent',
        profileId: parsed.searchParams.get('profileId') || null,
        limit: Number(parsed.searchParams.get('limit')) || 100,
      }),
    });
  }
  if (req.method === 'POST' && pathname === '/ai-apply/code-holds/confirm') {
    const body = await readJson(req).catch(() => ({}));
    const ids = Array.isArray(body.ids) ? body.ids.filter((x) => typeof x === 'string') : [];
    if (!body.all && !ids.length) return sendJson(res, 400, { ok: false, error: 'ids or all is required' });
    const results = db.codeHoldClaim({ ids, all: body.all === true, by: typeof body.by === 'string' ? body.by : 'pulse' });
    broadcast('ai-apply.code-hold', { results });
    return sendJson(res, 200, { ok: true, results });
  }
  // A dry-run hold with no form behind it, so the Pulse glow and click can be proven without a real
  // application. Claiming it finishes it as submitted with "nothing was sent".
  if (req.method === 'POST' && pathname === '/ai-apply/code-holds/test') {
    const body = await readJson(req).catch(() => ({}));
    const hold = db.codeHoldCreateDryRun({ minutes: body.minutes });
    broadcast('ai-apply.code-hold', { results: [{ id: hold.id, claimed: false, state: hold.state }] });
    return sendJson(res, 200, { ok: true, hold });
  }
  // The Submit button on a "Code ready" card in the app does the same claim as a Pulse click.
  if (req.method === 'POST' && (jm = m(/^\/ai-apply\/blocks\/([^/]+)\/approve$/))) {
    const hold = db.codeHoldByBlock(jm[1]);
    if (!hold) return sendJson(res, 404, { ok: false, error: 'no held form for this block' });
    const [r] = db.codeHoldClaim({ ids: [hold.id], by: 'app' });
    if (!r.claimed) return sendJson(res, 409, { ok: false, error: `the held form is ${r.state}`, result: r });
    broadcast('ai-apply.code-hold', { results: [r] });
    return sendJson(res, 200, { ok: true, result: r });
  }
  if (req.method === 'POST' && (jm = m(/^\/ai-apply\/blocks\/([^/]+)\/dismiss$/))) {
    const b = db.aiBlockDismiss(jm[1]);
    if (!b) return sendJson(res, 404, { ok: false, error: 'no such block' });
    broadcast('ai-apply.block', { block: b });
    return sendJson(res, 200, { ok: true, block: b });
  }
  if (req.method === 'GET' && pathname.startsWith('/ai-apply/runs/')) {
    const runId = decodeURIComponent(pathname.slice('/ai-apply/runs/'.length));
    const run = db.aiRunGet(runId);
    if (!run) return sendJson(res, 404, { ok: false, error: 'no such run' });
    return sendJson(res, 200, { ok: true, run, steps: db.aiRunSteps(runId) });
  }

  // ---- AI providers: hardware probe, local setup, subscription connect ----
  if (req.method === 'GET' && pathname === '/hardware') {
    return sendJson(res, 200, { ok: true, ...hardware.probe() });
  }
  if (req.method === 'GET' && pathname === '/ai/local/state') {
    return sendJson(res, 200, { ok: true, state: localsetup.getState() });
  }
  if (req.method === 'POST' && pathname === '/ai/local/detect') {
    // Local off → no probing at all (detect() runs where.exe + pings the Ollama port).
    const lcD = db.getSettings().ai.local || {};
    if (!lcD.enabled) return sendJson(res, 200, { ok: true, installed: false, serverUp: false, models: [], localDisabled: true });
    return sendJson(res, 200, { ok: true, ...(await localsetup.detect(lcD)) });
  }
  if (req.method === 'POST' && pathname === '/ai/local/setup') {
    if (db.getSettings().ai.disabled) {
      return sendJson(res, 400, { ok: false, error: 'AI features are turned off on this computer.' });
    }
    // Clicking "Set up local AI" IS the explicit opt-in — flip the master on so the
    // freshly installed Ollama is actually usable (and future boots may maintain it).
    if (!(db.getSettings().ai.local || {}).enabled) db.patchSettings({ ai: { local: { enabled: true } } });
    const body = await readJson(req);
    const lc = db.getSettings().ai.local;
    const rec = hardware.probe().recommend;
    const models = (Array.isArray(body.models) && body.models.length)
      ? body.models
      : [lc.structuredModel || rec.structured, lc.proseModel || rec.prose];
    localsetup.setup({ models, cfg: lc }).catch(() => {});   // background; progress streams over SSE 'ai.local'
    return sendJson(res, 200, { ok: true, state: localsetup.getState() });
  }
  if (req.method === 'POST' && pathname === '/ai/connect/codex') {
    const r = codexProvider.login ? codexProvider.login() : { ok: false, error: 'not supported' };
    return sendJson(res, 200, { ...r, ok: !!r.ok });
  }
  if (req.method === 'POST' && pathname === '/ai/generate') {
    const body = await readJson(req);
    if (!body.prompt) return sendJson(res, 400, { ok: false, error: 'prompt required' });
    const r = await provider.run({
      kind: body.kind || 'raw', prompt: body.prompt, system: body.system,
      schema: body.schema || null, prose: !!body.prose,
      providerOverride: body.provider || null, modelOverride: body.model || null,
    });
    return sendJson(res, 200, { ok: true, ...r });
  }

  // AI feature endpoints — thin wrappers: load context → prompt builder → provider.
  const aiFeature = async (builder, extra = {}) => {
    const body = await readJson(req);
    const job = body.jobId ? db.getJob(body.jobId) : (body.job || {});
    if (body.jobId && !job) { sendJson(res, 404, { ok: false, error: 'job not found' }); return null; }
    const profile = db.profileForSource(job?.source);
    const resume = body.documentId
      ? db.getDocument(body.documentId, { withText: true })
      : db.defaultDocument('resume');
    return { body, job, profile, resumeText: resume?.textContent || '', resume, ...extra };
  };

  if (req.method === 'POST' && pathname === '/ai/fit-score') {
    const ctx = await aiFeature(); if (!ctx) return;
    const p = prompts.fitScore(ctx);
    // Deterministic score is instant + free; AI refines it.
    const deterministic = fit.score(ctx.job, ctx.profile, ctx.resumeText);
    const r = await provider.run(p);
    if (ctx.body.jobId) {
      db.patchJob(ctx.body.jobId, { fitScore: r.json.score, fitData: { ...r.json, deterministic } });
      broadcast('jobs.updated', { jobId: ctx.body.jobId, action: 'updated' });
    }
    return sendJson(res, 200, { ok: true, result: r.json, deterministic, provider: r.provider });
  }
  if (req.method === 'POST' && pathname === '/ai/cover-letter') {
    const ctx = await aiFeature(); if (!ctx) return;
    // Graceful: cover letters are optional — skip cleanly when AI is unavailable.
    try {
      const r = await provider.run(prompts.coverLetter({ ...ctx, tone: ctx.body.tone }));
      return sendJson(res, 200, { ok: true, text: r.text, provider: r.provider });
    } catch (e) {
      return sendJson(res, 200, { ok: true, text: '', aiUnavailable: true, reason: String(e?.message || e) });
    }
  }
  if (req.method === 'POST' && pathname === '/ai/tailor-resume') {
    const ctx = await aiFeature(); if (!ctx) return;
    // Start from the job's role-family base unless the caller named a document.
    if (!ctx.body.documentId && ctx.job) {
      const base = basePicker.familyBase(db, ctx.job);
      if (base.doc) { ctx.resume = base.doc; ctx.resumeText = base.doc.textContent || ''; }
    }
    if (!ctx.resumeText) return sendJson(res, 400, { ok: false, error: 'no resume text on file — upload a resume in Documents' });
    const r = await provider.run(prompts.tailorResume(ctx));
    // THE FACT GATE: a tailored résumé that claims anything outside his facts is refused, never
    // handed back as if it were usable.
    const { facts } = factGate.loadFactSources(db, { authoredPath: resumeDocs.AUTHORED_TEMPLATE });
    const check = factGate.checkResume(r.text, facts);
    if (!check.ok) {
      return sendJson(res, 422, { ok: false, error: factGate.report(check), violations: check.violations, provider: r.provider });
    }
    if (ctx.body.jobId) {
      db.recordEvent({ jobId: ctx.body.jobId, type: 'resume_tailored', source: 'ai', summary: `Tailored from ${ctx.resume?.name || 'resume'}` });
    }
    // Kept and linked to the job, so it can be opened later from the application view.
    let documentId = null;
    if (ctx.body.jobId) {
      try {
        documentId = db.appDocAdd({
          jobId: ctx.body.jobId, kind: 'resume', family: ctx.job ? roleFamily(ctx.job.title) : null,
          baseName: ctx.resume?.name || null, company: ctx.job?.company || null, sourceText: r.text,
        }).id;
      } catch (e) { log.warn(`tailored résumé not recorded: ${e.message}`); }
    }
    return sendJson(res, 200, { ok: true, text: r.text, provider: r.provider, base: ctx.resume?.name || null, documentId });
  }
  if (req.method === 'POST' && pathname === '/ai/answer-question') {
    const body = await readJson(req);
    if (!body.question) return sendJson(res, 400, { ok: false, error: 'question required' });
    const job = body.jobId ? db.getJob(body.jobId) : (body.job || {});
    const profile = db.profileForSource(job?.source);
    const resume = db.defaultDocument('resume');
    // Pass the asked question so cross-company memory rows are withheld from the prompt
    // (a Geotab answer must never be offered to the model while it answers a 1Password form).
    const qaHistory = db.answerMemory(body.profileId || db.resolveProfileId(job?.source), 16, { question: body.question });
    // Graceful: if AI is unavailable, return no answer (the executor parks the question
    // for the user) instead of a 500 — keeps the run clean on Dad's no-AI machine.
    try {
      const r = await provider.run({
        ...prompts.answerQuestion({
          question: body.question, fieldType: body.fieldType, options: body.options,
          job, profile, qaHistory, resumeText: resume?.textContent || '',
        }),
        // Deterministic floor (P4): if every provider is down/weak, the no-model rules
        // still ground location/education/years/relocation/… so the run keeps applying.
        deterministic: { question: body.question, options: body.options, profile, resume: resume?.textContent || '' },
      });
      // peerProvider: which model actually produced this when the answer came over the AI relay.
      // Without it a relayed answer is indistinguishable from a local one in the logs.
      return sendJson(res, 200, { ok: true, result: r.json, provider: r.provider, ...(r.peerProvider ? { peerProvider: r.peerProvider } : {}) });
    } catch (e) {
      return sendJson(res, 200, { ok: true, result: null, aiUnavailable: true, reason: String(e?.message || e) });
    }
  }

  // AI RESCUE: the executor calls this when a step BREAKS (no advance control, stuck, a required
  // field it couldn't detect/answer). We inject the candidate profile + resume + learned memory and
  // ask the configured provider (Claude/OpenAI CLI subscription or key, or local) for the exact next
  // UI actions. Graceful: AI down → { result:null, aiUnavailable } so the executor parks cleanly.
  if (req.method === 'POST' && pathname === '/ai/apply-rescue') {
    const body = await readJson(req);
    const ps = body.pageState || {};
    const job = body.jobId ? db.getJob(body.jobId) : (body.job || {});
    const profile = db.profileForSource(job?.source);
    const resume = db.defaultDocument('resume');
    const qaHistory = db.answerMemory(body.profileId || db.resolveProfileId(job?.source), 16);
    try {
      const r = await provider.run(prompts.applyRescue({
        url: ps.url, routeState: ps.routeState, failureReason: ps.failureReason,
        fields: ps.fields, buttons: ps.buttons, pageText: ps.pageText,
        job, profile, qaHistory, resumeText: resume?.textContent || '',
      }));
      return sendJson(res, 200, { ok: true, result: r.json, provider: r.provider });
    } catch (e) {
      return sendJson(res, 200, { ok: true, result: null, aiUnavailable: true, reason: String(e?.message || e) });
    }
  }
  if (req.method === 'POST' && pathname === '/ai/classify-email') {
    const body = await readJson(req);
    const r = await provider.run(prompts.classifyEmail(body));
    return sendJson(res, 200, { ok: true, result: r.json, provider: r.provider });
  }
  if (req.method === 'POST' && pathname === '/ai/summarize') {
    const ctx = await aiFeature(); if (!ctx) return;
    const r = await provider.run(prompts.summarizeJob(ctx));
    return sendJson(res, 200, { ok: true, text: r.text, provider: r.provider });
  }
  if (req.method === 'POST' && pathname === '/ai/follow-up') {
    const ctx = await aiFeature(); if (!ctx) return;
    const daysSince = ctx.job.submittedAt
      ? Math.round((Date.now() - new Date(ctx.job.submittedAt).getTime()) / 86400000) : null;
    const r = await provider.run(prompts.followUp({ ...ctx, daysSince }));
    return sendJson(res, 200, { ok: true, text: r.text, provider: r.provider });
  }
  if (req.method === 'POST' && pathname === '/ai/resume-parse') {
    const body = await readJson(req);
    const doc = body.documentId ? db.getDocument(body.documentId, { withText: true }) : db.defaultDocument('resume');
    if (!doc?.textContent) return sendJson(res, 400, { ok: false, error: 'no extractable text in that document' });
    // GRACEFUL DEGRADATION: deterministic extraction (contacts/links/name) ALWAYS runs,
    // so resume import works even with no AI at all (Dad's case). AI refines it when
    // available; if every provider fails we return the deterministic fields + a flag.
    const det = deterministicResumeFields(doc.textContent);
    let aiJson = null, prov = 'deterministic', aiUnavailable = false;
    try { const r = await provider.run(prompts.resumeParse({ resumeText: doc.textContent })); aiJson = r.json; prov = r.provider; }
    catch (e) { aiUnavailable = true; log.warn && log.warn('resume-parse AI unavailable, deterministic-only:', e?.message || e); }
    const result = { ...(aiJson || {}) };
    for (const [k, val] of Object.entries(det)) if (!result[k]) result[k] = val;
    return sendJson(res, 200, { ok: true, result, provider: prov, aiUnavailable });
  }
  if (req.method === 'POST' && pathname === '/ai/validate-capture') {
    const ctx = await aiFeature(); if (!ctx) return;
    const r = await provider.run(prompts.validateCapture(ctx));
    return sendJson(res, 200, { ok: true, result: r.json, provider: r.provider });
  }

  // ---- gmail ----
  if (pathname === '/gmail/status' && req.method === 'GET') {
    const gmail = require('./gmail');
    return sendJson(res, 200, { ok: true, ...gmail.status() });
  }
  if (pathname === '/gmail/auth-url' && req.method === 'POST') {
    const gmail = require('./gmail');
    const r = await gmail.startAuth();
    return sendJson(res, r.ok ? 200 : 400, r);
  }
  if (pathname === '/gmail/sync' && req.method === 'POST') {
    const gmail = require('./gmail');
    const r = await gmail.syncNow();
    if (r.updated) broadcast('jobs.updated', { action: 'gmail-sync' });
    return sendJson(res, 200, { ok: true, ...r });
  }

  // ---- email integration (multi-provider IMAP + App Password) ----
  if (pathname === '/email/accounts' && req.method === 'GET') {
    const email = require('./email');
    return sendJson(res, 200, { ok: true, accounts: email.listAccounts().map(email.publicAccount), presets: email.presetsPublic(), stats: db.emailStats(), syncing: email.isSyncing() });
  }
  if (pathname === '/email/accounts' && req.method === 'POST') {
    const email = require('./email');
    const b = await readJson(req);
    if (!b.email || !b.password) return sendJson(res, 400, { ok: false, error: 'email and App Password are required' });
    const acct = email.addAccount(b);
    broadcast('settings.updated', {});
    return sendJson(res, 200, { ok: true, account: email.publicAccount(acct) });
  }
  if (pathname === '/email/accounts/test' && req.method === 'POST') {
    const email = require('./email');
    const b = await readJson(req);
    const acct = b.id ? email.getAccount(b.id) : b;     // test stored creds OR the just-typed ones
    if (!acct || !acct.email || !acct.password) return sendJson(res, 400, { ok: false, error: 'email + App Password required to test' });
    return sendJson(res, 200, await email.testConnection(acct));
  }
  if (pathname === '/email/sync' && req.method === 'POST') {
    const email = require('./email');
    const b = await readJson(req);
    const r = await email.syncAll({ accountId: b.accountId });
    broadcast('jobs.updated', { action: 'email-sync' });
    broadcast('emails.updated', {});
    return sendJson(res, 200, r);
  }
  // Re-run classification + matching over the already-stored inbox (one-shot after an upgrade).
  // EMAIL TRIAGE — "did we actually look at every email?"
  //
  // GET returns the coverage numbers; POST runs the sweep. The rules pass always runs and always
  // reaches every unreviewed email, so coverage cannot be held hostage by the AI provider being
  // down. Pass ai=0 to skip the model entirely (free, offline).
  // WATCHLIST — companies where Pierre has a relationship. Read the alerts, or manage the entries.
  // No apply route on purpose: a watch raises a flag so he can write to a named person, which is
  // the entire reason it is worth more than another cold application.
  if (pathname === '/watchlist' && req.method === 'GET') {
    const s = db.getSettings().autoApply || {};
    return sendJson(res, 200, {
      ok: true,
      entries: Array.isArray(s.watchlist) ? s.watchlist : [],
      alerts: db.kvGet('watchlistAlerts') || [],
    });
  }
  if (pathname === '/watchlist/alerts/clear' && req.method === 'POST') {
    db.kvSet('watchlistAlerts', []);
    return sendJson(res, 200, { ok: true, alerts: [] });
  }
  if (pathname === '/emails/triage' && req.method === 'GET') {
    const selfAddresses = db.selfEmailAddresses();
    return sendJson(res, 200, {
      ok: true,
      ...db.triageCoverage(),
      selfAddresses,
      // High-value verdicts with no application behind them — a rejection or interview the matcher
      // could not tie to a job. These are the ones worth a human's attention, so they ride along
      // with the coverage numbers rather than hiding behind a separate call nobody makes.
      orphans: db.triageOrphans({ limit: 50, selfAddresses }),
    });
  }
  if (pathname === '/emails/triage/run' && req.method === 'POST') {
    const body = await readJson(req).catch(() => ({}));
    const withAi = body.ai !== false && body.ai !== 0;
    const result = await emailSweep.sweep({
      withAi,
      ruleLimit: Math.max(1, Math.min(20000, Number(body.ruleLimit) || 5000)),
      aiLimit: Math.max(0, Math.min(500, Number(body.aiLimit) || 60)),
    });
    broadcast('emails.updated', { triage: result.coverage });
    return sendJson(res, 200, { ok: true, ...result });
  }
  if (pathname === '/emails/reprocess' && req.method === 'POST') {
    const email = require('./email');
    const r = email.reprocessStored();
    broadcast('emails.updated', {});
    broadcast('jobs.updated', { action: 'email-reprocess' });
    return sendJson(res, 200, { ok: true, ...r });
  }
  const emAcct = pathname.match(/^\/email\/accounts\/([^/]+?)(\/enable)?$/);
  if (emAcct && pathname !== '/email/accounts/test') {
    const email = require('./email');
    if (req.method === 'DELETE') { email.removeAccount(emAcct[1]); broadcast('settings.updated', {}); return sendJson(res, 200, { ok: true }); }
    if (req.method === 'POST' && emAcct[2]) { const b = await readJson(req); email.setEnabled(emAcct[1], b.enabled); return sendJson(res, 200, { ok: true }); }
  }
  if (pathname === '/emails' && req.method === 'GET') {
    const jobId = parsed.searchParams.get('jobId');
    if (jobId) return sendJson(res, 200, { ok: true, matched: db.emailsForJob(jobId), suggested: db.emailSuggestionsForJob(jobId) });
    return sendJson(res, 200, { ok: true, emails: db.listEmails({ q: parsed.searchParams.get('q') || '', unmatchedOnly: parsed.searchParams.get('unmatched') === '1' }) });
  }
  if (pathname === '/emails/match' && req.method === 'POST') {
    const b = await readJson(req);
    const r = db.setEmailMatch(b.emailId, { jobId: b.jobId || null, source: b.source, confidence: b.confidence });
    broadcast('emails.updated', {});
    return sendJson(res, r ? 200 : 404, { ok: !!r, email: r });
  }
  // The confirm-this-link inbox (P6): 'suggested' emails with a candidate job, for one-click
  // confirm/dismiss. Confirming heals the link AND trains the matcher AND releases the reward.
  if (pathname === '/emails/needs-confirm' && req.method === 'GET') {
    const pid = parsed.searchParams.get('profileId') || null;
    return sendJson(res, 200, { ok: true, items: db.emailsNeedingConfirm(pid) });
  }
  if (pathname === '/emails/confirm' && req.method === 'POST') {
    const b = await readJson(req);
    const r = db.confirmEmailLink(b.emailId, { jobId: b.jobId || null, confirm: b.confirm === true });
    broadcast('emails.updated', {});
    if (r.ok) broadcast('jobs.updated', { action: 'email-confirm' });
    return sendJson(res, r.ok ? 200 : 400, r);
  }

  // ---- data ----
  if (req.method === 'GET' && pathname === '/export') {
    const data = db.exportAll();
    if (data.settings) stripSettingSecrets(data.settings);   // never export API keys / OAuth secret
    return sendJson(res, 200, { ok: true, data });
  }
  if (req.method === 'POST' && pathname === '/wipe') {
    const body = await readJson(req);
    if (body.confirm !== true) return sendJson(res, 400, { ok: false, error: 'confirm:true required' });
    const r = db.wipeAllData();
    broadcast('jobs.updated', { action: 'wipe' });
    broadcast('emails.updated', {});
    broadcast('settings.updated', {});
    return sendJson(res, 200, { ok: true, ...r });
  }
  if (req.method === 'POST' && pathname === '/import') {
    const body = await readJson(req);
    const r = db.importAll(body.data || body);
    broadcast('jobs.updated', { action: 'import' });
    return sendJson(res, 200, { ok: true, ...r });
  }
  // Bulk-import scraped pre-existing applications (LinkedIn/Indeed "applied jobs").
  if (req.method === 'POST' && pathname === '/import/applications') {
    const body = await readJson(req);
    const r = db.bulkImportApplications(body.jobs || body.items || [], { source: body.source });
    broadcast('jobs.updated', { action: 'import' });
    return sendJson(res, 200, { ok: true, ...r });
  }
  // Ask the extension to forget every host in its bot-challenge breaker. Use when a host is known to
  // be serving normally again and the persisted wall-count is stale - the count escalates 20m → 40m
  // → 80m → 160m → 320m → 6h, and on a single-host queue that is the difference between a working
  // night and a silent one.
  if (req.method === 'POST' && pathname === '/ext/clear-breaker') {
    if (extLink.clearBreakerToken) {
      return sendJson(res, 200, { ok: true, already: true, token: extLink.clearBreakerToken });
    }
    extLink.clearBreakerToken = `cb_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    extLink.clearBreakerArmedAt = Date.now();
    log.info(`ext clear-breaker armed (token ${extLink.clearBreakerToken})`);
    return sendJson(res, 200, { ok: true, token: extLink.clearBreakerToken });
  }
  if (req.method === 'POST' && pathname === '/ext/clear-breaker-ack') {
    const body = await readJson(req);
    const token = String(body.token || '');
    if (!token || token !== extLink.clearBreakerToken) return sendJson(res, 409, { ok: false, error: 'stale or unknown token' });
    extLink.clearBreakerToken = '';
    extLink.clearBreakerArmedAt = 0;
    log.info(`ext clear-breaker ack: cleared ${Number(body.cleared) || 0} host(s) — ${String(body.detail || '').slice(0, 160)}`);
    return sendJson(res, 200, { ok: true, cleared: Number(body.cleared) || 0 });
  }
  if (req.method === 'POST' && pathname === '/backup') {
    const dest = db.backupNow('manual-' + new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19));
    return sendJson(res, dest ? 200 : 500, { ok: !!dest, path: dest });
  }

  return sendJson(res, 404, { ok: false, error: 'not found' });
}

// ============================================================
// Lifecycle
// ============================================================
function startServer(port, options) {
  opts = options;
  localsetup.setEmitter((st) => broadcast('ai.local', st));   // stream setup progress to the dashboard
  return new Promise((resolve, reject) => {
    server = http.createServer(async (req, res) => {
      // DNS-rebinding guard (private-range hosts allowed only when LAN remote access is ON)
      if (!hostAllowed(req.headers.host || '')) {
        return sendJson(res, 403, { ok: false, error: 'bad host' });
      }
      // CORS: token is the access control; echo origin so extension pages can read.
      const origin = req.headers.origin;
      if (origin) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
      }
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-JAT-Token, X-JAT-AI-Hop, X-JAT-AI-Origin');
      if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

      // AI RELAY LOOP GUARD — before any work, and before auth, because a loop is a loop
      // regardless of whether the token is right. The relay POSTs to an endpoint that itself runs
      // the provider chain, so a node addressed at itself (or two nodes addressed at each other)
      // would bounce a prompt until something gave out. Two independent brakes:
      //   • the request carries OUR node id  → it left this machine and came back
      //   • the hop count is past the maximum → someone is building a relay chain
      // 508 Loop Detected is the honest status; remote.js maps it to REMOTE_LOOP and falls through
      // to the next provider, so the caller degrades instead of hanging.
      const selfLoop = remoteAi.isSelfOrigin(req.headers);
      if (selfLoop || remoteAi.hopExceeded(req.headers)) {
        const why = selfLoop
          ? 'AI relay loop: this request originated from this node'
          : `AI relay loop: hop count past the maximum of ${remoteAi.MAX_HOPS} — relays may not be chained`;
        log.warn(why, '— refused from', req.socket.remoteAddress || '?');
        return sendJson(res, 508, { ok: false, code: 'AI_LOOP', error: why });
      }

      const parsed = new URL(req.url, `http://${req.headers.host}`);
      try {
        // Everything downstream runs inside the relay context, so provider.buildAttempts can see
        // "this call is already a relay" without threading a flag through every AI endpoint.
        await remoteAi.withInbound(req.headers, () => handle(req, res, parsed));
      } catch (e) {
        // User-facing conditions surface their real message; only unexpected throws hide behind
        // 'internal error'. AI_DISABLED is the Dad's-laptop master switch; the others are the
        // provider chain's honest "nothing configured / still setting up" states.
        const SURFACED = new Set(['AI_DISABLED', 'NO_PROVIDER', 'AI_SETTING_UP']);
        const status = e.status || (SURFACED.has(e.code) ? 400 : 500);
        log.error(req.method, parsed.pathname, e);
        if (!res.headersSent) {
          sendJson(res, status, { ok: false, code: e.code, error: status === 500 ? 'internal error' : String(e.message || e) });
        }
      }
    });
    server.on('error', reject);
    // Bind loopback-only unless the user opted into LAN remote access (Settings ▸ Remote access).
    // Every data route is token-gated either way; remote just widens WHO can reach the listener.
    let host = '127.0.0.1';
    try { if (db.getSettings().server.remoteAccess) host = '0.0.0.0'; } catch {}
    server.listen(port, host, () => {
      // The relay's self-URL brake compares against the port we ACTUALLY bound, which can differ
      // from the configured one; without this, a peer address of http://127.0.0.1:<real port>
      // would not be recognised as ourselves.
      try { remoteAi.setSelfPort(server.address()?.port || port); } catch {}
      log.info(`listening on ${host}:${port}${host === '0.0.0.0' ? ' (LAN remote access ENABLED)' : ''}`);
      resolve(server);
    });
  });
}

function stopServer() {
  for (const c of sseClients) { try { c.end(); } catch {} }
  sseClients.clear();
  if (server) { try { server.close(); } catch {} server = null; }
}

// registrableDomainOf is exported for the tests. skip-walled-hosts kept a byte-for-byte copy of it
// AND its own copy of the multi-part TLD set, so neither could ever disagree with this file.
module.exports = { startServer, stopServer, broadcast, getToken, rescanAllFolders, startFolderWatchers, ingestDiscoveredJobs, jobFit, easyApplyIngestEligible, queueNext, hostAllowed, registrableDomainOf, levelPreference };

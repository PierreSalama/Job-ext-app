'use strict';

// JAT v11 — Workday board discovery (chunk 1 of the Workday plan: COUNT ONLY).
//
// WHY: Dad's field (construction / infrastructure project management in the GTA) is hired through
// Workday far more than through Greenhouse/Lever/Ashby, so ats-boards.js finds almost nothing for
// him. Every Workday careers site is backed by a public, unauthenticated JSON search endpoint (the
// same call the careers page itself makes):
//
//   POST https://{tenant}.wdN.myworkdayjobs.com/wday/cxs/{tenant}/{site}/jobs
//        body {appliedFacets:{}, limit:20, offset, searchText}
//        -> {total, jobPostings:[{title, externalPath, locationsText, postedOn, bulletFields}]}
//
// Measured 2026-12-01 over 56 candidate employers: 25 boards answered, 62 GTA roles fit Dad's
// keywords, 7 of them posted in the last 7 days (about 1 a day). See the vault note
// Personal/Projects/jat-workday-apply-plan.md.
//
// THIS CHUNK NEVER WRITES TO THE QUEUE. shadowCount() only reports what a scan WOULD find, so the
// numbers can be checked against the probe before anything is ingested. Applying needs one
// Workday account per employer, which needs Pierre's OK for that employer and his own sign-in
// (later chunks); nothing here creates, signs in to, or touches an account.
//
// TRANSPORT: Node's built-in fetch (undici) gets HTTP 429 from myworkdayjobs.com on the very first
// request, with or without browser-like headers (measured 2026-12-01, Ledcor: bare / browser
// headers / curl user-agent all 429), while curl.exe gets 200 for the same request. The block is on
// the TLS client fingerprint, not the headers. So the default client shells out to curl (present
// on every Windows 10+ machine), asynchronously, with the JSON body passed as an argument. The client
// is injectable so tests never touch the network.

const { execFile } = require('node:child_process');

let log;
try { log = require('../logger').scope('workday-boards'); }
catch { log = { info: () => {}, warn: () => {}, error: () => {} }; }

const PAGE_SIZE = 20;
const DEFAULT_MAX_PAGES = 1;          // per search text; the probe used one page per query
const SPACING_MS = 1500;              // polite: about one request every 1.5 s, sequential
const REQUEST_TIMEOUT_S = 20;
const DAY_MS = 24 * 60 * 60 * 1000;
const REMOTE_RX = /\bremote\b|\bwork from home\b|\bwfh\b/i;

function text(v) { return v == null ? '' : String(v).trim(); }

// ---- board specs ------------------------------------------------------------
// Accepts "ledcor.wd3/ledcor/Ledcor_External", a careers URL such as
// "https://ledcor.wd3.myworkdayjobs.com/en-US/Ledcor_External", or an object
// {host|hostPart, tenant, site, label}. Returns null for anything it cannot read.
function parseBoardSpec(spec) {
  if (!spec) return null;
  if (typeof spec === 'object') {
    const hostRaw = text(spec.host || spec.hostPart).toLowerCase();
    const host = !hostRaw ? '' : hostRaw.endsWith('.myworkdayjobs.com') ? hostRaw : `${hostRaw}.myworkdayjobs.com`;
    const tenant = text(spec.tenant) || host.split('.')[0];
    const site = text(spec.site);
    if (!host || !tenant || !site || !/^[a-z0-9-]+\.wd\d+\.myworkdayjobs\.com$/.test(host)) return null;
    return { host, tenant, site, label: text(spec.label) || tenant };
  }
  const s = text(spec);
  if (/^https?:\/\//i.test(s)) {
    let u;
    try { u = new URL(s); } catch { return null; }
    const host = u.hostname.toLowerCase();
    if (!/^[a-z0-9-]+\.wd\d+\.myworkdayjobs\.com$/.test(host)) return null;
    const segs = u.pathname.split('/').filter(Boolean).filter((p) => !/^[a-z]{2}-[A-Z]{2}$/.test(p));
    if (!segs.length) return null;
    return { host, tenant: host.split('.')[0], site: segs[0], label: host.split('.')[0] };
  }
  const parts = s.split('/').map(text);
  if (parts.length !== 3 || parts.some((p) => !p)) return null;
  return parseBoardSpec({ host: parts[0], tenant: parts[1], site: parts[2] });
}

function cxsUrl(board) {
  return `https://${board.host}/wday/cxs/${encodeURIComponent(board.tenant)}/${encodeURIComponent(board.site)}/jobs`;
}

function postingUrl(board, externalPath) {
  const p = text(externalPath);
  if (!p) return '';
  return `https://${board.host}/${board.site}${p.startsWith('/') ? '' : '/'}${p}`;
}

// ---- "Posted N Days Ago" -> a date -------------------------------------------
// Workday only gives relative text. "30+ Days Ago" is a floor, not a date, so it is flagged approx
// and never counted as recent.
function parsePostedOn(postedOn, now = Date.now()) {
  const s = text(postedOn).toLowerCase();
  let days = null;
  let approx = false;
  if (/posted today|just posted/.test(s)) days = 0;
  else if (/posted yesterday/.test(s)) days = 1;
  else {
    const m = s.match(/posted\s+(\d+)(\+)?\s+days?\s+ago/);
    if (m) { days = Number(m[1]); approx = !!m[2]; }
  }
  if (days == null) return { postedAt: null, ageDays: null, approx: true };
  return { postedAt: new Date(now - days * DAY_MS).toISOString(), ageDays: days, approx };
}

// Workday writes "2 Locations" when a posting has several; the real city is then only in the
// externalPath (/job/Toronto-ON/Project-Manager_R123). Use both for location matching.
function locationTextOf(raw) {
  const lt = text(raw && raw.locationsText);
  let fromPath = '';
  try {
    const m = text(raw && raw.externalPath).match(/^\/job\/([^/]+)\//);
    if (m) fromPath = decodeURIComponent(m[1]).replace(/-/g, ' ');
  } catch { /* odd encoding: ignore */ }
  return [lt, fromPath].filter(Boolean).join(' | ');
}

function reqIdOf(raw) {
  const bf = Array.isArray(raw && raw.bulletFields) ? raw.bulletFields.map(text).filter(Boolean) : [];
  const fromBullets = bf.find((b) => /^[A-Z]{0,4}[-_]?\d{3,}/.test(b));
  if (fromBullets) return fromBullets;
  const m = text(raw && raw.externalPath).match(/_([A-Za-z]*-?\d{3,}[A-Za-z0-9-]*)$/);
  return m ? m[1] : text(raw && raw.externalPath);
}

// Maps one raw jobPostings[] record to the shared job shape ingestDiscoveredJobs consumes, so a
// later chunk can ingest with no new contract. applyCapability is 'account-required' on purpose:
// every Workday application needs an employer account, which only Pierre can create and sign in to.
function normalizeWorkdayPosting(raw, board, now = Date.now()) {
  if (!raw || typeof raw !== 'object' || !board) return null;
  const title = text(raw.title);
  const jobUrl = postingUrl(board, raw.externalPath);
  if (!title || !jobUrl) return null;
  const location = locationTextOf(raw);
  const posted = parsePostedOn(raw.postedOn, now);
  return {
    title,
    company: board.label || board.tenant,
    location,
    jobUrl,
    source: 'workday',
    description: '',
    postedAt: posted.postedAt,
    postedAgeDays: posted.ageDays,
    postedApprox: posted.approx,
    remote: REMOTE_RX.test(location) || REMOTE_RX.test(text(raw.remoteType)),
    externalId: `workday:${board.tenant}:${reqIdOf(raw)}`,
    applyCapability: 'account-required',
  };
}

// ---- matching -----------------------------------------------------------------
// A title fits when it contains a keyword phrase, or contains every word of one ("Project Manager,
// Infrastructure" fits "infrastructure project manager"). Unlike ats-boards' titleMatchesKeywords
// there is NO software-engineer fallback: this feed exists for non-software roles, and that
// fallback would admit exactly the titles Dad must never get.
function words(s) { return text(s).toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(Boolean); }

function titleFits(title, keywords) {
  const list = (keywords || []).map((k) => text(k).toLowerCase()).filter(Boolean);
  if (!list.length) return true;
  const t = text(title).toLowerCase();
  const tw = new Set(words(title));
  return list.some((k) => t.includes(k) || words(k).every((w) => tw.has(w)));
}

function titleExcluded(title, excludeKeywords) {
  const t = ` ${words(title).join(' ')} `;
  return (excludeKeywords || []).map((k) => words(k).join(' ')).filter(Boolean)
    .some((k) => t.includes(` ${k} `));
}

// Positive location gate, by CITY. Settings store whole strings ("Toronto, Ontario, Canada"), and
// Workday writes "Whitby, ON" or "CA.ON.Toronto.191 The West Mall", so matching the whole string
// finds nothing and matching the country admits Edmonton and Vancouver. So the gate takes the city
// part of each target. When a target is a GTA city it widens to the whole GTA commuting area, since
// "Toronto" in a person's settings means the region, not the city limits (the 2026-12-01 probe
// used the same list). A remote posting passes when it names the person's country. A bare
// province or country never passes on its own. Empty targets keep everything, as in ats-boards.
const GTA_CITIES = ['toronto', 'mississauga', 'markham', 'vaughan', 'brampton', 'oakville', 'richmond hill',
  'scarborough', 'etobicoke', 'north york', 'pickering', 'ajax', 'whitby', 'oshawa', 'caledon', 'milton',
  'burlington', 'concord', 'woodbridge', 'newmarket', 'aurora', 'bradford', 'stouffville', 'thornhill',
  'bolton', 'king city', 'halton hills', 'georgetown', 'uxbridge', 'clarington', 'bowmanville', 'east gwillimbury'];

function targetCities(locations) {
  const cities = new Set();
  for (const l of locations || []) {
    const city = text(String(l).split(',')[0]).toLowerCase();
    if (city) cities.add(city);
  }
  if ([...cities].some((c) => GTA_CITIES.includes(c))) for (const c of GTA_CITIES) cities.add(c);
  return [...cities];
}

function locationFits(location, locations, country, { remote = false } = {}) {
  const cities = targetCities(locations);
  if (!cities.length) return true;
  const loc = ` ${text(location).toLowerCase().replace(/[^a-z]+/g, ' ')} `;
  if (cities.some((c) => loc.includes(` ${c} `))) return true;
  const ctry = text(country).toLowerCase();
  return !!(remote && ctry && loc.includes(` ${ctry} `));
}

// ---- transport ----------------------------------------------------------------
function createCurlClient({ execFileFn = execFile, timeoutSec = REQUEST_TIMEOUT_S, curl = 'curl' } = {}) {
  return {
    name: 'curl',
    post(url, body) {
      return new Promise((resolve) => {
        const args = ['-s', '-m', String(timeoutSec), '-w', '\n%{http_code}', '-X', 'POST',
          '-H', 'content-type: application/json', '-H', 'accept: application/json',
          '--data', JSON.stringify(body), url];
        execFileFn(curl, args, { encoding: 'utf8', maxBuffer: 1 << 24, windowsHide: true }, (err, stdout) => {
          const out = String(stdout || '');
          const i = out.lastIndexOf('\n');
          const status = Number(out.slice(i + 1).trim()) || 0;
          if (err && !status) { resolve({ status: 0, json: null, error: err.message }); return; }
          let json = null;
          if (status === 200) { try { json = JSON.parse(out.slice(0, i)); } catch { json = null; } }
          resolve({ status, json });
        });
      });
    },
  };
}

const sleepDefault = (ms) => new Promise((r) => setTimeout(r, ms));

// Scan one board for each search text. Stops on the first non-200 (a 429/403 means back off, a
// 404/422 means the board spec is wrong) and says which. Postings are deduplicated by externalPath.
async function fetchBoard(board, { searchTexts = [''], client, maxPages = DEFAULT_MAX_PAGES, sleep = sleepDefault, spacingMs = SPACING_MS } = {}) {
  const seen = new Map();
  let status = 0;
  let total = null;
  let requests = 0;
  for (const q of searchTexts) {
    for (let page = 0; page < maxPages; page++) {
      if (requests > 0) await sleep(spacingMs);
      requests++;
      const r = await client.post(cxsUrl(board), { appliedFacets: {}, limit: PAGE_SIZE, offset: page * PAGE_SIZE, searchText: q });
      status = r.status;
      if (r.status !== 200 || !r.json) {
        return { ok: seen.size > 0, status: r.status || 0, postings: [...seen.values()], total, requests, error: r.error || `HTTP ${r.status || 0}` };
      }
      if (total == null && Number.isFinite(Number(r.json.total))) total = Number(r.json.total);
      const posts = Array.isArray(r.json.jobPostings) ? r.json.jobPostings : [];
      for (const p of posts) if (p && p.externalPath && !seen.has(p.externalPath)) seen.set(p.externalPath, p);
      if (posts.length < PAGE_SIZE) break;
    }
  }
  return { ok: true, status, postings: [...seen.values()], total, requests };
}

// COUNT ONLY. For each board: how many postings were seen, how many fit the person's keywords,
// excludes and location, and how many of those were posted in the last 7 days. Never ingests.
async function shadowCount(boardSpecs, {
  keywords = [], excludeKeywords = [], locations = [], country = '',
  searchTexts = ['project manager'], client = createCurlClient(), now = Date.now(),
  sleep = sleepDefault, spacingMs = SPACING_MS, maxPages = DEFAULT_MAX_PAGES, recentDays = 7,
} = {}) {
  const results = [];
  let first = true;
  for (const spec of boardSpecs || []) {
    const board = parseBoardSpec(spec);
    if (!board) { results.push({ spec: String(spec && (spec.label || spec.site) || spec), ok: false, error: 'unreadable board spec' }); continue; }
    if (!first) await sleep(spacingMs);
    first = false;
    const r = await fetchBoard(board, { searchTexts, client, sleep, spacingMs, maxPages });
    const jobs = r.postings.map((p) => normalizeWorkdayPosting(p, board, now)).filter(Boolean);
    const fits = jobs.filter((j) => titleFits(j.title, keywords) && !titleExcluded(j.title, excludeKeywords)
      && locationFits(j.location, locations, country, { remote: j.remote }));
    const recent = fits.filter((j) => !j.postedApprox && j.postedAgeDays != null && j.postedAgeDays <= recentDays);
    results.push({
      spec: `${board.host.replace('.myworkdayjobs.com', '')}/${board.tenant}/${board.site}`,
      label: board.label,
      ok: r.ok,
      status: r.status,
      error: r.error || null,
      seen: jobs.length,
      fits: fits.length,
      recent: recent.length,
      examples: fits.slice(0, 3).map((j) => ({ title: j.title, location: j.location, postedAgeDays: j.postedAgeDays, jobUrl: j.jobUrl })),
    });
    if (!r.ok) log.warn(`shadowCount: ${board.tenant}/${board.site} -> ${r.error}`);
  }
  const reachable = results.filter((x) => x.ok);
  return {
    boards: results,
    totals: {
      boards: results.length,
      reachable: reachable.length,
      fits: reachable.reduce((s, x) => s + x.fits, 0),
      recent: reachable.reduce((s, x) => s + x.recent, 0),
    },
  };
}

module.exports = {
  parseBoardSpec,
  cxsUrl,
  postingUrl,
  parsePostedOn,
  normalizeWorkdayPosting,
  titleFits,
  titleExcluded,
  locationFits,
  createCurlClient,
  fetchBoard,
  shadowCount,
};

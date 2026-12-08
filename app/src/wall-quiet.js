'use strict';
// WALL QUIET (8 Dec 2026). Measured on Pierre's Server-PC, 7 Dec 00:18 - 8 Dec 08:25: about 45 Indeed bot checks
// in 33 hours against only 9 Indeed applications. Most checks were not raised by applications at all: while Indeed
// was already walled, JAT kept loading Indeed pages - browser search fallbacks (5 failed overnight), a walled window
// closed and a fresh Indeed page opened 3 s later (6 times), and JobSpy kept spending the Indeed search budget
// (30/30 by 23:00). Every load of a walled site re-serves the check and keeps the site suspicious of this Chrome.
//
// So once BotView reports a check on a site, that site goes QUIET for autoApply.wallQuietMinutes (default 90): no
// application is handed out for it, no browser search opens on it, and no JobSpy search hits it. The page that is
// already walled stays with Pierre (the executor's humanCheckHoldSeconds). A lift (a person ticked the check) ends
// the quiet at once. When the quiet runs out, the next normal run is the one probe; if it is walled again, BotView
// reports it and the quiet starts over. Nothing here touches the check itself.
//
// Pure functions only: db.js keeps the state (kv 'wallsUp'), server.js and discovery/index.js ask.

const DEFAULT_QUIET_MINUTES = 90;

function familyOf(platformOrHost) {
  const raw = String(platformOrHost || '').trim().toLowerCase();
  if (!raw) return null;
  // A bare platform name ('indeed', 'linkedin') maps to its .com family, the same key wallHostFamily() gives a URL.
  if (/^[a-z0-9_-]+$/.test(raw)) return `${raw.replace(/_/g, '')}.com`;
  const h = raw.replace(/^https?:\/\//, '').split(/[/?#:]/)[0].replace(/^www\./, '');
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(h)) return null;
  const parts = h.split('.');
  return parts.length >= 3 && /^(co|com|org|net|gov|ac)$/.test(parts[parts.length - 2]) && parts[parts.length - 1].length === 2
    ? parts.slice(-3).join('.') : parts.slice(-2).join('.');
}

function quietMinutesFrom(aa) {
  const v = aa && aa.wallQuietMinutes;
  if (v === undefined || v === null || v === '') return DEFAULT_QUIET_MINUTES;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.min(24 * 60, n) : DEFAULT_QUIET_MINUTES;
}

function noteWallUp(map, fam, iso) {
  const m = { ...(map && typeof map === 'object' ? map : {}) };
  if (!fam) return m;
  const prev = m[fam] || {};
  m[fam] = { since: prev.since || iso, lastUpAt: iso, ups: (Number(prev.ups) || 0) + 1 };
  return m;
}

function noteWallLift(map, fam) {
  const m = { ...(map && typeof map === 'object' ? map : {}) };
  if (fam) delete m[fam];
  return m;
}

// { quiet, host, since, until, retryAfterMs } for a platform name, a host or a job URL.
function quietFor(map, platformOrHost, { nowMs = Date.now(), quietMinutes = DEFAULT_QUIET_MINUTES } = {}) {
  const host = familyOf(platformOrHost);
  const none = { quiet: false, host };
  if (!host || !(quietMinutes > 0)) return none;
  const e = map && map[host];
  if (!e || !e.lastUpAt) return none;
  const last = Date.parse(e.lastUpAt);
  if (!Number.isFinite(last)) return none;
  const until = last + quietMinutes * 60e3;
  if (until <= nowMs) return none;
  return { quiet: true, host, since: e.since || e.lastUpAt, until: new Date(until).toISOString(), retryAfterMs: until - nowMs };
}

// The browser search lane for a platform can be switched off per node: safety.platforms.<p>.browserSearch === false.
// Read from the raw table (safety.platformConfig only carries the numeric budget keys).
function browserSearchAllowed(safety, platform) {
  const t = (safety && safety.platforms) || {};
  const cfg = t[String(platform || '').toLowerCase()];
  return !(cfg && cfg.browserSearch === false);
}

// No burst after a lift on these site families: autoApply.noBurstHosts, default ['indeed.com']. On 8 Dec the burst
// after Pierre's 08:22 lift put two Indeed applications out within two seconds and the check was back 3 minutes later.
function burstAllowed(aa, fam) {
  const list = Array.isArray(aa && aa.noBurstHosts) ? aa.noBurstHosts : ['indeed.com'];
  return !list.map((x) => familyOf(x)).includes(familyOf(fam));
}

// CLAIMS COUNT AS TOUCHES (8 Dec 2026). An application is charged to the platform budget when its tab reports
// 'running', seconds after /queue/next handed it out. Two hand-outs inside that window both passed the governor:
// on 8 Dec two Indeed jobs were claimed at 13:23:12.9 and 13:23:14.2 and both charged at 13:23:25, against
// appliesPerHour 2 and a 30-minute minApplyGap. Hand-outs not yet charged now count against the floor gap and the
// hourly/daily budget at hand-out time.
function withClaimsInFlight({ counts, lastTouchAt, lastApplyAt, inflight }) {
  const n = Math.max(0, Number(inflight && inflight.count) || 0);
  const at = inflight && inflight.lastAt ? Date.parse(inflight.lastAt) : 0;
  if (!n) return { counts, lastTouchAt, lastApplyAt };
  const c = JSON.parse(JSON.stringify(counts || {}));
  c.apply = c.apply || { day: 0, hour: 0 };
  c.apply.day = (Number(c.apply.day) || 0) + n;
  c.apply.hour = (Number(c.apply.hour) || 0) + n;
  const t = Number.isFinite(at) && at > 0 ? at : Date.now();
  // The FLOOR clock (any touch) and the budget counts take the claim; the adaptive PACE clock (real applications)
  // does not, so a pace of a second or less never refuses a parallel hand-out the floor allows.
  return { counts: c, lastTouchAt: Math.max(Number(lastTouchAt) || 0, t), lastApplyAt };
}

module.exports = {
  DEFAULT_QUIET_MINUTES, familyOf, quietMinutesFrom, noteWallUp, noteWallLift, quietFor,
  browserSearchAllowed, burstAllowed, withClaimsInFlight,
};

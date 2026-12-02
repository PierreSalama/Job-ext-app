// WAS THAT A REAL APPLICATION ATTEMPT, OR JUST A PAGE VIEW?
//
// The platform budget is charged the instant a task opens its tab (server.js, on the `running`
// transition) because that is the only honest moment: at that point we cannot yet know whether the
// posting has a form we can drive. A large share of them do not — LinkedIn search results do not
// expose the Easy-Apply badge, so roughly two of every three LinkedIn jobs turn out to be external
// postings. We read the page and leave.
//
// Live on pierre-laptop 2026-08-21: 76 charged dispatches produced 12 applications. The budget was
// being spent on discovering that jobs were not applyable, one job at a time.
//
// This module answers the one question that lets the charge be taken back: given how the task
// ENDED, was an application form ever presented to us? Every pattern below is copied from the
// laptop's own last_error strings — none are invented.
//
// The bias is deliberate and one-directional. Under-refunding costs throughput. Over-refunding
// under-counts the account's real footprint, and under-counting the footprint is exactly what
// caused the 2026-08-10 LinkedIn restriction. So: only a SKIP qualifies, only for these reasons,
// and anything ambiguous stays charged.

// Note the shapes that must NOT match, all of which describe a session that really happened:
//   'no Easy Apply opener and no drivable form appeared (visible tab)'  ← we drove the page
//   'CAPTCHA gate — not auto-solvable by policy'                       ← we hit a wall
//   'host verification wall did not lift within 24h'                   ← ditto
//   'site sign-in gate untouched for 7d'                               ← ditto
//   'smartapply step did not advance — module stuck'                   ← we were inside the form
const NON_ATTEMPT_SKIP_RX = new RegExp([
  // "no Easy Apply on this job/posting" — anchored on "on th" so it cannot swallow
  // "no Easy Apply OPENER and no drivable form appeared", which is a driven page, not a peek.
  'no easy apply on th',
  'external posting',
  'apply on the company site',
  'not auto-applicable',
  'application form is embedded from',
  'needs ~[0-9]+ yrs experience',
  'no reliable easy apply badge',
  '^filtered:',
  '^punished$',
  '^already applied$',
  '^excluded keyword',
  '^job missing or has no url',
].join('|'), 'i');

// state must be the terminal 'skipped'; anything else (parked, failed, done, awaiting_review)
// means a real session and stays charged.
function isNonAttemptSkip(state, lastError) {
  if (String(state || '').toLowerCase() !== 'skipped') return false;
  return NON_ATTEMPT_SKIP_RX.test(String(lastError || ''));
}


// WALL-ONLY ATTEMPT (Pierre, 2 Dec 2026: "Don't count CF hits"). An Indeed dispatch that opened the
// page and met nothing but the Cloudflare human check never saw an application form. Charging it as
// the hour's one application meant that after Pierre cleared the wall, the burst had no slot left:
// 3 lifts on 2 Dec, 0 attempted. It is reclassified to a page view ('visit'), exactly like the
// non-attempt refund above. Visits still count toward the spacing floor, so no limit is loosened.
//
// Two shapes end a walled run:
//   - the live extension parks it: state 'awaiting_review', last_error 'pile: Cloudflare check ...'
//   - the repo executor defers it: state 'queued' with a botChallenge report.
// Either way it refunds ONLY when this run's transcript shows no contact with a form. A wall that
// came up after a form was shown (or after the human cleared it and the run went on) stays charged.
const WALL_PILE_RX = /^pile: cloudflare/i;
const FORM_CONTACT_RX = /sees apply form|haveForm=true|trace:field |trace:scan fillable=[1-9]|cleared after human verification|clicking "(submit|send|apply|review)/i;
const RUN_START_RX = /executor started in tab|apply tab \S+ opened/i;
// The Cloudflare human check itself, as the executor and Indeed's interstitial word it. Deliberately
// Cloudflare-only: a CAPTCHA gate, a sign-in wall or an hCaptcha are real sessions and stay charged.
const CF_WALL_RX = /cloudflare human-check|cloudflare needs a human check|cloudflare check —|bot challenge \(cloudflare\)|additional verification required[^]*ray id/i;
const entryText = (e) => (typeof e === 'string' ? e : [e && e.note, e && e.text, e && e.msg].filter(Boolean).join(' '));

function isWallOnlyAttempt({ state, lastError, botChallenge, transcript } = {}) {
  const st = String(state || '').toLowerCase();
  const t = Array.isArray(transcript) ? transcript : [];
  let start = -1;
  t.forEach((e, i) => { if (RUN_START_RX.test(entryText(e))) start = i; });
  // No run marker at all means we cannot tell which session this was: stay charged.
  if (start < 0) return false;
  const run = t.slice(start);
  // A walled run can also end as 'failed' (live 2 Dec 2026, task_dd2ffdb9: Indeed wall at 20:38Z, three
  // "Cloudflare needs a human check" waits, never a form, then state=failed with no new lastError). Its
  // charge was the wall alone, so it counts as walled when THIS run shows the Cloudflare check.
  const walled = (st === 'awaiting_review' && WALL_PILE_RX.test(String(lastError || '')))
    || (st === 'queued' && !!botChallenge && typeof botChallenge === 'object')
    || (st === 'failed' && run.some((e) => CF_WALL_RX.test(entryText(e))));
  if (!walled) return false;
  return !run.some((e) => FORM_CONTACT_RX.test(entryText(e)));
}

module.exports = { NON_ATTEMPT_SKIP_RX, isNonAttemptSkip, isWallOnlyAttempt, FORM_CONTACT_RX, CF_WALL_RX };

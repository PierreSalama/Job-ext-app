'use strict';
// ============================================================================
//  JAT v11 — emailed application codes (hold, find, pre-fill; Pierre taps Submit)
//
//  WHY
//  Greenhouse sometimes answers a submitted application with "we sent a security code to your
//  email" and holds it until the code is typed in. Measured 2026-11-30 on Pierre's node: 27 of
//  1,727 AI runs since 4 Sep stopped there (Speechify x7, Mercury, Pantheon, Tenstorrent...).
//  Every one was filled and lost, because the run closed the form and the code expired.
//
//  WHAT THIS DOES, AND WHAT IT NEVER DOES
//  - Reads mail READ-ONLY through the mailbox Pierre already connected (Gmail with the
//    gmail.readonly scope, or IMAP opened with EXAMINE). It never sends, moves, flags or deletes.
//  - Takes a code ONLY from a fresh message (default: the last 10 minutes) whose sender is the
//    ATS or the employer AND whose subject or body names the employer of the job in flight.
//    Anything else is ignored, so a code meant for a different application can never be used.
//  - Never logs, stores or returns the code to the model. It goes from the message straight into
//    the field, and the variable holding it is dropped right after.
//  - Does NOT submit. The caller pre-fills the field and waits for Pierre's tap (Pierre's rule,
//    30 Nov 2026: a human makes the final click on every flagged submission).
//
//  This module has no db and no browser, so all of it is testable offline.
// ============================================================================

// A message is a code message when it says so. "code" alone is too loose (promo codes, zip code).
const CODE_MAIL_RX = /\b(security|verification|verify|confirmation|one[- ]time|access|application)\s+(code|pin|passcode)\b|\bpasscode\b|\bone[- ]time password\b/i;

// Sign-in and account codes are AUTHENTICATION, which this never touches. A message that is about
// logging in or creating an account is refused even if the rest matches.
const AUTH_MAIL_RX = /\b(sign[- ]?in|log[- ]?in|login|password reset|reset your password|two[- ]factor|2fa|create (an |your )?account|account (setup|verification))\b/i;

// The ATS families that send these, keyed the same way ats() names a job url.
const ATS_SENDERS = {
  greenhouse: /(^|\.)greenhouse(-mail)?\.io$/i,
  lever: /(^|\.)lever\.co$|(^|\.)hire\.lever\.co$/i,
  ashby: /(^|\.)ashbyhq\.com$/i,
  workable: /(^|\.)workable(mail)?\.com$/i,
  smartrecruiters: /(^|\.)smartrecruiters\.com$/i,
};

function ats(url) {
  const u = String(url || '').toLowerCase();
  if (/greenhouse\.io/.test(u)) return 'greenhouse';
  if (/lever\.co/.test(u)) return 'lever';
  if (/ashbyhq\.com/.test(u)) return 'ashby';
  if (/workable\.com/.test(u)) return 'workable';
  if (/smartrecruiters\.com/.test(u)) return 'smartrecruiters';
  return '';
}

const squash = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const domainOf = (from) => (String(from || '').match(/@([a-z0-9.-]+)/i) || [])[1]?.toLowerCase() || '';

// Does the text name this employer? "Tenstorrent Inc." must match "tenstorrent", and a short
// generic word must not carry the match on its own.
const COMPANY_NOISE = new Set(['inc', 'ltd', 'llc', 'corp', 'corporation', 'company', 'co', 'the', 'group', 'technologies', 'technology', 'labs', 'canada']);
function namesCompany(text, company) {
  const hay = squash(text);
  const words = squash(company).split(' ').filter((w) => w.length > 1 && !COMPANY_NOISE.has(w));
  if (!words.length) return false;
  const glued = words.join('');
  if (glued.length >= 4 && hay.replace(/ /g, '').includes(glued)) return true;
  return words.every((w) => new RegExp(`\\b${w}\\b`).test(hay));
}

// Is this sender the ATS, or the employer itself?
function senderFits(from, { atsName, company }) {
  const d = domainOf(from);
  if (!d) return false;
  if (atsName && ATS_SENDERS[atsName] && ATS_SENDERS[atsName].test(d)) return true;
  // Any known ATS sender is acceptable too: an employer can host its board on one ATS and mail
  // through another. The employer-name check below still has to pass.
  if (Object.values(ATS_SENDERS).some((rx) => rx.test(d))) return true;
  const words = squash(company).split(' ').filter((w) => w.length > 3 && !COMPANY_NOISE.has(w));
  return words.some((w) => d.replace(/[^a-z0-9]/g, '').includes(w));
}

// ---------------------------------------------------------------------------
// Pull the code out of a message.
//
// Greenhouse writes "Copy and paste this code into the security code field on your application:"
// followed by an 8-character code, which may be all letters. So "has a digit" is not enough of a
// rule, and "the word after 'code'" would return "field". Candidates are scored by WHERE they sit
// (alone on a line, or right after a colon) and by SHAPE (digits, mixed case). Two different
// candidates at the best score means we cannot tell which is the code, and we return null rather
// than guess.
// ---------------------------------------------------------------------------
const WORDISH = /^[A-Z][a-z]+$|^[a-z]+$/;   // an ordinary word, not a code
const STOP = new Set(['CODE', 'SECURITY', 'APPLICATION', 'VERIFY', 'VERIFICATION', 'SUBMIT', 'GREENHOUSE', 'PLEASE', 'THANKS', 'HELLO']);

function shapeScore(tok) {
  if (!/^[A-Za-z0-9]{4,12}$/.test(tok)) return 0;
  if (/^(19|20)\d\d$/.test(tok)) return 0;                     // a year
  if (STOP.has(tok.toUpperCase()) && !/\d/.test(tok)) return 0;
  const digit = /\d/.test(tok);
  const upper = /[A-Z]/.test(tok);
  const lower = /[a-z]/.test(tok);
  if (digit && (upper || lower)) return 3;                      // 8Hs3kPq1
  if (digit) return tok.length >= 4 ? 2 : 0;                    // 482913
  if (upper && lower && /[A-Z]/.test(tok.slice(1))) return 2;   // hQxTrWpa (case changes mid-token)
  if (upper && !lower && tok.length >= 6) return 1;             // QWRTXZPL
  if (WORDISH.test(tok)) return 0;
  return 0;
}

function extractCode(text) {
  const clean = String(text || '')
    .replace(/https?:\/\/\S+/g, ' ')          // nothing inside a link is the code
    .replace(/\S+@\S+/g, ' ');                // nor an email address
  const lines = clean.split(/\r?\n/);
  // Look on every line that mentions a code and the few lines after each: the code follows the
  // sentence that introduces it, and the subject line mentions "code" too.
  const window = new Set();
  lines.forEach((l, i) => {
    if (CODE_MAIL_RX.test(l) || /\bcode\b/i.test(l)) for (let j = i; j < Math.min(lines.length, i + 6); j++) window.add(j);
  });
  if (!window.size) return null;
  const found = [];
  for (const i of [...window].sort((a, b) => a - b)) {
    const line = lines[i];
    // Greenhouse puts the code on its own line behind "# " (measured on his real mail, 30 Nov 2026).
    const alone = line.trim().replace(/^#\s*/, '');
    if (/^[A-Za-z0-9]{4,12}$/.test(alone)) {
      const s = shapeScore(alone);
      if (s) found.push({ tok: alone, score: s + 3 });
      continue;
    }
    const afterColon = line.match(/:\s*([A-Za-z0-9]{4,12})\s*\.?\s*$/);
    if (afterColon) {
      const s = shapeScore(afterColon[1]);
      if (s) found.push({ tok: afterColon[1], score: s + 2 });
    }
    for (const tok of line.split(/[^A-Za-z0-9]+/)) {
      const s = shapeScore(tok);
      if (s >= 2) found.push({ tok, score: s });
    }
  }
  if (!found.length) return null;
  const best = Math.max(...found.map((f) => f.score));
  const top = [...new Set(found.filter((f) => f.score === best).map((f) => f.tok))];
  return top.length === 1 ? top[0] : null;
}

// Does this message belong to the application in flight?
function messageFits(msg, { company, atsName, sinceMs }) {
  if (!msg || !company) return false;
  const at = Date.parse(msg.date || msg.sentAt || '');
  if (!Number.isFinite(at) || at < sinceMs) return false;
  const text = `${msg.subject || ''}\n${msg.body || ''}`;
  if (!CODE_MAIL_RX.test(text)) return false;
  if (AUTH_MAIL_RX.test(msg.subject || '')) return false;
  if (!senderFits(msg.from, { atsName, company })) return false;
  return namesCompany(text, company);
}

// Newest matching message wins. Returns { code, at, from } or null. Never logs the code.
function pickCode(messages, job) {
  const fits = (messages || []).filter((m) => messageFits(m, job))
    .sort((a, b) => Date.parse(b.date || b.sentAt) - Date.parse(a.date || a.sentAt));
  for (const m of fits) {
    const code = extractCode(`${m.subject || ''}\n${m.body || ''}`);
    if (code) return { code, at: m.date || m.sentAt, from: domainOf(m.from) };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Wait for the code. Polls every source until a matching message arrives, the deadline passes, or
// the run is stopped. A source that throws (token lapsed, IMAP down) is skipped for that poll and
// reported once, never fatal: the caller then times out and re-queues the job.
// ---------------------------------------------------------------------------
async function waitForCode({
  company, url, sinceMs, deadlineMs, sources = [], pollMs = 15000,
  now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  isAborted = () => false, onSourceError = () => {},
} = {}) {
  const job = { company, atsName: ats(url), sinceMs };
  const errored = new Set();
  while (true) {
    for (const [i, src] of sources.entries()) {
      let msgs = [];
      try { msgs = await src({ sinceMs }); }
      catch (e) { if (!errored.has(i)) { errored.add(i); onSourceError(e); } continue; }
      const hit = pickCode(msgs, job);
      if (hit) return hit;
    }
    if (isAborted() || now() + pollMs > deadlineMs) return null;
    await sleep(pollMs);
  }
}

// Code emails must not sit in JAT's own email table either. Mail sync stores bodies for job
// matching; a code message keeps its subject and sender but loses the code.
function redactCodeMail({ subject, body, snippet }) {
  const text = `${subject || ''}\n${body || ''}`;
  if (!CODE_MAIL_RX.test(text)) return null;
  const code = extractCode(text);
  if (!code) return null;
  const scrub = (s) => (s == null ? s : String(s).split(code).join('[code removed]'));
  return { subject: scrub(subject), body: scrub(body), snippet: scrub(snippet) };
}

module.exports = {
  ats, extractCode, messageFits, pickCode, waitForCode, redactCodeMail, namesCompany, senderFits,
  CODE_MAIL_RX, AUTH_MAIL_RX,
};

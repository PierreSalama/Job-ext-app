'use strict';

// JAT v11 — Workday sign-in detection (chunk 3 of the Workday plan).
//
// The applier (AI lane or extension) opens a Workday page for an employer Pierre has OK'd and asks:
// is this browser signed in to that employer's Workday? The answer moves the employer gate
// (workday-gate.js) to signed_in, or back to approved when a session expired.
//
// Workday marks its UI with data-automation-id attributes, so the check reads those, never page
// wording. Measured 2026-12-01 on Ledcor's public board, signed out:
//   - the utility bar carries utilityButtonSignIn ("Sign In") on every page;
//   - after Apply it offers autofillWithResume / applyManually, which lead to sign-in or account
//     creation.
// SIGNED IN cannot be measured until Pierre signs in at his first employer (chunk 5), so the
// signed-in markers below are Workday's documented account-menu ids and are treated as UNVERIFIED:
// the classifier answers signed_in only when one of them is present AND every signed-out marker is
// absent, and 'unknown' otherwise. An unknown never flips the gate, so a wrong guess here can only
// keep a job waiting, never send an application through a browser that is not signed in.

const SIGNED_OUT_IDS = [
  'utilityButtonSignIn',      // utility bar "Sign In" (measured)
  'signInLink',
  'signInSubmitButton',       // the sign-in form itself
  'createAccountLink',
  'createAccountSubmitButton',
  'forgotPasswordLink',
];

// Unverified until chunk 5 (see above).
const SIGNED_IN_IDS = [
  'accountSettingsButton',
  'utilityButtonAccountSettings',
  'utilityMenuButton',
  'candidateHomeLink',
  'navigationItem-Candidate Home',
  'signOutLink',
];

function text(v) { return v == null ? '' : String(v); }

// All data-automation-id values in an HTML string (tests, and appliers that only have HTML).
function automationIdsFromHtml(html) {
  const ids = new Set();
  const rx = /data-automation-id\s*=\s*"([^"]+)"/g;
  let m;
  const s = text(html);
  while ((m = rx.exec(s))) ids.add(m[1]);
  return [...ids];
}

// ids: the data-automation-id values on the page (the applier collects them with one
// querySelectorAll). url: the page URL, to refuse anything that is not a Workday host.
function classifyWorkdaySession({ ids = [], url = '' } = {}) {
  let host = '';
  try { host = new URL(text(url)).hostname.toLowerCase(); } catch { /* no url given */ }
  if (url && !/(^|\.)myworkdayjobs\.com$|(^|\.)myworkdaysite\.com$/.test(host)) {
    return { state: 'unknown', evidence: `not a Workday page (${host || 'bad url'})` };
  }
  const set = new Set((ids || []).map(text));
  const out = SIGNED_OUT_IDS.filter((x) => set.has(x));
  const inn = SIGNED_IN_IDS.filter((x) => set.has(x));
  if (out.length) return { state: 'signed_out', evidence: `signed-out marker(s): ${out.join(', ')}` };
  if (inn.length) return { state: 'signed_in', evidence: `account marker(s): ${inn.join(', ')}`, verified: false };
  return { state: 'unknown', evidence: set.size ? 'no sign-in or account marker on this page' : 'no Workday markers at all (page not loaded?)' };
}

module.exports = { SIGNED_OUT_IDS, SIGNED_IN_IDS, automationIdsFromHtml, classifyWorkdaySession };

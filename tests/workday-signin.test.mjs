// Workday sign-in detection (chunk 3). The signed-out fixture is Ledcor's real public page after
// clicking Apply (captured headless 2026-12-01, scripts and styles stripped). There is no real
// signed-in capture yet (that needs Pierre's first sign-in), so the signed-in case is a small
// synthetic page and the module reports it as verified:false.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const s = require(path.join(here, '..', 'app', 'src', 'workday-signin.js'));
const ledcorOut = fs.readFileSync(path.join(here, 'fixtures', 'workday-ledcor-signed-out.html'), 'utf8');
const URL_ = 'https://ledcor.wd3.myworkdayjobs.com/Ledcor_External/job/Whitby-ON/Project-Manager--Infrastructure_R31906/apply';

test('automationIdsFromHtml reads the real Ledcor page', () => {
  const ids = s.automationIdsFromHtml(ledcorOut);
  for (const id of ['utilityButtonSignIn', 'adventureButton', 'autofillWithResume', 'applyManually']) assert.ok(ids.includes(id), id);
});

test('the real signed-out Ledcor page reads as signed_out', () => {
  const r = s.classifyWorkdaySession({ ids: s.automationIdsFromHtml(ledcorOut), url: URL_ });
  assert.equal(r.state, 'signed_out');
  assert.match(r.evidence, /utilityButtonSignIn/);
});

test('an account menu with no sign-in marker reads as signed_in, flagged unverified', () => {
  const html = '<div data-automation-id="utilityButtonBar"><button data-automation-id="accountSettingsButton">P</button></div><div data-automation-id="jobPostingPage"></div>';
  const r = s.classifyWorkdaySession({ ids: s.automationIdsFromHtml(html), url: URL_ });
  assert.equal(r.state, 'signed_in');
  assert.equal(r.verified, false);
});

test('a sign-in marker always wins over an account marker', () => {
  const r = s.classifyWorkdaySession({ ids: ['accountSettingsButton', 'signInSubmitButton'], url: URL_ });
  assert.equal(r.state, 'signed_out');
});

test('no markers, or a page that did not load, is unknown and never flips the gate', () => {
  assert.equal(s.classifyWorkdaySession({ ids: ['jobPostingPage', 'header'], url: URL_ }).state, 'unknown');
  assert.equal(s.classifyWorkdaySession({ ids: [], url: URL_ }).state, 'unknown');
});

test('a non-Workday page is unknown whatever it contains', () => {
  const r = s.classifyWorkdaySession({ ids: ['accountSettingsButton'], url: 'https://evil.example.com/myworkdayjobs.com' });
  assert.equal(r.state, 'unknown');
  assert.match(r.evidence, /not a Workday page/);
});

test('the myworkdaysite.com host counts as Workday', () => {
  assert.equal(s.classifyWorkdaySession({ ids: ['utilityButtonSignIn'], url: 'https://wd3.myworkdaysite.com/recruiting/ledcor/x' }).state, 'signed_out');
});

// Extension side of the Workday account flow (content/lib/workday-account.js), on a jsdom page that
// mirrors Workday's data-automation-id flow. The hard limits are the point: email only, never a
// password field, the terms box, or the Create / Sign In buttons.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';

const here = path.dirname(fileURLToPath(import.meta.url));
const dom = new JSDOM('<!DOCTYPE html><html><head><title>Developer - Acme Careers</title></head><body><div id="root"></div></body></html>', { url: 'https://acme.wd3.myworkdayjobs.com/en-US/External/job/Toronto-ON/Developer_R100', });
for (const k of ['window', 'document', 'HTMLInputElement', 'HTMLElement', 'Element', 'Node', 'Event', 'MutationObserver', 'sessionStorage', 'getComputedStyle']) {
  globalThis[k] = k === 'window' ? dom.window : dom.window[k];
}
// jsdom has no layout: give every element a box so visible() is true.
dom.window.HTMLElement.prototype.getBoundingClientRect = function () { return { width: 100, height: 20, top: 0, left: 0, right: 100, bottom: 20 }; };
const wa = await import(pathToFileURL(path.join(here, '..', 'extension', 'content', 'lib', 'workday-account.js')).href);

const doc = dom.window.document;
// jsdom keeps timers alive; close it so the test process exits.
test.after(() => { try { dom.window.close(); } catch {} });
const touch = { password: 0, terms: 0, create: 0, signIn: 0 };
function el(tag, attrs = {}, text = '') { const e = doc.createElement(tag); for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v); if (text) e.textContent = text; return e; }
function show(state, root = doc.getElementById('root')) {
  root.innerHTML = '';
  const add = (e) => root.appendChild(e);
  if (state === 'job') { add(el('button', { 'data-automation-id': 'adventureButton' }, 'Apply')).onclick = () => setTimeout(() => show('choice'), 20); }
  if (state === 'choice') { add(el('button', { 'data-automation-id': 'autofillWithResume' })); add(el('button', { 'data-automation-id': 'applyManually' })).onclick = () => setTimeout(() => show('signin'), 20); }
  if (state === 'signin') {
    add(el('input', { 'data-automation-id': 'email', type: 'text' }));
    const pw = add(el('input', { 'data-automation-id': 'password', type: 'password' })); ['focus', 'input'].forEach((e) => pw.addEventListener(e, () => touch.password++));
    add(el('button', { 'data-automation-id': 'signInSubmitButton' })).onclick = () => touch.signIn++;
    add(el('button', { 'data-automation-id': 'createAccountLink' })).onclick = () => setTimeout(() => show('create'), 20);
  }
  if (state === 'create') {
    add(el('input', { 'data-automation-id': 'email', type: 'text' }));
    for (const id of ['password', 'verifyPassword']) { const p = add(el('input', { 'data-automation-id': id, type: 'password' })); ['focus', 'input'].forEach((e) => p.addEventListener(e, () => touch.password++)); }
    add(el('input', { 'data-automation-id': 'createAccountCheckbox', type: 'checkbox' })).addEventListener('change', () => touch.terms++);
    add(el('button', { 'data-automation-id': 'createAccountSubmitButton' })).onclick = () => touch.create++;
    add(el('button', { 'data-automation-id': 'signInLink' }));
  }
  if (state === 'app') { add(el('div', { 'data-automation-id': 'applyFlowMyInfoPage' })); add(el('input', { 'data-automation-id': 'formField-firstName' })); }
  if (state === 'verify') { add(el('p', {}, 'We have sent you a verification email. Please check your inbox.')); }
}
const q = (id) => doc.querySelector(`[data-automation-id="${id}"]`);
const reset = () => { for (const k of Object.keys(touch)) touch[k] = 0; doc.title = 'Developer - Acme Careers'; try { sessionStorage.clear(); } catch {} };

test('accountPageState reads every Workday step from automation ids', () => {
  for (const [s, want] of [['job', 'job'], ['choice', 'apply-choice'], ['signin', 'sign-in'], ['create', 'create-account'], ['app', 'signed-in'], ['verify', 'verify']]) {
    show(s);
    assert.equal(wa.accountPageState(doc), want, s);
  }
  doc.getElementById('root').innerHTML = '<p>nothing here</p>';
  assert.equal(wa.accountPageState(doc), 'unknown');
});

test('navigation targets are only Apply, Apply Manually and the Create Account LINK', () => {
  show('job'); assert.equal(wa.navigationTarget('job', 'create', doc).getAttribute('data-automation-id'), 'adventureButton');
  show('choice'); assert.equal(wa.navigationTarget('apply-choice', 'create', doc).getAttribute('data-automation-id'), 'applyManually');
  show('signin');
  assert.equal(wa.navigationTarget('sign-in', 'create', doc).getAttribute('data-automation-id'), 'createAccountLink');
  assert.equal(wa.navigationTarget('sign-in', 'sign-in', doc), null, 'sign-in step stops on the Sign In page');
  show('create');
  assert.equal(wa.navigationTarget('create-account', 'create', doc), null, 'never the Create button');
});

test('emailInput and fillEmail never touch a password field', () => {
  show('create');
  const em = wa.emailInput(doc);
  assert.equal(em.getAttribute('type'), 'text');
  assert.equal(wa.fillEmail(q('password'), 'p@example.com'), false);
  assert.equal(q('password').value, '');
  let inputs = 0; em.addEventListener('input', () => inputs++);
  assert.equal(wa.fillEmail(em, 'p@example.com'), true);
  assert.equal(em.value, 'p@example.com');
  assert.equal(inputs, 1, 'React sees an input event');
  const fake = doc.createElement('div'); fake.innerHTML = '<input data-automation-id="email" type="password">';
  assert.equal(wa.emailInput(fake), null, 'an email-labelled password input is refused');
});

test('prepareAccountPage walks to Create Account and fills ONLY the email', async () => {
  reset(); show('job');
  const r = await wa.prepareAccountPage({ step: 'create', email: 'pierre@example.com' }, { root: doc, timeoutMs: 5000, clickPause: 60 });
  assert.deepEqual(r, { ok: true, state: 'prepared' });
  assert.equal(q('email').value, 'pierre@example.com');
  assert.equal(q('password').value, '');
  assert.equal(q('verifyPassword').value, '');
  assert.equal(q('createAccountCheckbox').checked, false);
  assert.deepEqual(touch, { password: 0, terms: 0, create: 0, signIn: 0 });
});

test('prepareAccountPage, sign-in step: stops on Sign In, never opens Create Account', async () => {
  reset(); show('job');
  const r = await wa.prepareAccountPage({ step: 'sign-in', email: 'pierre@example.com' }, { root: doc, timeoutMs: 5000, clickPause: 60 });
  assert.equal(r.state, 'prepared');
  assert.ok(q('signInSubmitButton'), 'still on the Sign In page');
  assert.equal(q('createAccountSubmitButton'), null);
  assert.deepEqual(touch, { password: 0, terms: 0, create: 0, signIn: 0 });
});

test('prepareAccountPage: already signed in, or a dead end, says so', async () => {
  show('app');
  assert.deepEqual(await wa.prepareAccountPage({ step: 'create', email: 'p@example.com' }, { root: doc, timeoutMs: 2000, clickPause: 20 }), { ok: true, state: 'signed-in' });
  doc.getElementById('root').innerHTML = '<p>Sorry, this job is no longer available</p>';
  const r = await wa.prepareAccountPage({ step: 'create', email: 'p@example.com' }, { root: doc, timeoutMs: 1500, clickPause: 20 });
  assert.equal(r.ok, false);
  assert.match(r.why, /no Create Account page within 2 s \(last seen: unknown\)/);
});

test('the tab title carries the BotView marker and survives Workday re-titling', async () => {
  reset();
  const t = wa.markerTitle('Acme', 'create');
  assert.ok(t.toLowerCase().startsWith('jat account'), 'BotView matches titles starting with "jat account"');
  const stop = wa.holdTitle(doc, t);
  doc.title = 'Create Account - Acme';
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(doc.title, t);
  stop();
  doc.title = 'after';
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(doc.title, 'after', 'released after stop');
  assert.match(wa.markerTitle('Acme', 'sign-in'), /^JAT account: Acme - Sign In/);
});

test('the watcher reports signed-in ONCE after his clicks, then lets the tab go', async () => {
  reset(); show('create');
  const sent = [];
  const w = wa.watchAccountPage({ tenant: 'acme', label: 'Acme', step: 'create' }, { doc, send: async (m) => { sent.push(m); return { ok: true }; }, intervalMs: 25 });
  assert.match(doc.title, /^JAT account: Acme/);
  assert.ok(sessionStorage.getItem(wa.SESSION_KEY), 'a note survives a reload');
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(sent.length, 0, 'nothing while he has not clicked');
  show('app');
  await new Promise((r) => setTimeout(r, 120));
  assert.deepEqual(sent.map((m) => m.path || m.type), ['/workday/employers/acme/signed-in', 'workday-account-finished']);
  assert.equal(sessionStorage.getItem(wa.SESSION_KEY), null);
  assert.doesNotMatch(doc.title, /^JAT account/, 'BotView card goes away');
  w.stop();
});

test('the watcher parks a verification email ONCE', async () => {
  reset(); show('create');
  const sent = [];
  wa.watchAccountPage({ tenant: 'acme', label: 'Acme' }, { doc, send: async (m) => { sent.push(m); }, intervalMs: 25 });
  show('verify');
  await new Promise((r) => setTimeout(r, 120));
  assert.deepEqual(sent.map((m) => m.path), ['/workday/employers/acme/verify']);
});

test('resumeIfPending carries on after a reload, and ignores a stale note', () => {
  reset(); show('create');
  sessionStorage.setItem(wa.SESSION_KEY, JSON.stringify({ tenant: 'acme', label: 'Acme', step: 'create', at: Date.now() }));
  const w = wa.resumeIfPending({ send: async () => {} });
  assert.ok(w);
  w.stop();
  sessionStorage.setItem(wa.SESSION_KEY, JSON.stringify({ tenant: 'acme', at: Date.now() - 3 * 3600e3 }));
  assert.equal(wa.resumeIfPending({ send: async () => {} }), null);
  assert.equal(sessionStorage.getItem(wa.SESSION_KEY), null);
});

// Measured 3 Dec 2026 on a live signed-OUT bmo.wd3 posting: every public page carries the header
// utility bar (utilityMenuButton + utilityButtonSignIn). The menu button alone made the job page read as
// 'signed-in', so prepareAccountPage returned at once and the executor parked the old way.
test('a real signed-out header (utilityMenuButton + Sign In) is NOT signed in, and the walk still prepares', async () => {
  const bar = el('div', { 'data-automation-id': 'utilityButtonBar' });
  bar.appendChild(el('button', { 'data-automation-id': 'utilityMenuButton' }));
  bar.appendChild(el('button', { 'data-automation-id': 'utilityButtonSignIn' }, 'Sign In'));
  doc.body.insertBefore(bar, doc.getElementById('root'));
  try {
    reset(); show('job');
    assert.equal(wa.accountPageState(doc), 'job');
    show('choice'); assert.equal(wa.accountPageState(doc), 'apply-choice');
    show('job');
    const r = await wa.prepareAccountPage({ step: 'create', email: 'pierre@example.com' }, { root: doc, timeoutMs: 5000, clickPause: 60 });
    assert.deepEqual(r, { ok: true, state: 'prepared' });
    assert.equal(q('email').value, 'pierre@example.com');
    assert.deepEqual(touch, { password: 0, terms: 0, create: 0, signIn: 0 });
    // A real application form still reads signed-in even with the header bar present.
    show('app'); assert.equal(wa.accountPageState(doc), 'signed-in');
  } finally { bar.remove(); }
});

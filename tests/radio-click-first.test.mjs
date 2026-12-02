// The Indeed "legally authorized to work" loop (2 Dec 2026, task_dce8d039): the agent picked Yes,
// pressed Continue, and the page never moved, again and again. React drives a radio's onChange from
// the CLICK event. setNativeChecked wrote `checked` through the native setter, saw the DOM read
// true, and returned success without clicking, so React's state stayed unset and the next re-render
// blanked the answer. radio-commit-react.test.mjs did not catch it because its fake React hides the
// native value; this one models React the way React works (an instance tracker that passes through
// to the native property, onChange only on click, controlled re-render from state).
import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
let af, dom;
test.before(async () => {
  dom = new JSDOM('<!doctype html><body></body>', { url: 'https://smartapply.indeed.com/' });
  dom.window.Element.prototype.getBoundingClientRect = function () {
    return { width: 100, height: 20, top: 0, left: 0, right: 100, bottom: 20, x: 0, y: 0 };
  };
  for (const k of ['window', 'document', 'Element', 'Node', 'HTMLElement', 'NodeFilter', 'getComputedStyle']) globalThis[k] = dom.window[k];
  globalThis.CSS = dom.window.CSS || { escape: (s) => String(s).replace(/[^\w-]/g, '\\$&') };
  af = await import(pathToFileURL(path.join(here, '..', 'extension', 'content', 'autofill.js')).href);
});

const tick = () => new Promise((r) => setTimeout(r, 0));

function mount() {
  dom.window.document.body.innerHTML = `<form><fieldset>
    <legend>Are you legally authorized to work in the country where you presently reside? *</legend>
    <label><input type="radio" id="y" name="q_auth" value="0"><span>Yes</span></label>
    <label><input type="radio" id="n" name="q_auth" value="1"><span>No</span></label>
  </fieldset></form>`;
  return [dom.window.document.getElementById('y'), dom.window.document.getElementById('n')];
}

// React's real shape: one controlled state for the group; each input carries an instance tracker
// whose get/set PASS THROUGH to the native property (the setter only records); onChange fires on
// click when the native value differs from the tracker; after the event React restores the DOM
// from state. rerender() is a later unrelated re-render (another field changing).
function reactGroup(inputs) {
  const native = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'checked');
  const state = { value: null, changes: 0 };
  const tracker = new Map();
  for (const el of inputs) {
    tracker.set(el, 'false');
    Object.defineProperty(el, 'checked', {
      configurable: true,
      get() { return native.get.call(this); },
      set(v) { tracker.set(this, String(!!v)); native.set.call(this, v); },
    });
  }
  const render = () => { for (const el of inputs) { const v = state.value === el.value; tracker.set(el, String(v)); native.set.call(el, v); } };
  for (const el of inputs) {
    el.addEventListener('click', () => {
      const now = String(native.get.call(el));
      if (now !== tracker.get(el)) { state.value = el.value; state.changes++; }
      queueMicrotask(render);
    });
  }
  return { state, rerender: render };
}

test('a React radio group: the answer survives the next re-render (the live Indeed loop)', async () => {
  const [yes, no] = mount();
  const g = reactGroup([yes, no]);
  assert.equal(af.setNativeChecked(yes, true), true);
  await tick();
  g.rerender();
  assert.equal(g.state.value, '0', 'React state must hold Yes');
  assert.equal(yes.checked, true, 'Yes is still selected after a re-render');
});

test('a radio the DOM already shows checked (an earlier setter write) is still committed to React', async () => {
  const [yes, no] = mount();
  const g = reactGroup([yes, no]);
  Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'checked').set.call(yes, true);
  assert.equal(af.setNativeChecked(yes, true), true);
  await tick();
  g.rerender();
  assert.equal(g.state.value, '0');
  assert.equal(yes.checked, true);
});

test('switching the answer No -> Yes moves React state too', async () => {
  const [yes, no] = mount();
  const g = reactGroup([yes, no]);
  af.setNativeChecked(no, true);
  await tick();
  assert.equal(g.state.value, '1');
  af.setNativeChecked(yes, true);
  await tick();
  g.rerender();
  assert.equal(g.state.value, '0');
  assert.equal(yes.checked, true);
  assert.equal(no.checked, false);
});

test('fill() end to end on the React group reports filled AND sticks', async () => {
  const [yes, no] = mount();
  const g = reactGroup([yes, no]);
  const engine = new af.AutofillEngine({ getProfile: async () => ({}), lookupAnswer: async () => null, recordAnswer: async () => null });
  const out = [];
  const n = await engine.fill([{ input: yes, label: 'Are you legally authorized to work in the country where you presently reside?', value: 'Yes' }], (o) => out.push(o.outcome));
  await tick();
  g.rerender();
  assert.equal(n, 1, out.join(','));
  assert.equal(g.state.value, '0');
  assert.equal(yes.checked, true);
});

test('checkboxes: an already-ticked box is not clicked off; an unticked one is ticked', () => {
  dom.window.document.body.innerHTML = '<form><label><input type="checkbox" id="c1" checked> I agree</label><label><input type="checkbox" id="c2"> Other</label></form>';
  const c1 = dom.window.document.getElementById('c1'), c2 = dom.window.document.getElementById('c2');
  let clicks = 0; c1.addEventListener('click', () => clicks++);
  assert.equal(af.setNativeChecked(c1, true), true);
  assert.equal(c1.checked, true);
  assert.equal(clicks, 0, 'no toggle-off click on an already-ticked box');
  assert.equal(af.setNativeChecked(c2, true), true);
  assert.equal(c2.checked, true);
});

test('a disabled radio is never clicked', () => {
  const [yes] = mount();
  yes.disabled = true;
  let clicks = 0; yes.addEventListener('click', () => clicks++);
  af.setNativeChecked(yes, true);
  assert.equal(clicks, 0);
});

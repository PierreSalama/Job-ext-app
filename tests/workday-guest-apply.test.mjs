// Workday guest apply: some employers (AtkinsRealis / slihrms.wd3, measured live 3 Dec 2026) let "Apply Manually"
// open the 5-step application signed OUT. The walled pack must drive that form, and still park on every real wall.
import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!DOCTYPE html><html><body><div id="root"></div></body></html>', { url: 'https://slihrms.wd3.myworkdayjobs.com/en-US/Careers/job/X/apply/applyManually' });
for (const k of ['window', 'document', 'HTMLElement', 'Element', 'Node']) globalThis[k] = k === 'window' ? dom.window : dom.window[k];
const { wallAdapters } = await import('../extension/content/sites/walls.js');
const workday = wallAdapters.find((a) => a.id === 'workday');
const doc = dom.window.document;
test.after(() => { try { dom.window.close(); } catch {} });

// The header utility bar is on every public Workday page, signed in or not.
const HEADER = '<div data-automation-id="utilityButtonBar"><button data-automation-id="utilityMenuButton"></button><button data-automation-id="utilityButtonSignIn">Sign In</button></div>';
const page = (inner) => { doc.getElementById('root').innerHTML = HEADER + inner; };

test('guest "My Information" step (real AtkinsRealis ids) is drivable: no park', () => {
  page('<div data-automation-id="applyFlowPage"><div data-automation-id="applyFlowMyInfoPage">'
    + '<div data-automation-id="formField-legalName--firstName"><input></div>'
    + '<div data-automation-id="formField-emailAddress"><input></div></div>'
    + '<button data-automation-id="pageFooterNextButton">Save and Continue</button></div>');
  assert.equal(workday.isSignedIn(), true);
  assert.equal(workday.shouldPark(), false);
  assert.ok(doc.querySelector(workday.stepAdvanceSelector), 'the advance selector finds pageFooterNextButton');
});

test('real walls still park: the signed-out job page, Apply choice, and Create Account (real BMO ids)', () => {
  page('<div data-automation-id="jobPostingPage"><a data-automation-id="adventureButton">Apply</a></div>');
  assert.equal(workday.shouldPark(), true);
  page('<div data-automation-id="applyAdventurePage"><a data-automation-id="autofillWithResume"></a><a data-automation-id="applyManually"></a></div>');
  assert.equal(workday.shouldPark(), true);
  page('<div data-automation-id="applyFlowPage"><div data-automation-id="signInContent"><input data-automation-id="email">'
    + '<input data-automation-id="password" type="password"><input data-automation-id="verifyPassword" type="password">'
    + '<button data-automation-id="createAccountSubmitButton"></button><button data-automation-id="signInLink"></button></div></div>');
  assert.equal(workday.shouldPark(), true);
});

test('a guest form that also shows a password field still parks (never drive past a wall)', () => {
  page('<div data-automation-id="applyFlowMyInfoPage"><div data-automation-id="formField-legalName--firstName"><input></div>'
    + '<input type="password"></div>');
  assert.equal(workday.shouldPark(), true);
});

test('the final Submit on the new footer is recognised; Next is not a submit', () => {
  const sub = doc.createElement('button'); sub.setAttribute('data-automation-id', 'pageFooterNextButton');
  assert.equal(workday.isSubmitHint('Submit', sub), true);
  assert.equal(workday.isSubmitHint('Save and Continue', sub), false);
});

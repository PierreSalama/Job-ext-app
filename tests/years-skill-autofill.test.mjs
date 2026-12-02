// "HOW MANY YEARS OF <SKILL>?" WAS ANSWERED WITH HIS TOTAL YEARS, TWO WAYS.
//
// Audit of the live answer bank on 2026-12-02: 354 stored answers claimed years of a skill he has
// no evidence for, and 285 sent applications at 167 companies carried at least one (35 since
// 1 Nov, mostly LinkedIn). Two code paths kept producing them:
//
//   1. extension/content/autofill.js profileFieldFor() mapped EVERY label containing
//      "years ... experience" to profile.yearsExperience, so "How many years of work experience
//      do you have with Java?" was filled with his total ("3") before any subject check ran.
//      The value was then captured back into the answer bank and reused on the next form.
//   2. app/src/ai/deterministic.js subjectSupported() matched by SUBSTRING, so "java" was found
//      inside "javascript" and a Java question was answered from a JavaScript resume.
//
// Both now decline (null), which defers the question to the AI / the human, never to a guess.
// Every question string below is a real row from his answer bank.
import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const det = require(path.join(here, '..', 'app', 'src', 'ai', 'deterministic.js'));

const FLAT = { yearsExperience: '3', fullName: 'Pierre Salama', country: 'Canada', city: 'Toronto' };
let autofill;
test.before(async () => {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://example.com/' });
  dom.window.Element.prototype.getBoundingClientRect = function () {
    return { width: 120, height: 24, top: 0, left: 0, right: 120, bottom: 24, x: 0, y: 0 };
  };
  for (const k of ['window', 'document', 'Element', 'Node', 'HTMLElement', 'NodeFilter', 'getComputedStyle']) globalThis[k] = dom.window[k];
  globalThis.CSS = dom.window.CSS || { escape: (s) => String(s).replace(/[^\w-]/g, '\\$&') };
  autofill = await import(pathToFileURL(path.join(here, '..', 'extension', 'content', 'autofill.js')).href);
});

// ---------------------------------------------------------------------------
// 1. extension: a label that names a skill is NOT his total years
// ---------------------------------------------------------------------------
for (const q of [
  'How many years of work experience do you have with Java?',
  'Number of years of experience working with drupal:',
  'How many years of experience do you have with SQL Server?',
  'how_many_years_of_work_experience_do_you_have_with_kubernetes',
  "Combien d'années d'expérience avez-vous avec Salesforce?",
  'Years of experience with LangChain',
]) {
  test(`extension declines skill question: ${q.slice(0, 60)}`, () => {
    const hit = autofill.profileFieldFor(q, FLAT);
    assert.equal(hit, null, `"${q}" -> ${hit && `${hit.field}="${hit.value}"`}`);
  });
}

// ---------------------------------------------------------------------------
// 1b. extension: a generic total-experience label still gets his total
// ---------------------------------------------------------------------------
for (const q of [
  'How many years of professional experience do you have?',
  'Years of experience',
  'Total years of work experience',
  'How many years of paid employment experience do you have?',
]) {
  test(`extension still fills generic total: ${q}`, () => {
    assert.deepEqual(autofill.profileFieldFor(q, FLAT), { field: 'yearsExperience', value: '3' });
  });
}

test('yearsQuestionSubjects names the subject and drops question chrome', () => {
  assert.deepEqual(autofill.yearsQuestionSubjects('How many years of work experience do you have with Java?'), ['java']);
  assert.deepEqual(autofill.yearsQuestionSubjects('How many years of professional experience do you have?'), []);
  assert.deepEqual(autofill.yearsQuestionSubjects('q_8f3a2c1d years of experience'), []);
});

// ---------------------------------------------------------------------------
// 2. deterministic floor: whole words only (java is not inside javascript)
// ---------------------------------------------------------------------------
const PROFILE = { data: { yearsExperience: '3', fullName: 'Pierre Salama' } };
const RESUME = 'Full-Stack Software Engineer. JavaScript, TypeScript, React, Node.js, Python, PostgreSQL, MySQL, Rust.';
const ask = (q) => {
  const r = det.answer(q, { profile: PROFILE, resume: RESUME });
  return r && r.answer != null ? String(r.answer) : null;
};

for (const q of [
  'How many years of work experience do you have with Java?',
  'how many years of java experience do you have',
  'Years of experience with Java.',
  'How many years of experience do you have with Go?',
  'How many years of experience do you have with Script?',
  'How many years of experience do you have with SQL Server?',
]) {
  test(`deterministic withholds: ${q}`, () => {
    assert.equal(ask(q), null, `${q} must not be answered from a resume that only says JavaScript/MySQL`);
  });
}

for (const q of [
  'How many years of work experience do you have with JavaScript?',
  'how many years of nodejs experience do you have',
  'How many years of experience do you have with Node.js?',
  'how many years of work experience do you have with react js',
  'how many years of typescript experience do you have',
  'how many years of experience do you have working with postgresql',
]) {
  test(`deterministic still answers: ${q}`, () => {
    assert.equal(ask(q), '3');
  });
}

// THE START DATE ROLLS: today + notice, every time it is served.
//
// 3 Dec 2026, live on Pierre's node: every stored start date had passed (2026-07-11, 2026-11-07,
// 07/13/2026 ...). The recall gate refused the ISO ones, so Indeed's "date available (yyyy-mm-dd)"
// had no answer and parked two Solace applications at the final Submit in one evening. Worse, the
// slash-format "07/13/2026" was not recognised as a date at all and WAS served for "Date available".
//
// Pierre's call, the same evening: the start date is always today + 2 weeks (his notice period),
// for him and for Dad, so it can never go stale again. These tests pin that at every serving path:
// answer-shape (the rule), qaLookup and profileFieldLookup (recall), and the deterministic floor.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const require = createRequire(import.meta.url);
const shape = require(path.join(root, 'app', 'src', 'answer-shape.js'));

const TODAY = new Date(2026, 11, 3, 15, 0, 0);   // 3 Dec 2026, local time
const pad = (n) => String(n).padStart(2, '0');
const plus = (days, fmt = 'iso') => {
  const t = new Date();
  const d = new Date(t.getFullYear(), t.getMonth(), t.getDate() + days);
  if (fmt === 'mdy') return `${pad(d.getMonth() + 1)}/${pad(d.getDate())}/${d.getFullYear()}`;
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

test('a stored start date is served as today + 14 days, in its own format', () => {
  const roll = (q, a) => shape.rollStartDate(q, a, TODAY, 14);
  // live rows from 3 Dec
  assert.equal(roll('date available', '2026-11-07'), '2026-12-17');
  assert.equal(roll('date available * yyyy-mm-dd', '2026-11-07'), '2026-12-17');
  assert.equal(roll('what date would you be available to onboard with geotab', '2026-07-20'), '2026-12-17');
  assert.equal(roll('what date would you be available to start employment', '07/13/2026'), '12/17/2026');
  assert.equal(roll('when are you available to start if successfully chosen for the role', '7/13/2026'), '12/17/2026');
  // a FUTURE stored date rolls too: it was only ever "today + notice" on the day it was captured
  assert.equal(roll('ideal start date', '2027-03-01'), '2026-12-17');
  // day-first is kept when it can only be day-first
  assert.equal(roll('earliest start date', '25/07/2026'), '17/12/2026');
});

test('the date crosses month and year ends correctly', () => {
  assert.equal(shape.startDateFrom(new Date(2026, 11, 25), 14, 'iso'), '2027-01-08');
  assert.equal(shape.startDateFrom(new Date(2027, 1, 20), 14, 'mdy'), '03/06/2027');
});

test('anything that is not a start DATE is untouched', () => {
  const roll = (q, a) => shape.rollStartDate(q, a, TODAY, 14);
  assert.equal(roll('when can you start?', '2 weeks notice'), '2 weeks notice', 'prose stays prose');
  assert.equal(roll('earliest start date', '2 weeks from offer'), '2 weeks from offer');
  assert.equal(roll('earliest start date', ''), '');
  assert.equal(roll('earliest start date', null), null);
  assert.equal(roll('what is your date of birth', '1999-04-02'), '1999-04-02');
  assert.equal(roll('graduation date', '2023-06-01'), '2023-06-01');
  assert.equal(roll('what date did you start your current role', '2024-02-01'), '2024-02-01');
  assert.equal(roll("today's date * yyyy-mm-dd", '2026-07-11'), '2026-07-11');
  assert.equal(roll('how many years of experience do you have?', '2026-07-11'), '2026-07-11');
  assert.equal(roll('date available', '13/13/2026'), '13/13/2026', 'not a real date');
});

test('notice periods in words are read', () => {
  assert.equal(shape.noticeDaysFrom('2 weeks'), 14);
  assert.equal(shape.noticeDaysFrom('two weeks from offer'), 14);
  assert.equal(shape.noticeDaysFrom('4 weeks'), 28);
  assert.equal(shape.noticeDaysFrom('10 days'), 10);
  assert.equal(shape.noticeDaysFrom('1 month'), 30);
  assert.equal(shape.noticeDaysFrom('Immediately'), null);
  assert.equal(shape.noticeDaysFrom(''), null);
  assert.equal(shape.noticeDaysFrom('52 weeks'), null, 'absurd notice is not trusted');
});

test('the deterministic floor answers a date-format start question with a date', () => {
  const det = require(path.join(root, 'app', 'src', 'ai', 'deterministic.js'));
  const BASE = { firstName: 'Pierre', city: 'Toronto', region: 'Ontario', country: 'Canada' };
  const ask = (data, q, options) => { const r = det.answer(q, { profile: { data }, resume: '', options }); return r && r.answer != null ? String(r.answer) : null; };
  assert.equal(ask(BASE, 'date available yyyy-mm-dd'), plus(14), 'the exact Indeed label that parked Solace');
  assert.equal(ask(BASE, 'Date available'), plus(14));
  assert.equal(ask(BASE, 'When would you be available to start work? (month day year)'), plus(14, 'mdy'));
  assert.equal(ask({ ...BASE, noticePeriod: '4 weeks' }, 'Date available (yyyy-mm-dd)'), plus(28), "the profile's own notice wins");
  // free text keeps the notice answer; a dropdown is not handed a date
  assert.equal(ask(BASE, 'What is your earliest start date?'), '2 weeks from offer');
  assert.notEqual(ask(BASE, 'Date available', ['Immediately', '2 weeks', '1 month']), plus(14));
});

test('recall serves the rolled date from the answer bank and the profile fields', () => {
  const db = require(path.join(root, 'app', 'src', 'db.js'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jat-rollstart-'));
  db.open(dir);
  try {
    const pid = db.ensureDefaultProfileId();
    db.qaRecord({ profileId: pid, question: 'date available * yyyy-mm-dd', answer: '2026-11-07', source: 'indeed' });
    db.profileFieldUpsert({ profileId: pid, question: 'what date would you be available to start employment', value: '07/13/2026', confidence: 1, fromUser: true });
    db.qaRecord({ profileId: pid, question: 'what was your graduation date', answer: '2023-06-01', source: 'indeed' });

    const qa = db.qaLookup(pid, 'date available * yyyy-mm-dd');
    assert.ok(qa, 'a stale stored start date is no longer refused');
    assert.equal(qa.answer, plus(14));
    assert.equal(qa.rolledFrom, '2026-11-07');

    const pf = db.profileFieldLookup(pid, 'what date would you be available to start employment');
    assert.ok(pf);
    assert.equal(pf.value, plus(14, 'mdy'));

    const grad = db.qaLookup(pid, 'what was your graduation date');
    assert.ok(grad, 'graduation date recalled');
    assert.equal(grad.answer, '2023-06-01', 'a past date that is meant to be past is untouched');

    // settings.autoApply.noticeDays overrides the 14-day default
    db.patchSettings({ autoApply: { noticeDays: 21 } });
    assert.equal(db.qaLookup(pid, 'date available * yyyy-mm-dd').answer, plus(21));
  } finally {
    try { db.close(); } catch { /* closed */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* temp */ }
  }
});

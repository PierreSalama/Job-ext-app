// autoApply.preferLevel - a ranking nudge that puts intermediate / II titles ahead of senior ones
// while keeping senior allowed (Pierre, 2026-11-30). See levelPreference() in app/src/server.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const { levelPreference, jobFit } = require(path.join(here, '..', 'app', 'src', 'server.js'));

const INTERMEDIATE = ['Intermediate Software Developer', 'Software Engineer II', 'Developer II - React',
  'Full Stack Developer 2', 'Mid-Level Backend Engineer', 'Développeur intermédiaire .NET'];
const SENIOR = ['Senior Software Engineer', 'Sr. Full Stack Developer', 'Senior Software Engineer II',
  'Staff Engineer', 'Tech Lead, Platform', 'Engineering Manager'];
const NEUTRAL = ['Software Engineer', 'Junior Developer', 'React Developer', 'Web Developer, Toronto',
  'Software Engineer III'];

test("'any' (the default) never changes a rank", () => {
  for (const t of [...INTERMEDIATE, ...SENIOR, ...NEUTRAL, '', null, undefined]) {
    assert.equal(levelPreference(t, 'any'), 0, String(t));
    assert.equal(levelPreference(t, undefined), 0, String(t));
  }
});

test("'intermediate' lifts intermediate / II titles", () => {
  for (const t of INTERMEDIATE) assert.ok(levelPreference(t, 'intermediate') > 0, t);
});

test("'intermediate' pushes senior-and-above after, without excluding them", () => {
  for (const t of SENIOR) assert.ok(levelPreference(t, 'intermediate') < 0, t);
  // The filter is untouched: with seniorityMax 'senior', a senior title still passes jobFit.
  const aa = { seniorityMax: 'senior', excludeKeywords: [], requireKeywordMatch: false };
  assert.equal(jobFit('Senior Software Engineer', aa).ok, true);
});

test('unmarked, junior and III titles are left alone', () => {
  for (const t of NEUTRAL) assert.equal(levelPreference(t, 'intermediate'), 0, t);
});

test('equal-fit queue sorts intermediate, then unmarked, then senior', () => {
  const titles = ['Senior Software Engineer', 'Software Engineer', 'Software Engineer II'];
  const order = titles.map((t) => ({ t, rank: 0.5 + levelPreference(t, 'intermediate') }))
    .sort((a, b) => b.rank - a.rank).map((x) => x.t);
  assert.deepEqual(order, ['Software Engineer II', 'Software Engineer', 'Senior Software Engineer']);
});

test('a senior job with clearly better fit still wins (a nudge, not a wall)', () => {
  const senior = 0.9 + levelPreference('Senior Software Engineer', 'intermediate');
  const inter = 0.4 + levelPreference('Software Engineer II', 'intermediate');
  assert.ok(senior > inter);
});

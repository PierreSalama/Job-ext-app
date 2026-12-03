// Knockout-No skip (2 Dec 2026, Pierre: "Skip poor matches"): pure classifier pins.
import test from 'node:test';
import assert from 'node:assert/strict';
import { isRequirementQuestion, isNoAnswer, knockoutVerdict } from '../extension/content/lib/knockout.js';

test('a required core-requirement question answered No is a knockout', () => {
  assert.ok(knockoutVerdict({ question: 'Have you led an SAP S/4HANA implementation?*', answer: 'No', required: true }));
  assert.ok(knockoutVerdict({ question: 'Do you have a valid driver\'s licence?', answer: 'No', required: true }));
  assert.ok(knockoutVerdict({ question: 'How many years of experience do you have with Jira?', answer: '0', required: true }));
  assert.ok(knockoutVerdict({ question: 'Ping Identity implementations *', answer: 'No', required: true }));
});

test('optional questions and Yes answers never knock out', () => {
  assert.equal(knockoutVerdict({ question: 'Have you led an SAP S/4HANA implementation?', answer: 'No', required: false }), null);
  assert.equal(knockoutVerdict({ question: 'Have you led an SAP S/4HANA implementation?', answer: 'Yes', required: true }), null);
});

test('eligibility, consent and logistics questions are never requirements', () => {
  for (const q of [
    'Will you now or in the future require visa sponsorship?',
    'Are you legally authorized to work in Canada?',
    'Have you worked for this company before?',
    'Do you consent to a background check?',
    'Are you willing to relocate?',
    'Are you comfortable commuting to this job\'s location?',
    'Are you comfortable with a salary range of $75,000 to $85,000 CAD?',
    'Are you comfortable starting with a 12 month contract?',
    'Do you acknowledge that this role is not an IT position?',
  ]) assert.equal(isRequirementQuestion(q), false, q);
});

test('isNoAnswer', () => {
  for (const v of ['No', 'no', 'Non', 'None', '0', 'false']) assert.ok(isNoAnswer(v), v);
  for (const v of ['Yes', '5', 'Not sure', '']) assert.equal(isNoAnswer(v), false, v);
});

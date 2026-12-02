// Résumé block library, writing standards and one-page fit (plan v2 chunks C, E, F).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { BLOCKS, ROLES } = require('../app/src/resume/blocks.js');
const { runStandards, CHECKS, STANDARDS_VERSION, numbersIn } = require('../app/src/resume/standards.js');
const { build, fit, rankBullets, FAMILIES } = require('../app/src/resume/assemble.js');

// every number the library uses, as a stand-in for the career export (the real tool loads the export)
const CORPUS = BLOCKS.map((b) => b.text).join(' ');
const docFor = (family, extra = {}) => ({ ...build(family, { bulletCount: 8 }), corpus: CORPUS, layout: { pages: 1, fill: 0.97 }, ...extra });
const fails = (doc) => runStandards(doc).results.filter((r) => !r.pass).map((r) => r.id);

test('library: unique ids, every block sourced, none approved yet, no PRIVATE block', () => {
  assert.equal(new Set(BLOCKS.map((b) => b.id)).size, BLOCKS.length);
  for (const b of BLOCKS) {
    assert.ok(b.src, `${b.id} has no source`);
    assert.notEqual(b.tag, 'PRIVATE', `${b.id} is PRIVATE`);
    assert.ok(!b.approved, `${b.id} must wait for Pierre's bulk approval`);
    assert.ok(b.families.every((f) => FAMILIES.includes(f)), `${b.id} has an unknown family`);
  }
});

test('library: one headline and one summary per track, Tacel start stays January 2024', () => {
  for (const f of FAMILIES) {
    assert.equal(BLOCKS.filter((b) => b.kind === 'headline' && b.families.includes(f)).length, 1);
    assert.equal(BLOCKS.filter((b) => b.kind === 'summary' && b.families.includes(f)).length, 1);
  }
  assert.equal(ROLES.tacel.dates, 'January 2024 to Present');
});

for (const f of ['dev', 'it', 'hybrid']) {
  test(`every standard passes on the ${f} track`, () => assert.deepEqual(fails(docFor(f)), []));
}

test('standards carry a version and the résumé records the highest', () => {
  assert.ok(CHECKS.every((c) => /^\d+\.\d+\.\d+$/.test(c.version)));
  assert.equal(runStandards(docFor('dev')).version, STANDARDS_VERSION);
});

// each check must actually catch what it exists to catch
const withBullet = (text, extra = {}) => {
  const d = docFor('dev');
  const item = { id: 'x', kind: 'bullet', text, ...extra };
  d.sections = d.sections.map((s) => (s.heading === 'Experience' ? { ...s, items: [...s.items, item] } : s));
  d.html += `<p>${text}</p>`;
  return d;
};
const cases = [
  ['verb-first', 'Responsible for 10 desktop apps across 4 sites.'],
  ['xyz-shape', 'Built things for the team.'],
  ['numbers-from-facts', 'Built 99,999 widgets across 4 sites.'],
  ['no-first-person', 'Built 10 desktop apps that I maintain across 4 sites.'],
  ['do-not-say', 'Built 15+ apps across 4 sites.'],
  ['do-not-say', 'Built the ETL with per-row MD5 hash diffs over 17 tables.'],
  ['do-not-say', 'Shipped the media app, live on the App Store with 10 releases.'],
  ['do-not-say', 'Built 10 desktop apps and wrote every line by hand.'],
  ['no-unevidenced-skill', 'Built 10 Kubernetes services across 4 sites.'],
  ['no-unevidenced-skill', 'Built 10 Java services across 4 sites.'],
  ['no-unevidenced-skill', 'Administer Intune for 34 staff in four offices.'],
  ['provider-boundary', 'Administer Microsoft 365 and Active Directory for 34 staff.'],
  ['no-gpa', 'Built 10 apps across 4 sites; GPA 3.8 in the final term.'],
  ['languages', 'Built 10 apps across 4 sites; trilingual, English, French and Arabic.'],
  ['kit-tags', 'Led WireHub v2 with 46 releases over 8 weeks.'],
  ['kit-tags', 'Built the TEMPO time clock with 1,109 Rust tests.'],
];
for (const [id, text] of cases) {
  test(`standard ${id} refuses: ${text.slice(0, 50)}`, () => assert.ok(fails(withBullet(text)).includes(id), `${id} did not fire`));
}

test('the AI-assisted delivery line is required', () => {
  const d = docFor('it');
  d.html = d.html.replace(/AI coding agents|AI-assisted|Claude Code/gi, 'tools');
  assert.ok(fails(d).includes('ai-honesty'));
});

test('a provider-owned system with the provider named is allowed', () => {
  assert.ok(!fails(withBullet('Locked down the mail app in Entra ID with the provider’s approval, limited to one mailbox.')).includes('provider-boundary'));
});

test('layout: two pages, under 95% and overflow are all refused', () => {
  assert.ok(fails(docFor('dev', { layout: { pages: 2, fill: 0.97 } })).includes('one-page-fill'));
  assert.ok(fails(docFor('dev', { layout: { pages: 1, fill: 0.93 } })).includes('one-page-fill'));
  assert.ok(fails(docFor('dev', { layout: { pages: 1, fill: 1.02 } })).includes('one-page-fill'));
  assert.ok(fails(docFor('dev', { layout: null })).includes('one-page-fill'));
});

test('numbersIn ignores digits glued to letters (Manifest V3, 2FA stays 2)', () => {
  assert.deepEqual(numbersIn('Manifest V3, 8,252 commits, 72%'), ['8252', '72']);
});

test('ranking follows the posting: an IT posting puts help desk and backup first', () => {
  const top = rankBullets('it', 'help desk service desk backup disaster recovery').slice(0, 3).map((b) => b.id);
  assert.ok(top.includes('b-helpdesk') && top.includes('b-backup'), top.join(','));
  assert.ok(rankBullets('dev').every((b) => b.families.includes('dev')));
});

test('ATS: one column, standard headings, no tables or images', () => {
  const d = docFor('hybrid');
  assert.ok(!/<table|<img/.test(d.html));
  assert.deepEqual(d.sections.map((s) => s.heading).filter(Boolean), ['Summary', 'Technical Skills', 'Experience', 'Education']);
});

// fit() against a fake measurer: fill grows with bullets and font size
const fakeMeasure = (perBullet, base) => async (html) => {
  const n = (html.match(/<li /g) || []).length;
  const pt = Number(html.match(/font-size: ([\d.]+)pt; line-height/)[1]);
  return { fill: (base + n * perBullet) * (pt / 9.2) };
};
test('fit adds bullets until the page is full, never past 99.5%', async () => {
  const { layout } = await fit('dev', fakeMeasure(0.05, 0.4));
  assert.ok(layout.fill >= 0.95 && layout.fill <= 0.995, `fill ${layout.fill}`);
});
test('fit removes a bullet when the page overflows', async () => {
  const { layout } = await fit('dev', fakeMeasure(0.12, 0.5));
  assert.ok(layout.fill <= 1.0, `fill ${layout.fill}`);
});
test('fit grows the font when bullets run out, inside the readable band', async () => {
  const { layout } = await fit('it', fakeMeasure(0.03, 0.5));
  assert.ok(layout.fontPt <= 9.8 && layout.fontPt >= 8.9);
});

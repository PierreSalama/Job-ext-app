'use strict';
// RESUME ASSEMBLER AND ONE-PAGE LAYOUT (plan v2, chunks D-lite and E).
//
// Picks blocks from the library for a track ('dev' | 'it' | 'hybrid'), ranks the experience bullets
// by priority plus overlap with the posting's words, renders them in Pierre's own résumé style (the
// vault résumés of Oct 2026: Calibri 9.2pt, blue small-caps headings, one column), and FITS the
// page: exactly one Letter page, filled to at least 95%, never spilling to a second page.
//
// Fit loop (Pierre's rule, 2 Dec: "one page filled to the bottom"): add the next-best bullet while
// the page is under 95%; drop the last one if it overflows; then nudge the font size in 0.1pt steps
// inside a readable band (8.9 to 9.8pt) to land between 95% and 99%. measure(html) is injected so
// tests can run without Chrome; tools/resume-samples.mjs passes the real Chrome measurer.

const { BLOCKS, ROLES, CONTACT } = require('./blocks');

const FAMILIES = ['dev', 'it', 'hybrid'];
const PAGE = { widthIn: 7.5, heightIn: 10.28, marginV: 0.36, marginH: 0.5 };
const FILL_MIN = 0.95, FILL_MAX = 0.995, FILL_AIM = 0.975, FONT_MIN = 8.9, FONT_MAX = 9.8;

const of = (kind, family) => BLOCKS.filter((b) => b.kind === kind && b.families.includes(family));

// A keyword counts only as a whole word or phrase: 'ip' must not match "description", nor 'api' "rapid".
const kwHit = (text, k) => new RegExp(`(^|[^a-z0-9])${k.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}(?![a-z0-9])`).test(text);

function rankBullets(family, jobText = '') {
  const t = String(jobText || '').toLowerCase();
  return of('bullet', family).filter((b) => b.role === 'tacel').map((b) => {
    const hits = (b.kw || []).filter((k) => kwHit(t, k)).length;
    return { b, score: (b.priority || 0) + hits * 6 };
  }).sort((x, y) => y.score - x.score).map((x) => x.b);
}

function css(fontPt) {
  return `@page { size: Letter; margin: ${PAGE.marginV}in ${PAGE.marginH}in; }
* { box-sizing: border-box; }
body { font-family: "Calibri", "Carlito", "Helvetica Neue", Arial, sans-serif; font-size: ${fontPt.toFixed(1)}pt; line-height: 1.22; color: #14181d; margin: 0; }
.page { width: ${PAGE.widthIn}in; }
h1 { font-size: 19pt; letter-spacing: 0.4px; margin: 0 0 2px; font-weight: 700; }
.role { font-size: 10pt; font-weight: 600; color: #2b3138; margin: 0 0 3px; }
.contact { font-size: 8.6pt; color: #3a4149; margin: 0; }
.contact a { color: #14457c; text-decoration: none; }
hr { border: 0; border-top: 1.1px solid #99a1aa; margin: 6px 0 5px; }
h2 { font-size: 9.6pt; text-transform: uppercase; letter-spacing: 1.1px; color: #14457c; margin: 8px 0 3px; padding-bottom: 2px; border-bottom: 0.8px solid #c7cdd4; page-break-after: avoid; }
h3 { font-size: 9.8pt; margin: 6px 0 1px; font-weight: 700; page-break-after: avoid; }
.meta { font-size: 8.6pt; font-style: italic; color: #4b535b; margin: 0 0 3px; page-break-after: avoid; }
ul { margin: 2px 0 0; padding-left: 14px; }
li { margin-bottom: 2.5px; page-break-inside: avoid; }
p.skill { margin: 0 0 1.5px; }
p.summary { margin: 0; }
strong { font-weight: 700; color: #0d1116; }
.edu { margin: 2px 0 0; }
@media screen { html { background: #e9ecf2; } body { width: 8.5in; margin: 0 auto; padding: ${PAGE.marginV}in ${PAGE.marginH}in; background: white; } }`;
}

// Build the document model (what the standards check) and its HTML.
function build(family, { jobText = '', bulletCount = 7, ldt = true, fontPt = 9.2 } = {}) {
  if (!FAMILIES.includes(family)) throw new Error(`unknown family ${family}`);
  const headline = of('headline', family)[0];
  const summary = of('summary', family)[0];
  // track-specific skill lines first; the shared AI-tooling line closes the section
  const skills = of('skills', family).sort((x, y) => (x.id === 'sk-ai') - (y.id === 'sk-ai'));
  const ranked = rankBullets(family, jobText);
  const tacel = ranked.slice(0, bulletCount);
  const ldtB = ldt ? of('bullet', family).filter((b) => b.role === 'ldt') : [];
  const edu = of('education', family);
  const sections = [
    { heading: null, items: [headline] },
    { heading: 'Summary', items: [summary] },
    { heading: 'Technical Skills', items: skills },
    { heading: 'Experience', items: [...tacel, ...ldtB] },
    { heading: 'Education', items: edu },
  ];
  const role = (r, items) => items.length ? `<h3>${ROLES[r].org} &middot; ${ROLES[r].title}</h3>
<p class="meta">${ROLES[r].place} &middot; ${ROLES[r].dates}</p>
<p class="meta" style="font-style:normal">${ROLES[r].note}</p>
<ul>${items.map((b) => `<li data-block="${b.id}">${b.text}</li>`).join('\n')}</ul>` : '';
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Pierre Salama Resume</title>
<style>${css(fontPt)}</style></head><body><div class="page">
<h1>${CONTACT.name}</h1>
<p class="role" data-block="${headline.id}">${headline.text}</p>
<p class="contact">${CONTACT.lines.join('<br>')}</p>
<hr>
<h2>Summary</h2>
<p class="summary" data-block="${summary.id}">${summary.text}</p>
<h2>Technical Skills</h2>
${skills.map((s) => `<p class="skill" data-block="${s.id}"><strong>${s.label}:</strong> ${s.text}</p>`).join('\n')}
<h2>Experience</h2>
${role('tacel', tacel)}
${role('ldt', ldtB)}
<h2>Education</h2>
${edu.map((e) => `<p class="edu" data-block="${e.id}">${e.text}</p>${e.detail ? `<p class="edu">${e.detail}</p>` : ''}`).join('\n')}
</div></body></html>`;
  return { family, fontPt, bulletCount, sections, html, blockIds: sections.flatMap((s) => s.items.map((i) => i.id)) };
}

async function fit(family, measure, { jobText = '', ldt = true } = {}) {
  const max = rankBullets(family, jobText).length;
  let n = Math.min(5, max), font = 9.2, doc, fill;
  const at = async (count, pt) => { const d = build(family, { jobText, bulletCount: count, ldt, fontPt: pt }); return { d, f: (await measure(d.html)).fill }; };
  ({ d: doc, f: fill } = await at(n, font));
  // add bullets until the page is at least nearly full
  while (fill < FILL_MIN && n < max) {
    const next = await at(n + 1, font);
    if (next.f > 1.0) break;           // the next bullet would spill: stop here and tune the font
    n += 1; doc = next.d; fill = next.f;
  }
  while (fill > 1.0 && n > 3) { n -= 1; ({ d: doc, f: fill } = await at(n, font)); }
  // tune the font inside the readable band
  // "filled to the bottom" (Pierre): aim for 97.5-99.5%; 95% is only the floor
  for (let i = 0; i < 12 && (fill < FILL_AIM || fill > FILL_MAX); i++) {
    const grow = fill < FILL_AIM;
    const pt = Math.round((font + (grow ? 0.1 : -0.1)) * 10) / 10;
    if (pt < FONT_MIN || pt > FONT_MAX) break;
    const t = await at(n, pt);
    if (grow && t.f > FILL_MAX) break;   // growing would leave no safety margin
    font = pt; doc = t.d; fill = t.f;
  }
  return { doc, layout: { fill, fontPt: font, bulletCount: n } };
}

module.exports = { build, fit, rankBullets, kwHit, FAMILIES, PAGE, FILL_MIN, FILL_MAX, FILL_AIM };

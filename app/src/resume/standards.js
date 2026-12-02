'use strict';
// RESUME WRITING STANDARDS (plan v2, chunk F). One named check per rule, each with its own version.
// Adding or revising a rule means adding or editing a check here and bumping its version; the
// résumé stores STANDARDS_VERSION (the max over all checks) so every document says which rules it
// passed. A résumé is refused unless every check passes.
//
// Sources: Google's X-Y-Z bullet shape (accomplished X, measured by Y, by doing Z), standard ATS
// guidance (single column, standard headings, no tables or images for text), and Pierre's own rules
// relayed 2 Dec 2026 (career export honesty rules, the résumé kit's "do not say" table).
//
// check(doc) gets { family, sections: [{ heading, items: [{ id, kind, text, role? }] }], html,
// corpus? } and returns a list of problems (empty = pass). Text is the block HTML; checks strip tags.

const plain = (s) => String(s || '').replace(/<[^>]+>/g, '').replace(/&middot;/g, '·').replace(/&rsquo;/g, "'")
  .replace(/&amp;/g, '&').replace(/&[a-z]+;/g, ' ').replace(/\s+/g, ' ').trim();
const bullets = (doc) => doc.sections.flatMap((s) => s.items.filter((i) => i.kind === 'bullet'));
const prose = (doc) => doc.sections.flatMap((s) => s.items.filter((i) => ['bullet', 'summary', 'headline', 'skills'].includes(i.kind)));

// verbs a bullet may open with (present for ongoing duties, past for finished work)
const VERBS = new Set(['led', 'built', 'designed', 'design', 'owned', 'own', 'run', 'ran', 'directed', 'specified', 'administer',
  'authored', 'stood', 'documented', 'fixed', 'locked', 'set', 'drafted', 'co-founded', 'maintain', 'maintained', 'support',
  'supported', 'shipped', 'build', 'lead', 'direct', 'ship', 'document', 'reset', 'rebuilt', 'implemented', 'automated', 'migrated', 'delivered', 'created', 'developed', 'wrote', 'audited']);

// Pierre's résumé kit, "DO NOT SAY", plus the claims the career export contradicts (2 Dec 2026).
const DO_NOT_SAY = [
  [/\b15\s*\+\s*(production\s+)?apps?\b|\b14 production\b/i, 'it is 10 desktop apps and 8 services'],
  [/~\s*50\b|\b50 (sage|erp) tables\b|\bfifty\b.*tables/i, 'the ETL mirrors 17 ERP tables'],
  [/\bmd5\b|hash diffs?\b|per-row hash/i, 'the hash never matched; it is a full hourly mirror with a deletion reaper'],
  [/designed (and maintain )?the (shared )?(component )?template|template i (designed|built)/i, 'a colleague created the template repo; say "maintain the shared skeleton"'],
  [/app store/i, 'the iOS app is sideloaded, not on the App Store'],
  [/\bfirst (hire|developer)\b/i, 'one of the first in-house developers'],
  [/electron\s*\/\s*react/i, 'the Electron renderers are vanilla JS'],
  [/wrote every line|hand-?(coded|written|wrote)|single-?handedly/i, 'code since 2026-04 is AI-assisted: designed, directed, tested, shipped and owned'],
  [/self-healing/i, 'say "monitored with alerting"'],
  [/(local|self-hosted) llm|ollama/i, 'production uses Anthropic and OpenAI'],
  [/bounce rate|inquiries\s*\+|\+\s*\d+%\s*inquir|google position/i, 'the export has no measured business outcome'],
  [/developer since 2024/i, 'the developer role starts January 2025'],
];

// skills the matrix rates "no" (never claimed), plus ones it says not to claim (Docker, C#, bare Azure)
const NO_SKILLS = [
  ['Java', /\bjava\b(?!\s*script)/i], ['Go', /\bgolang\b|\bgo \(/i], ['PHP', /\bphp\b/i], ['Kotlin', /\bkotlin\b/i], ['Swift', /\bswift\b/i],
  ['C++', /c\+\+/i], ['C#', /c#/i], ['.NET', /\.net\b/i], ['Angular', /\bangular/i], ['Vue', /\bvue\b/i], ['Svelte', /\bsvelte\b/i],
  ['Django', /\bdjango\b/i], ['Flask', /\bflask\b/i], ['FastAPI', /\bfastapi\b/i], ['Spring', /\bspring boot\b|\bspring framework\b/i],
  ['React Native', /react native/i], ['Flutter', /\bflutter\b/i], ['AWS', /\baws\b|amazon web services/i], ['Google Cloud', /\bgcp\b|google cloud/i],
  ['Kubernetes', /\bkubernetes\b|\bk8s\b/i], ['Terraform', /\bterraform\b/i], ['Ansible', /\bansible\b/i], ['GitLab CI', /\bgitlab\b/i],
  ['Jenkins', /\bjenkins\b/i], ['Azure DevOps', /azure devops/i], ['MongoDB', /\bmongo/i], ['Redis', /\bredis\b/i], ['Kafka', /\bkafka\b/i],
  ['Datadog', /\bdatadog\b/i], ['Grafana', /\bgrafana\b/i], ['Prometheus', /\bprometheus\b/i], ['Intune', /\bintune\b/i],
  ['Power Platform', /power (platform|automate|apps|bi)\b/i], ['VMware', /\bvmware\b/i], ['Cisco', /\bcisco\b/i], ['Ubiquiti', /\bubiquiti\b/i],
  ['Fortinet', /\bfortinet\b|\bfortigate\b/i], ['pfSense', /\bpfsense\b/i], ['ITIL', /\bitil\b/i], ['ServiceNow', /\bservicenow\b/i], ['Jira', /\bjira\b/i],
  ['macOS', /\bmacos\b|\bmac os\b/i], ['Docker', /\bdocker\b/i], ['Azure (infrastructure)', /\bazure\b(?!\s*(ad|active directory))/i],
];

// systems the outside IT provider owns: Pierre may not be said to administer or configure them
const PROVIDER_OWNED = /microsoft 365|\bm365\b|office 365|entra|active directory|\bdns\b|firewall|\bvpn\b|switch(es|ing)\b|wi-?fi|exchange/i;
const ADMIN_VERB = /\b(administer(ed|s)?|configur(ed|e|es)|managed?|manages|owns?|engineered)\b/i;

// internal product names (kit GENERIC: keep out) and anything that looks like a customer or secret
const INTERNAL_NAMES = /\b(wirehub|bartley|shipworks|office-?hq|tech-?portal|shipstatus(pro)?|qmstudio|tempo|trackit|device hub|tacel flow|ncr management)\b/i;
const SECRETISH = /\b(?:\d{1,3}\.){3}\d{1,3}\b|\b[a-f0-9]{24,}\b|password\s*[:=]|api[_ -]?key\s*[:=]/i;

const STANDARD_HEADINGS = new Set(['summary', 'technical skills', 'skills', 'experience', 'education', 'languages', 'projects']);

function numbersIn(text) {
  return (plain(text).match(/(?<![A-Za-z0-9.])\d[\d,]*(?:\.\d+)?/g) || []).map((n) => n.replace(/,/g, '').replace(/\.0+$/, ''));
}
function corpusNumbers(corpus) {
  const set = new Set();
  for (const m of String(corpus || '').matchAll(/\d[\d,]*(?:\.\d+)?/g)) {
    const n = m[0].replace(/,/g, '').replace(/\.$/, '');
    set.add(n); set.add(n.replace(/\.0+$/, ''));
  }
  return set;
}

const CHECKS = [
  { id: 'one-page-fill', version: '1.0.0', title: 'Exactly one page, filled to at least 95%',
    check: (d) => (d.layout ? [
      ...(d.layout.pages == null ? ['the printed PDF page count was not checked'] : d.layout.pages !== 1 ? [`renders to ${d.layout.pages} pages, must be exactly 1`] : []),
      ...(d.layout.fill < 0.95 ? [`page is ${(d.layout.fill * 100).toFixed(1)}% full, must be at least 95%`] : []),
      ...(d.layout.fill > 1.0 ? [`content overflows the page (${(d.layout.fill * 100).toFixed(1)}%)`] : []),
    ] : ['layout was not measured']) },
  { id: 'verb-first', version: '1.0.0', title: 'Every bullet opens with an action verb',
    check: (d) => bullets(d).filter((b) => !VERBS.has(plain(b.text).split(/[\s,]/)[0].toLowerCase()))
      .map((b) => `${b.id}: opens with "${plain(b.text).split(' ')[0]}"`) },
  { id: 'xyz-shape', version: '1.0.0', title: 'X-Y-Z: what was done, a true measure, and how',
    // every bullet carries a measure (a number from the export) and a "how" (method or scope words)
    check: (d) => bullets(d).filter((b) => !/\d|\b(one|two|three|four|five|six|seven|eight|nine|ten|every|each)\b/i.test(plain(b.text)) || !/\b(with|by|from|through|using|over|across|in|for|to)\b|:/.test(plain(b.text)))
      .map((b) => `${b.id}: needs a measure and a "how"`) },
  { id: 'numbers-from-facts', version: '1.0.0', title: 'A number appears only where the career export states it',
    check: (d) => {
      if (!d.corpus) return ['career-export corpus not loaded, so numbers cannot be checked'];
      const known = corpusNumbers(d.corpus);
      return prose(d).flatMap((b) => numbersIn(b.text).filter((n) => !known.has(n)).map((n) => `${b.id}: "${n}" is not in the career export`));
    } },
  { id: 'no-first-person', version: '1.0.0', title: 'No first person',
    check: (d) => prose(d).filter((b) => /\b(i|me|my|mine|we|our|us)\b/i.test(plain(b.text).replace(/\bI\/O\b/g, ''))).map((b) => `${b.id}: first person`) },
  { id: 'do-not-say', version: '1.0.0', title: 'Nothing the résumé kit or the export contradicts',
    check: (d) => { const t = plain(d.html); return DO_NOT_SAY.filter(([rx]) => rx.test(t)).map(([rx, why]) => `matches ${rx}: ${why}`); } },
  { id: 'no-unevidenced-skill', version: '1.0.0', title: 'Never a skill the matrix rates "no"',
    check: (d) => { const t = plain(d.html); return NO_SKILLS.filter(([, rx]) => rx.test(t)).map(([name]) => `claims ${name}, rated "no" (or not to be claimed) in the skills matrix`); } },
  { id: 'provider-boundary', version: '1.0.0', title: 'Provider-owned systems are never "administered"',
    check: (d) => prose(d).filter((b) => { const t = plain(b.text); return PROVIDER_OWNED.test(t) && ADMIN_VERB.test(t) && !/provider/i.test(t); })
      .map((b) => `${b.id}: says it administers a system the outside IT provider owns`) },
  { id: 'ai-honesty', version: '1.0.0', title: 'AI-assisted delivery is stated',
    check: (d) => (/\bai coding agents|ai-assisted|claude code/i.test(plain(d.html)) ? [] : ['the résumé never says the code is AI-assisted']) },
  { id: 'no-gpa', version: '1.0.0', title: 'No GPA unless a posting asks for it',
    check: (d) => (/\bgpa\b|\b[1-4]\.\d{1,2}\s*\/\s*4(\.\d+)?\b|grade point/i.test(plain(d.html)) ? ['shows a GPA'] : []) },
  { id: 'languages', version: '1.0.0', title: 'Spoken languages: English and French only',
    check: (d) => (/\barabic\b|trilingual/i.test(plain(d.html)) ? ['lists Arabic or "trilingual", which only the 2024 résumés say'] : []) },
  { id: 'kit-tags', version: '1.0.0', title: 'No PRIVATE block, no internal product names, no secrets',
    check: (d) => [
      ...prose(d).filter((b) => b.tag === 'PRIVATE').map((b) => `${b.id}: PRIVATE block on paper`),
      ...(INTERNAL_NAMES.test(plain(d.html)) ? [`internal product name: ${plain(d.html).match(INTERNAL_NAMES)[0]}`] : []),
      ...(SECRETISH.test(plain(d.html)) ? ['something that looks like an address, key or password'] : []),
    ] },
  { id: 'ats-safe', version: '1.0.0', title: 'ATS-safe: one column, standard headings, no tables or images',
    check: (d) => [
      ...(/<table|<img|<svg|column-count|display:\s*grid/i.test(d.html) ? ['uses a table, image, SVG or multi-column layout'] : []),
      ...d.sections.filter((s) => s.heading && !STANDARD_HEADINGS.has(s.heading.toLowerCase())).map((s) => `non-standard heading "${s.heading}"`),
    ] },
  { id: 'dates', version: '1.0.0', title: 'Consistent dates; Tacel shows January 2024 (Pierre, 2 Dec)',
    check: (d) => {
      const metas = (d.html.match(/class="meta">([^<]+)/g) || []).map((m) => m.replace(/^class="meta">/, ''));
      const bad = metas.filter((m) => !/((January|February|March|April|May|June|July|August|September|October|November|December) )?\d{4} to (Present|((January|February|March|April|May|June|July|August|September|October|November|December) )?\d{4})/.test(m));
      return [...bad.map((m) => `date not in "Month YYYY to Present" form: ${m}`),
        ...(/Tacel/.test(d.html) && !/January 2024 to Present/.test(d.html) ? ['Tacel must show January 2024 to Present until Pierre settles the start date'] : [])];
    } },
];

const STANDARDS_VERSION = CHECKS.map((c) => c.version).sort().pop();

function runStandards(doc) {
  const results = CHECKS.map((c) => {
    let problems;
    try { problems = c.check(doc); } catch (e) { problems = [`check crashed: ${e.message}`]; }
    return { id: c.id, version: c.version, title: c.title, pass: problems.length === 0, problems };
  });
  return { version: STANDARDS_VERSION, pass: results.every((r) => r.pass), results };
}

module.exports = { CHECKS, STANDARDS_VERSION, runStandards, plain, numbersIn, corpusNumbers };

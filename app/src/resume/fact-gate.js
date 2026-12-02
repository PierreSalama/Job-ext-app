'use strict';
// THE FACT GATE: a tailored résumé may only say what Pierre's own facts already say.
//
// Pierre, 2 Dec 2026: tailor a résumé to every job, "from his real facts only. No invented skills,
// titles, dates or numbers, only reorder, emphasise and choose wording". The prompt already says
// so (write_resume, prompts.tailorResume), and a model that is told "invent nothing" still writes
// "Kubernetes" when the posting asks for it. This is the deterministic check behind the prompt:
// a résumé that names a skill, an employer, a job title or a number the facts do not contain is
// REFUSED and never written to disk, the same contract as the voice check.
//
// THE FACTS, AND WHAT IS DELIBERATELY NOT ONE
//   his résumé on file and the authored résumé, the role-family base résumés he approved,
//   his profile (summary, skills, headline, education, contact), the career export when it exists,
//   and documents.confirmedFacts: lines he confirmed by hand ("HTML", "degree covered machine learning").
//   NOT the answer bank. Measured 2 Dec 2026: it says "3 years" for Java, C#, Kubernetes, TIBCO and
//   Drupal, and "Java: 0" elsewhere. Those rows were typed onto forms, not stated by him, and a gate
//   that trusted them would wave through exactly the inventions it exists to stop.
//
// FAILS CLOSED on skills, numbers, employers and titles, because a false "pass" puts an invented
// claim in front of an employer, and a false "refuse" only costs a rewrite.

const fs = require('fs');
const path = require('path');

// Skills, tools and platforms a résumé can claim. Each rx is tested against BOTH the résumé and the
// facts, so synonyms live in one alternation ("postgres" and "postgresql" are one claim). Words that
// are also ordinary English ("go", "spring", "exchange", "express") are matched only in a form
// that is unambiguous.
const VOCAB = [
  ['JavaScript', /\bjavascript\b/], ['TypeScript', /\btypescript\b/], ['Python', /\bpython\b/],
  ['Java', /\bjava\b(?!\s*script)/], ['C#', /c#|\bc sharp\b/], ['C++', /c\+\+/], ['Go', /\bgolang\b|\bgo \(lang/],
  ['Rust', /\brust\b/], ['Ruby', /\bruby\b/], ['Ruby on Rails', /\brails\b/], ['PHP', /\bphp\b/], ['Kotlin', /\bkotlin\b/],
  ['Swift', /\bswift\b/], ['Objective-C', /objective-c/], ['Scala', /\bscala\b/], ['Elixir', /\belixir\b/], ['Perl', /\bperl\b/],
  ['COBOL', /\bcobol\b/], ['MATLAB', /\bmatlab\b/], ['Dart', /\bdart\b/], ['Haskell', /\bhaskell\b/], ['Lua', /\blua\b/],
  ['HTML', /\bhtml5?\b/], ['CSS', /\bcss3?\b/], ['Sass', /\bsass\b|\bscss\b/], ['SQL', /\bsql\b/],
  ['React', /\breact(\.js|js)?\b(?!\s+native)/], ['React Native', /\breact native\b/], ['Angular', /\bangular(js)?\b/],
  ['Vue', /\bvue(\.js|js)?\b/], ['Svelte', /\bsvelte\b/], ['Next.js', /\bnext\.?js\b/], ['Nuxt', /\bnuxt\b/],
  ['Astro', /\bastro\b/], ['Tailwind', /\btailwind\b/], ['Vite', /\bvite\b/], ['Webpack', /\bwebpack\b/], ['Redux', /\bredux\b/],
  ['jQuery', /\bjquery\b/], ['Bootstrap', /\bbootstrap\b/], ['Node.js', /\bnode(\.js|js)?\b/], ['Express', /\bexpress\.?js\b/],
  ['NestJS', /\bnest\.?js\b/], ['Deno', /\bdeno\b/], ['Bun', /\bbun\.sh\b/],
  ['Django', /\bdjango\b/], ['Flask', /\bflask\b/], ['FastAPI', /\bfastapi\b/], ['Spring', /\bspring (boot|framework)\b/],
  ['.NET', /\.net\b|\bdotnet\b|\basp\.net\b/], ['WPF', /\bwpf\b/], ['Laravel', /\blaravel\b/], ['Drupal', /\bdrupal\b/],
  ['WordPress', /\bwordpress\b/], ['Electron', /\belectron\b/], ['Tauri', /\btauri\b/], ['Capacitor', /\bcapacitor\b/],
  ['Flutter', /\bflutter\b/], ['Unity', /\bunity3d\b|\bunity engine\b/], ['Axum', /\baxum\b/],
  ['PostgreSQL', /\bpostgres(ql)?\b/], ['MySQL', /\bmysql\b/], ['SQLite', /\bsqlite\b/], ['SQL Server', /\bsql server\b|\bmssql\b|\bt-sql\b/],
  ['Oracle', /\boracle\b/], ['MongoDB', /\bmongo(db)?\b/], ['Redis', /\bredis\b/], ['DynamoDB', /\bdynamodb\b/],
  ['Cassandra', /\bcassandra\b/], ['Elasticsearch', /\belastic ?search\b/], ['Snowflake', /\bsnowflake\b/], ['Databricks', /\bdatabricks\b/],
  ['Cosmos DB', /\bcosmos ?db\b/], ['Supabase', /\bsupabase\b/], ['Firebase', /\bfirebase\b/],
  ['GraphQL', /\bgraphql\b/], ['gRPC', /\bgrpc\b/], ['Kafka', /\bkafka\b/], ['RabbitMQ', /\brabbitmq\b/], ['Socket.IO', /\bsocket\.io\b/],
  ['Spark', /\bapache spark\b|\bpyspark\b/], ['Airflow', /\bairflow\b/], ['dbt', /\bdbt\b/], ['Pandas', /\bpandas\b/], ['NumPy', /\bnumpy\b/],
  ['TensorFlow', /\btensorflow\b/], ['PyTorch', /\bpytorch\b/], ['scikit-learn', /\bscikit|\bsklearn\b/], ['Hugging Face', /\bhugging ?face\b/],
  ['Machine learning', /\bmachine learning\b|\bml\b/], ['NLP', /\bnlp\b|\bnatural language processing\b/],
  ['LLM', /\bllms?\b|\blarge language models?\b/], ['RAG', /\brag\b|\bretrieval[- ]augmented\b/], ['MLOps', /\bmlops\b|\bllmops\b/],
  ['LangChain', /\blangchain\b/], ['LangGraph', /\blanggraph\b/], ['LlamaIndex', /\bllama ?index\b/], ['Tableau', /\btableau\b/],
  ['Power BI', /\bpower ?bi\b/], ['Power Platform', /\bpower platform\b|\bpower apps\b|\bpower automate\b/], ['Dynamics 365', /\bdynamics 365\b|\bd365\b/],
  ['Salesforce', /\bsalesforce\b/], ['SAP', /\bsap\b/], ['ServiceNow', /\bservicenow\b/],
  ['AWS', /\baws\b|\bamazon web services\b/], ['Lambda', /\blambda\b/], ['S3', /\bs3\b/], ['EC2', /\bec2\b/],
  ['Azure', /\bazure\b/], ['GCP', /\bgcp\b|\bgoogle cloud\b/], ['Cloudflare', /\bcloudflare\b/], ['Vercel', /\bvercel\b/],
  ['Netlify', /\bnetlify\b/], ['Heroku', /\bheroku\b/], ['Docker', /\bdocker\b/], ['Kubernetes', /\bkubernetes\b|\bk8s\b/],
  ['Helm', /\bhelm\b/], ['OpenShift', /\bopenshift\b/], ['Terraform', /\bterraform\b/], ['Ansible', /\bansible\b/],
  ['Puppet', /\bpuppet\b/], ['CloudFormation', /\bcloudformation\b/], ['Jenkins', /\bjenkins\b/], ['GitHub Actions', /\bgithub actions\b/],
  ['GitLab', /\bgitlab\b/], ['Bitbucket', /\bbitbucket\b/], ['Git', /\bgit\b/], ['Jira', /\bjira\b/], ['Confluence', /\bconfluence\b/],
  ['Linux', /\blinux\b|\bubuntu\b|\bdebian\b|\brhel\b|\bcentos\b/], ['Windows Server', /\bwindows server\b/], ['macOS admin', /\bjamf\b/],
  ['PowerShell', /\bpowershell\b/], ['Bash', /\bbash\b|\bshell scripting\b/], ['Active Directory', /\bactive directory\b|\bentra( id)?\b|\bazure ad\b/],
  ['Microsoft 365', /\bmicrosoft 365\b|\boffice 365\b|\bm365\b|\bo365\b/], ['Intune', /\bintune\b/], ['SharePoint', /\bsharepoint\b/],
  ['Exchange', /\bexchange (server|online)\b/], ['SCCM', /\bsccm\b|\bmecm\b/], ['Group Policy', /\bgroup policy\b|\bgpo\b/],
  ['VMware', /\bvmware\b|\bvsphere\b|\besxi\b/], ['Hyper-V', /\bhyper-v\b/], ['Citrix', /\bcitrix\b/], ['Cisco', /\bcisco\b/],
  ['Fortinet', /\bfortinet\b|\bfortigate\b/], ['Palo Alto', /\bpalo alto\b/], ['DNS', /\bdns\b/], ['DHCP', /\bdhcp\b/],
  ['TCP/IP', /\btcp\/ip\b/], ['VPN', /\bvpn\b/], ['Firewall', /\bfirewalls?\b/], ['ITIL', /\bitil\b/],
  ['Okta', /\bokta\b/], ['SAML', /\bsaml\b/], ['OAuth', /\boauth\b/], ['OpenID Connect', /\bopenid\b|\boidc\b/], ['LDAP', /\bldap\b/],
  ['Google Workspace', /\bgoogle workspace\b|\bg ?suite\b/], ['GAM', /\bgam\b/], ['Workato', /\bworkato\b/], ['Zapier', /\bzapier\b/],
  ['Splunk', /\bsplunk\b/], ['Datadog', /\bdatadog\b/], ['Grafana', /\bgrafana\b/], ['Prometheus', /\bprometheus\b/],
  ['New Relic', /\bnew relic\b/], ['Sentry', /\bsentry\b/], ['NinjaOne', /\bninjaone\b/],
  ['Jest', /\bjest\b/], ['Vitest', /\bvitest\b/], ['Mocha', /\bmocha\b/], ['Cypress', /\bcypress\b/], ['Selenium', /\bselenium\b/],
  ['Playwright', /\bplaywright\b/], ['Semgrep', /\bsemgrep\b/], ['Twilio', /\btwilio\b/], ['Stripe', /\bstripe\b/],
  ['SolidWorks', /\bsolidworks\b/], ['AutoCAD', /\bautocad\b/], ['Raspberry Pi', /\braspberry pi\b/], ['Figma', /\bfigma\b/],
  ['Scrum', /\bscrum\b/], ['Kanban', /\bkanban\b/], ['TDD', /\btdd\b|\btest-driven\b/], ['CI/CD', /\bci\/cd\b/],
];

// HTML in, readable lowercase text out (entities decoded, tags dropped).
function plain(s) {
  let t = String(s || '');
  if (/<[a-z!/][^>]*>/i.test(t)) {
    t = t.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ').replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|li|h\d|div)>/gi, '\n').replace(/<[^>]+>/g, ' ');
  }
  t = t.replace(/&middot;/g, '·').replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ').replace(/&rsquo;|&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&[a-z]+;/g, ' ');
  return t.replace(/[’‘]/g, "'").replace(/\s+/g, ' ').trim().toLowerCase();
}

// Every number a résumé states, normalised ("15+" -> "15", "$0" -> "0", "3.8" stays).
function numbersIn(text) {
  const out = new Set();
  for (const m of String(text).matchAll(/\d[\d,]*(?:\.\d+)?/g)) {
    const n = m[0].replace(/,/g, '').replace(/\.0+$/, '');
    if (n) out.add(n);
  }
  return out;
}

// Employer and title from each Experience heading: "<h3>Tacel &middot; Full-Stack Developer</h3>".
function experienceHeadings(html) {
  const s = String(html || '');
  const start = s.search(/<h2[^>]*>\s*(experience|work experience|employment|work history)\s*<\/h2>/i);
  if (start === -1) return [];
  const rest = s.slice(start + 5);
  const nextH2 = rest.search(/<h2[\s>]/i);
  const section = nextH2 === -1 ? rest : rest.slice(0, nextH2);
  const parts = [];
  for (const m of section.matchAll(/<h3[^>]*>([\s\S]*?)<\/h3>/gi)) {
    for (const p of plain(m[1]).split(/\s*·\s*|\s+\|\s+/)) if (p.trim()) parts.push(p.trim());
  }
  return parts;
}

// facts: array of strings (HTML or text). Returns a reusable fact base.
function buildFactBase(texts) {
  const text = (Array.isArray(texts) ? texts : [texts]).map(plain).filter(Boolean).join('\n');
  return { text, numbers: numbersIn(text), size: text.length };
}

// Check a résumé (HTML body or plain text) against the fact base.
// Returns { ok, violations: [{ kind, value }] }.
function checkResume(resume, facts) {
  const violations = [];
  if (!facts || !facts.text) return { ok: false, violations: [{ kind: 'facts', value: 'no facts loaded, so nothing can be verified' }] };
  const body = plain(resume);
  for (const [name, rx] of VOCAB) {
    if (rx.test(body) && !rx.test(facts.text)) violations.push({ kind: 'skill', value: name });
  }
  for (const n of numbersIn(body)) {
    if (!facts.numbers.has(n)) violations.push({ kind: 'number', value: n });
  }
  for (const p of experienceHeadings(resume)) {
    if (!facts.text.includes(p)) violations.push({ kind: 'employer-or-title', value: p });
  }
  return { ok: violations.length === 0, violations };
}

function report(result) {
  if (result.ok) return 'fact check passed';
  const by = {};
  for (const v of result.violations) (by[v.kind] = by[v.kind] || []).push(v.value);
  const lines = ['fact check FAILED, these are not in his facts (résumé, profile, approved bases, career export, confirmed facts):'];
  for (const [k, vs] of Object.entries(by)) lines.push(`  ${k}: ${vs.join(', ')}`);
  lines.push('Remove them, or describe the same real work without them. Never add what he has not done.');
  return lines.join('\n');
}

// ---- loading the facts from a running app --------------------------------------------------------

const MAX_EXPORT_BYTES = 2 * 1024 * 1024;   // pc-health rule: cap every input
const DEFAULT_EXPORT_DIR = 'C:/ProgramData/JAT-Remote/career-export';

function readCareerExport(dir) {
  const out = [];
  let used = 0;
  const walk = (d, depth) => {
    if (depth > 3) return;
    let entries = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { walk(p, depth + 1); continue; }
      if (!/\.(md|txt|json|html?)$/i.test(e.name)) continue;
      let size = 0; try { size = fs.statSync(p).size; } catch { continue; }
      if (used + size > MAX_EXPORT_BYTES) continue;
      try { out.push(fs.readFileSync(p, 'utf8')); used += size; } catch { /* unreadable, skip */ }
    }
  };
  if (dir && fs.existsSync(dir)) walk(dir, 0);
  return { texts: out, bytes: used };
}

const PROFILE_FACT_KEYS = ['fullName', 'firstName', 'lastName', 'email', 'phone', 'city', 'province', 'state', 'country',
  'linkedinUrl', 'githubUrl', 'headline', 'summary', 'skills', 'university', 'degree', 'major', 'educationLevel',
  'tacelStartDate', 'currentJobStartDate', 'primaryProgrammingLanguage', 'aiToolsUsage'];

// db: the app db module. authoredPath: the authored résumé, when this machine has it.
function loadFactSources(db, { authoredPath = null } = {}) {
  const texts = [];
  const sources = [];
  const s = (() => { try { return db.getSettings(); } catch { return {}; } })();
  const rs = s.documents || {};
  const aa = s.autoApply || {};
  try {
    const d = db.defaultDocument('resume');
    const full = d && db.getDocument(d.id, { withText: true });
    if (full && full.textContent) { texts.push(full.textContent); sources.push(`résumé on file (${full.name})`); }
  } catch { /* none */ }
  for (const [fam, id] of Object.entries(aa.resumeByFamily || {})) {
    try {
      const full = id && db.getDocument(id, { withText: true });
      if (full && full.textContent) { texts.push(full.textContent); sources.push(`${fam} base (${full.name})`); }
    } catch { /* missing doc */ }
  }
  if (authoredPath) {
    try { texts.push(fs.readFileSync(authoredPath, 'utf8')); sources.push('authored résumé'); } catch { /* not this machine */ }
  }
  try {
    const p = (aa.profileId && db.listProfiles().find((x) => x.id === aa.profileId)) || db.profileForSource(null);
    const d = p && (p.data || p);
    if (d) {
      const lines = PROFILE_FACT_KEYS.map((k) => (d[k] == null ? '' : Array.isArray(d[k]) ? d[k].join(', ') : String(d[k]))).filter(Boolean);
      if (lines.length) { texts.push(lines.join('\n')); sources.push('profile'); }
    }
  } catch { /* no profile */ }
  const exp = readCareerExport(rs.careerExportDir || DEFAULT_EXPORT_DIR);
  if (exp.texts.length) { texts.push(...exp.texts); sources.push(`career export (${exp.texts.length} file(s))`); }
  if (Array.isArray(rs.confirmedFacts) && rs.confirmedFacts.length) { texts.push(rs.confirmedFacts.join('\n')); sources.push('confirmed facts'); }
  return { facts: buildFactBase(texts), sources };
}

module.exports = { VOCAB, plain, numbersIn, experienceHeadings, buildFactBase, checkResume, report, readCareerExport, loadFactSources, DEFAULT_EXPORT_DIR, MAX_EXPORT_BYTES };

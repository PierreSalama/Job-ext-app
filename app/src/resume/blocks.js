'use strict';
// THE RESUME BLOCK LIBRARY (plan v2, chunk C). Every line a tailored résumé may use, written ONCE
// from Pierre's career export (D:\People\Friends and Family\Pierre\my personal backup\important\
// career-export, 2026-12-02; read-only archive C:\Users\pierr\.claude\career-export-archive\2026-12-02)
// and nothing else. The assembler only reorders and selects these blocks; it never writes new claims.
//
// Rules this file follows (Pierre via the coordinator, 2 Dec 2026):
//   - Honest about AI: code since 2026-04 was written by AI agents under his direction, so the
//     verbs are "led, directed, designed, specified, shipped, owned", never "wrote every line".
//   - The outside IT provider owns Microsoft 365, Entra ID, Active Directory, DNS, firewalls and
//     the network. Pierre specified, verified, documented and ran the 2FA rollout: never "administered".
//   - Never a skill the skills matrix rates "no". Numbers only as the export states them.
//   - Résumé-kit tags: SAFE says anywhere; GENERIC keeps internal product and customer names out
//     (so no WireHub, BARTLEY, ShipWorks, Tech-Portal, TEMPO ...); PRIVATE never appears here at all.
//   - Contradicted claims are gone: no "15+ apps" (10 desktop apps and 8 services), no "~50 ERP
//     tables" (17), no MD5 diffs, no "designed the template", no App Store, no website metrics
//     (the export has no measured business outcome).
//   - LDT appears because his vault résumés already list it (Oct 2026), under the GENERIC tag.
//
// approved:false on every block until Pierre approves them in bulk on the review page.
// families: which résumé track may use the block. priority: higher is placed first.

const SOURCE = 'career-export 2026-12-02';

const BLOCKS = [
  // ---------------- headlines (one per track) ----------------
  { id: 'head-dev', kind: 'headline', families: ['dev'], text: 'Full-Stack Developer &middot; TypeScript, React, Electron, Tauri/Rust, MySQL &middot; CI/CD with release gates &middot; AI-assisted delivery', src: '00-summary pitch 1; 10-skills-matrix', tag: 'SAFE' },
  { id: 'head-it', kind: 'headline', families: ['it'], text: 'IT Support and Systems &middot; Windows, Linux, backup and disaster recovery, two-factor rollout &middot; scripting', src: '00-summary pitch 2', tag: 'SAFE' },
  { id: 'head-hybrid', kind: 'headline', families: ['hybrid'], text: 'Developer and Internal IT &middot; in-house business apps, CI/CD, backup and disaster recovery, two-factor rollout &middot; AI-assisted delivery', src: '00-summary pitch 3', tag: 'SAFE' },

  // ---------------- summaries (one per track) ----------------
  { id: 'sum-dev', kind: 'summary', families: ['dev'], src: '00-summary pitch 1', tag: 'SAFE',
    text: 'Developer who designs, directs, tests and ships in-house business software with AI coding agents (Claude Code, Codex). Sole or primary developer of an internal platform of <strong>10 desktop applications and 8 backend services</strong> used across 4 sites, from the MySQL schema to the release gate, with <strong>8,252 commits over 17 months</strong>. Also the company&rsquo;s internal IT person, so problems get followed from the server to the screen.' },
  { id: 'sum-it', kind: 'summary', families: ['it'], src: '00-summary pitch 2', tag: 'SAFE',
    text: 'The only internal IT person at a company of <strong>about 34 staff in four offices</strong>, working alongside the outside managed-IT provider that owns Microsoft 365, Active Directory and the network. Designed and runs the offsite <strong>backup and disaster-recovery</strong> programme, led the <strong>two-factor and passkey rollout</strong>, and handles daily support, workstation builds and a Linux production server. Also builds the company&rsquo;s in-house apps, so routine IT work gets automated.' },
  { id: 'sum-hybrid', kind: 'summary', families: ['hybrid'], src: '00-summary pitch 3', tag: 'SAFE',
    text: 'Both the sole internal IT person and the developer of the company&rsquo;s in-house applications, so a problem gets followed through the whole chain: from a failing backup or a gap in two-factor sign-in, through the CI pipeline, to the app staff use every day. Shipped <strong>10 desktop applications and 8 services</strong> with AI coding agents and a certified-commit release pipeline while building the <strong>backup/disaster-recovery and two-factor programmes</strong>.' },

  // ---------------- experience bullets, Tacel ----------------
  { id: 'b-platform', kind: 'bullet', role: 'tacel', families: ['dev', 'hybrid'], priority: 95, src: 'kit [SAFE] platform; 00-summary', tag: 'SAFE', kw: ['full stack', 'electron', 'node', 'javascript', 'typescript', 'desktop'],
    text: 'Led an internal platform of <strong>10 desktop applications and 8 backend services</strong> across 4 sites as its sole or primary developer: <strong>8,252 commits</strong> in about 30 repositories over 17 months, 72% co-authored with AI coding agents.' },
  { id: 'b-tauri', kind: 'bullet', role: 'tacel', families: ['dev', 'hybrid'], priority: 90, src: '06-projects #1', tag: 'GENERIC', kw: ['rust', 'tauri', 'react', 'typescript', 'release'],
    text: 'Led development of the operations workspace rebuilt in <strong>Tauri 2, Rust and React</strong> with AI coding agents (718K code lines, 774 test files), shipping <strong>46 tagged releases in 8 weeks</strong>.' },
  { id: 'b-cicd', kind: 'bullet', role: 'tacel', families: ['dev', 'hybrid', 'it'], priority: 92, src: '06-projects #2; 04-devops', tag: 'SAFE', kw: ['ci/cd', 'github actions', 'devops', 'testing', 'pipeline', 'automation'],
    text: 'Designed and drove a shared <strong>GitHub Actions CI/CD pipeline</strong> on self-hosted Windows and Linux runners (137 versions), taking 7 desktop apps from no test step to gated, certified releases; <strong>12 of 12 planted defects caught</strong> in two pilot apps.' },
  { id: 'b-rma', kind: 'bullet', role: 'tacel', families: ['dev'], priority: 80, src: '06-projects #4, #5', tag: 'GENERIC', kw: ['electron', 'mysql', 'desktop', 'testing'],
    text: 'Owned the repair (RMA) receiving, shipping and office apps in <strong>Electron and MySQL</strong>: a 64-table database of about 248,000 rows, 1,190 and 974 commits over 14 months, and 7,960 test cases in the office system.' },
  { id: 'b-portal', kind: 'bullet', role: 'tacel', families: ['dev'], priority: 78, src: '06-projects #3', tag: 'GENERIC', kw: ['electron', 'mysql', 'testing', 'migrations'],
    text: 'Led development of the technicians&rsquo; ticketing portal (<strong>Electron, MySQL</strong>, 27 database migrations): 1,208 commits over 13 months with <strong>8,172 automated tests</strong> in its release gate.' },
  { id: 'b-db', kind: 'bullet', role: 'tacel', families: ['dev', 'hybrid', 'it'], priority: 86, src: '00-summary; 03-it-systems; 10-skills-matrix MySQL', tag: 'SAFE', kw: ['mysql', 'sql', 'database', 'backup'],
    text: 'Run the shared <strong>MySQL 8</strong> production server: 37 schemas, 736 tables and about 11 million rows, with nightly dumps and binary-log copies; restore verified on <strong>1,571 of 1,571 tables</strong>.' },
  { id: 'b-etl', kind: 'bullet', role: 'tacel', families: ['dev', 'hybrid'], priority: 76, src: 'kit [SAFE] ERP and data', tag: 'SAFE', kw: ['python', 'etl', 'sql server', 'data', 'erp'],
    text: 'Own the hourly <strong>Python ETL</strong> that mirrors 17 Sage 300 ERP tables (about 1.9 million rows) from SQL Server into MySQL, with a deletion reaper that has a fault-injection self-test.' },
  { id: 'b-updater', kind: 'bullet', role: 'tacel', families: ['dev'], priority: 70, src: '06-projects #15', tag: 'SAFE', kw: ['node', 'javascript', 'libraries', 'testing'],
    text: 'Authored shared libraries and one hash-pinned auto-updater for the desktop apps (172 commits, 896 test cases), replacing five hand-made updater copies.' },
  { id: 'b-devicehub', kind: 'bullet', role: 'tacel', families: ['dev', 'hybrid', 'it'], priority: 68, src: '06-projects 6.3 Device Hub', tag: 'GENERIC', kw: ['node', 'express', 'rest', 'api', 'printers'],
    text: 'Owned and directed one <strong>Node.js/Express</strong> service that drives the company&rsquo;s printers and scanners over 68 REST endpoints for four apps (1,597 test cases).' },
  { id: 'b-assistant', kind: 'bullet', role: 'tacel', families: ['dev', 'hybrid'], priority: 74, src: '06-projects #11; kit [SAFE] provider interface', tag: 'GENERIC', kw: ['ai', 'llm', 'agents', 'automation'],
    text: 'Directed an in-house AI assistant with Anthropic and OpenAI behind one provider interface, used from the desktop, WhatsApp and Discord: <strong>719 model calls</strong> in November 2026 and 5,322 scheduled routine runs since June 2026.' },
  { id: 'b-aipractice', kind: 'bullet', role: 'tacel', families: ['dev', 'hybrid'], priority: 72, src: '00-summary AI; 05-data-ai', tag: 'SAFE', kw: ['ai', 'claude', 'agents', 'automation'],
    text: 'Run an AI-assisted engineering practice: <strong>784 Claude Code and Codex sessions</strong> since June 2026, 72 written agent skills and 12 scheduled tasks, behind release gates that keep agent output reviewable.' },
  { id: 'b-interview', kind: 'bullet', role: 'tacel', families: ['dev'], priority: 60, src: '06-projects #8; 01-timeline', tag: 'GENERIC', kw: ['hiring', 'interview', 'mentoring'],
    text: 'Specified and directed a co-op hiring and live technical-interview platform (538 commits in 6.5 weeks, 8 coding problems, 60 tables) and ran the co-op technical interviews.' },
  { id: 'b-website', kind: 'bullet', role: 'tacel', families: ['dev'], priority: 58, src: '06-projects #10', tag: 'SAFE', kw: ['next.js', 'website', 'vercel', 'react'],
    text: 'Built the management, publishing and analytics chain for the company&rsquo;s bilingual <strong>Next.js</strong> website (433 commits), with releases to Vercel.' },

  // IT bullets
  { id: 'b-backup', kind: 'bullet', role: 'tacel', families: ['it', 'hybrid', 'dev'], priority: 94, src: '06-projects #9; 03-it-systems', tag: 'SAFE', kw: ['backup', 'disaster recovery', 'restore', 'windows server', 'hyper-v'],
    text: 'Designed and run the offsite <strong>backup and disaster-recovery</strong> programme for two production servers (Comet Backup to cloud storage): <strong>10 of 10 restore scenarios</strong> passed and a domain-controller disk image booted as a VM.' },
  { id: 'b-mfa', kind: 'bullet', role: 'tacel', families: ['it', 'hybrid'], priority: 93, src: '06-projects #14; 10-skills-matrix MFA', tag: 'SAFE', kw: ['mfa', '2fa', 'security', 'entra', 'identity', 'passkey'],
    text: 'Led a company-wide <strong>two-factor and passkey rollout</strong> alongside the IT provider: tracked 35 people through 4 reminder waves, specified and ordered 7 hardware keys, and reached <strong>20 of 28 people</strong> set up (6 on hardware keys).' },
  { id: 'b-helpdesk', kind: 'bullet', role: 'tacel', families: ['it', 'hybrid'], priority: 91, src: '00-summary pitch 2; 03-it-systems', tag: 'SAFE', kw: ['help desk', 'support', 'ticketing', 'service desk', 'end user'],
    text: 'Support about 34 staff in four offices as the sole internal IT person: <strong>175 shared helpdesk tickets</strong> (71 as the assigned technician) and 49 in-app help requests, escalating to the managed-IT provider where it owns the system.' },
  { id: 'b-workstations', kind: 'bullet', role: 'tacel', families: ['it'], priority: 84, src: '03-it-systems; 10-skills-matrix Windows desktops', tag: 'SAFE', kw: ['windows', 'desktop support', 'imaging', 'hardware', 'laptops'],
    text: 'Build and reissue <strong>Windows workstations</strong> from a 7-phase build runbook (antivirus, remote-support agent, updates); reset field laptops, set up the boardroom PC, and replaced SSDs and a laptop screen.' },
  { id: 'b-linux', kind: 'bullet', role: 'tacel', families: ['it', 'hybrid'], priority: 88, src: '03-it-systems; 10-skills-matrix Linux', tag: 'SAFE', kw: ['linux', 'server', 'nginx', 'systemd', 'ssh'],
    text: 'Administer the <strong>AlmaLinux</strong> production server over SSH: MySQL 8, nginx, pm2 and systemd services, LVM snapshots and a CI runner as a service; recovered the kernel after a failed agent install.' },
  { id: 'b-network-docs', kind: 'bullet', role: 'tacel', families: ['it'], priority: 80, src: '03-it-systems; 10-skills-matrix networking', tag: 'SAFE', kw: ['documentation', 'network', 'runbooks', 'ip'],
    text: 'Documented the estate for the team and the provider: a <strong>network diagram</strong> of 4 sites, 14 subnets and 78 hosts, an IP map of 145 hosts, and runbooks for restores, builds, two-factor and onboarding.' },
  { id: 'b-ad-audit', kind: 'bullet', role: 'tacel', families: ['it'], priority: 78, src: '03-it-systems; 10-skills-matrix AD, Group Policy', tag: 'SAFE', kw: ['active directory', 'group policy', 'audit', 'windows'],
    text: 'Ran a read-only <strong>Active Directory</strong> audit (128 computer objects, about 76 stale) for the provider to clean up, and wrote the Group Policy steps the provider applied, then verified them on a PC.' },
  { id: 'b-entra', kind: 'bullet', role: 'tacel', families: ['it'], priority: 66, src: '10-skills-matrix Azure; 03-it-systems', tag: 'SAFE', kw: ['entra', 'exchange online', 'microsoft 365', 'security'],
    text: 'Locked down the company&rsquo;s mail-sending app registration in <strong>Entra ID and Exchange Online</strong> with the provider&rsquo;s approval: removed an over-privileged unused registration and limited the mailer to one mailbox.' },
  { id: 'b-buildserver', kind: 'bullet', role: 'tacel', families: ['it', 'hybrid'], priority: 70, src: 'kit [SAFE] CI/CD; 06-projects 6.3', tag: 'SAFE', kw: ['windows server', 'build server', 'ci/cd'],
    text: 'Stood up a dedicated Windows build server with 5 self-hosted runners replacing 10 per-repo runners on a workstation, plus a separate test machine.' },
  { id: 'b-secrets', kind: 'bullet', role: 'tacel', families: ['it', 'hybrid'], priority: 74, src: '06-projects 6.3 secrets programme; 04-devops', tag: 'SAFE', kw: ['security', 'secrets', 'github', 'hardening'],
    text: 'Ran a secrets-infrastructure programme: hardened the GitHub organisation (2FA required), inventoried 48 items, wrote a 7-phase remediation plan, and added gitleaks and semgrep gates to CI.' },
  { id: 'b-dbfix', kind: 'bullet', role: 'tacel', families: ['it', 'hybrid', 'dev'], priority: 64, src: '06-projects 6.3 database reliability', tag: 'SAFE', kw: ['mysql', 'performance', 'reliability'],
    text: 'Fixed memory exhaustion on the production database by giving each app one connection pool and moving the CI runner off the database server.' },
  { id: 'b-printers', kind: 'bullet', role: 'tacel', families: ['it'], priority: 62, src: '10-skills-matrix printers', tag: 'SAFE', kw: ['printers', 'scanners', 'hardware', 'support'],
    text: 'Set up scan-to-email, two Canon scan stations and four label printers, and cleaned the scan destinations from 57 to 51.' },
  { id: 'b-onboarding', kind: 'bullet', role: 'tacel', families: ['it'], priority: 56, src: '10-skills-matrix onboarding', tag: 'SAFE', kw: ['onboarding', 'offboarding', 'accounts'],
    text: 'Drafted the onboarding and offboarding checklists and ran the first offboarding with them in November 2026.' },

  // ---------------- LDT (vault résumés list it; GENERIC: no product name) ----------------
  { id: 'b-ldt-clock', kind: 'bullet', role: 'ldt', families: ['dev', 'hybrid', 'it'], priority: 50, src: '06-projects #7; kit [GENERIC] TEMPO', tag: 'GENERIC', kw: ['rust', 'react', 'raspberry pi', 'hardware', 'iot'],
    text: 'Built, with AI coding agents, the venture&rsquo;s time-clock product: a <strong>Rust</strong> server, React kiosk, card-reader helper and Raspberry Pi 5 target (559 commits in 6 months, 1,109 Rust tests), including its code-defined enclosure.' },

  // ---------------- skills lines (only "yes"/"some" in the matrix, worded to their caveats) ----------------
  { id: 'sk-dev-lang', kind: 'skills', families: ['dev', 'hybrid'], label: 'Languages', text: '<strong>TypeScript</strong>, <strong>JavaScript (Node.js)</strong>, SQL, HTML/CSS, Python (scripts, ETL), Rust (AI-assisted)', src: '10-skills-matrix s1', tag: 'SAFE' },
  { id: 'sk-dev-fw', kind: 'skills', families: ['dev', 'hybrid'], label: 'Frameworks', text: '<strong>React</strong>, Next.js, <strong>Electron</strong>, Tauri 2, Hono, Express, Chrome extensions (Manifest V3)', src: '10-skills-matrix s2', tag: 'SAFE' },
  { id: 'sk-dev-data', kind: 'skills', families: ['dev', 'hybrid'], label: 'Data', text: '<strong>MySQL 8</strong> (schemas, migrations, restores), SQLite, SQL Server (ETL reads), PostgreSQL (light)', src: '10-skills-matrix s5', tag: 'SAFE' },
  { id: 'sk-dev-delivery', kind: 'skills', families: ['dev', 'hybrid'], label: 'Delivery', text: '<strong>GitHub Actions</strong> on self-hosted runners, Playwright, Vitest, cargo test, gitleaks, semgrep, Vercel, Inno Setup installers', src: '10-skills-matrix s4; s9', tag: 'SAFE' },
  { id: 'sk-ai', kind: 'skills', families: ['dev', 'hybrid', 'it'], label: 'AI tooling', text: 'Claude Code, Codex, Model Context Protocol, multi-provider LLM integration (Anthropic, OpenAI)', src: '10-skills-matrix s8', tag: 'SAFE' },
  { id: 'sk-it-support', kind: 'skills', families: ['it', 'hybrid'], label: 'Support', text: '<strong>Help desk and ticketing</strong>, Windows desktop builds and reissues, printers and scanners, hardware repair, remote support (Atera, RustDesk)', src: '10-skills-matrix s7, s8', tag: 'SAFE' },
  { id: 'sk-it-systems', kind: 'skills', families: ['it', 'hybrid'], label: 'Systems', text: '<strong>Linux</strong> (AlmaLinux, nginx, systemd, pm2), Windows Server file and backup host, Hyper-V restore tests, <strong>Comet Backup</strong> to cloud storage', src: '10-skills-matrix s3, s7', tag: 'SAFE' },
  { id: 'sk-it-identity', kind: 'skills', families: ['it', 'hybrid'], label: 'Identity and security', text: '<strong>Two-factor and passkeys</strong>, Microsoft 365 and Entra ID (user, licence and app-registration side, with the provider), Active Directory audits, ESET, secrets hygiene', src: '10-skills-matrix s7, s8', tag: 'SAFE' },
  { id: 'sk-it-scripting', kind: 'skills', families: ['it'], label: 'Scripting and data', text: 'PowerShell, Bash, Python, SQL, MySQL 8, JavaScript/TypeScript (in-house apps)', src: '10-skills-matrix s1, s5', tag: 'SAFE' },

  // ---------------- education ----------------
  { id: 'edu-tmu', kind: 'education', families: ['dev', 'it', 'hybrid'], src: '12-my-answers-filled group 3', tag: 'SAFE',
    text: '<strong>Honours Bachelor of Science, Computer Science</strong> &middot; Toronto Metropolitan University (formerly Ryerson), Toronto ON &middot; 2020 to 2024',
    detail: 'Coursework: Data Structures and Algorithms, Databases, Computer Networks, Operating Systems, Machine Learning, Web Development, Project Management' },
];

// The employer lines. Tacel's start date is a conflict only Pierre can settle (ROE: 2024-04-01 as
// Technical Support Specialist; his own form instruction: January 2024; systems: software from
// 2025-01). Per his explicit 2 Dec instruction, January 2024 stays until he says otherwise, and
// the title line says when the software and IT work began instead of picking a 2024 title.
const ROLES = {
  tacel: { org: 'Tacel Ltd.', title: 'IT/Software Applications Developer', place: 'Toronto, ON', dates: 'January 2024 to Present', note: 'Software and internal IT since January 2025' },
  ldt: { org: 'Legacy Delta Technologies', title: 'Co-founder and Software Engineer', place: 'Toronto, ON', dates: '2025 to Present', note: 'Three-person venture' },
};

const CONTACT = {
  name: 'Pierre Salama',
  lines: [
    'Toronto, ON, Canada &middot; (647) 963-7745 &middot; pierresalama115@gmail.com',
    '<a href="https://www.linkedin.com/in/pierre-salama">linkedin.com/in/pierre-salama</a> &middot; <a href="https://github.com/PierreSalama">github.com/PierreSalama</a> &middot; <a href="https://pierresalama.com">pierresalama.com</a> &middot; English and French',
    'Canadian citizen, authorized to work in Canada, no sponsorship required',
  ],
};

module.exports = { BLOCKS, ROLES, CONTACT, SOURCE };

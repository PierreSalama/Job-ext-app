'use strict';
// ============================================================================
//  JAT v11 — document tools (AI Apply chunk 6)
//
//  Writing the two documents that actually go to an employer: a résumé tailored to one posting,
//  and a cover letter. Both pass through the voice check, and the check is a GATE — a document
//  that fails is not written to disk at all, so a failing draft can never be attached by a later
//  step that forgets to look.
//
//  THE RÉSUMÉ IS A BODY, NOT A WHOLE FILE
//  Pierre's résumé styling lives in the <head> of portfolio-site/resume/resume-2026.html and is
//  shared by every application. The agent writes only the <body>; the head is prepended here. That
//  is exactly the pipeline used by hand overnight, and it means the agent cannot accidentally
//  redesign the résumé while tailoring it.
//
//  ONE FOLDER PER APPLICATION, mirroring what already exists on disk:
//      Desktop/important/resume/2026/applications/<slug>/
//          body.html          what the agent wrote
//          render.html        head + body, the file Chrome prints
//          <Name>.pdf         the artefact that gets attached
//          cover-letter.txt
// ============================================================================

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { voiceCheck, report } = require('../voice-check');
const factGate = require('../../resume/fact-gate');
const cdp = require('../../browser/cdp');

let log = { info() {}, warn() {}, error() {} };
try { log = require('../../logger').scope('ai:tools:documents'); } catch { /* usable outside the app */ }

// WHERE THE RESUME STYLING COMES FROM.
//
// This was one absolute path on Pierre's PC: F:/GITHUB/Perosnal/portfolio-site/resume/... . The
// server laptop has no such drive, so `write_resume` threw ENOENT on the one machine this system
// exists to run on. Caught by the first real application from the laptop, twelve green end-to-end
// runs after the tool was written, because every one of those ran here where the file happens to be.
//
// The styling now SHIPS WITH THE APP. The authored copy in the portfolio repo stays first when it
// is present, so editing the real résumé still updates what the agent produces on this machine.
const BUNDLED_TEMPLATE = path.join(__dirname, '..', 'resume-template.html');
const AUTHORED_TEMPLATE = 'F:/GITHUB/Perosnal/portfolio-site/resume/resume-2026.html';
function defaultTemplate() {
  // An override exists so the machine that HAS the authored copy can still exercise the path taken
  // by the machine that does not. Without it the bundled template is only ever proven by the
  // laptop, in production, which is how the missing template reached production in the first place.
  const forced = process.env.JAT_RESUME_TEMPLATE;
  if (forced) return forced === 'bundled' ? BUNDLED_TEMPLATE : forced;
  try { if (fs.existsSync(AUTHORED_TEMPLATE)) return AUTHORED_TEMPLATE; } catch { /* not this machine */ }
  return BUNDLED_TEMPLATE;
}
const RESUME_TEMPLATE = defaultTemplate();
const APPLICATIONS_ROOT = path.join(os.homedir(), 'Desktop', 'important', 'resume', '2026', 'applications');

const slugify = (s) => String(s || '')
  .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'application';

// The <head> of the shared résumé, up to and including <html>/<head> but stopping before <body>.
function resumeHead(templatePath = RESUME_TEMPLATE) {
  let raw;
  try { raw = fs.readFileSync(templatePath, 'utf8'); }
  catch (e) {
    // Never fail the application over styling. A plain résumé beats no résumé, and the run that
    // found this spent thirteen steps and 134k characters before giving up on a missing stylesheet.
    if (templatePath !== BUNDLED_TEMPLATE) {
      log.warn(`résumé template ${templatePath} unreadable (${e.message}), using the bundled one`);
      return resumeHead(BUNDLED_TEMPLATE);
    }
    throw e;
  }
  const i = raw.search(/<body\b/i);
  if (i === -1) throw new Error(`no <body> in the résumé template at ${templatePath}`);
  return raw.slice(0, i);
}

// ONE attempt at printing. Resolves with the byte count, or 0 when Chrome did nothing.
function renderPdfOnce(chrome, htmlPath, pdfPath, { timeoutMs, headlessFlag, profileDir }) {
  return new Promise((resolve, reject) => {
    try { fs.rmSync(pdfPath, { force: true }); } catch { /* a stale file must not pass as success */ }
    const started = Date.now();
    const child = spawn(chrome, [
      headlessFlag, '--disable-gpu', '--no-pdf-header-footer',
      `--user-data-dir=${profileDir}`,
      `--print-to-pdf=${pdfPath}`, htmlPath,
    ], { windowsHide: true });
    let err = '';
    const timer = setTimeout(() => { try { child.kill(); } catch {} reject(new Error('PDF render timed out')); }, timeoutMs);
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', () => {
      clearTimeout(timer);
      // Chrome exits 0 while writing nothing, so trust the FILE and never the exit code.
      let size = 0;
      try { size = fs.statSync(pdfPath).size; } catch { /* stays 0 */ }
      resolve({ size, ms: Date.now() - started, err: err.trim() });
    });
  });
}

// RETRY, because a single attempt is not evidence of anything on this machine.
//
// Measured on the laptop 2026-09-08, printing the SAME html to the SAME destination three times in
// a row with nothing changed between attempts:
//
//     attempt 1: exit=0 bytes=0      in  996ms
//     attempt 2: exit=0 bytes=30579  in 7263ms
//     attempt 3: exit=0 bytes=0      in  594ms
//
// Chrome reports success and writes nothing, with EMPTY stderr, roughly two times in three. The
// failures come back in under a second and the success takes seven or more, so Chrome is not even
// starting the print on a failed attempt. I have not root-caused why. What is certain is that the
// old code took one swing and reported "PDF was not written (0 bytes)" with no explanation, and
// that a résumé is the thing the whole application hangs on.
//
// So try several times, vary the headless flag across attempts in case the failure is specific to
// one of them, and give every attempt its own throwaway profile so no two can collide. A retry is
// the right shape regardless of the cause: a subprocess that exits 0 having done nothing has told
// us nothing, and asking again is cheap next to losing the application.
function renderPdf(htmlPath, pdfPath, { timeoutMs = 60000, attempts = 4 } = {}) {
  const chrome = cdp.findChrome();
  if (!chrome) throw new Error('Chrome not found, so no PDF can be rendered');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'jat-pdf-'));
  return (async () => {
    const tried = [];
    try {
      for (let i = 0; i < attempts; i++) {
        const r = await renderPdfOnce(chrome, htmlPath, pdfPath, {
          timeoutMs,
          // Alternate: --headless is the alias, --headless=new names the mode explicitly.
          headlessFlag: i % 2 === 0 ? '--headless' : '--headless=new',
          profileDir: path.join(base, `p${i}`),
        });
        if (r.size >= 1000) {
          if (i > 0) log.warn(`PDF rendered on attempt ${i + 1} of ${attempts} (earlier attempts wrote nothing)`);
          return r.size;
        }
        tried.push(`#${i + 1} ${r.size}b/${r.ms}ms${r.err ? ' ' + r.err.slice(0, 80) : ''}`);
        await new Promise((r2) => setTimeout(r2, 400));
      }
    } finally {
      try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* temp profiles, best effort */ }
    }
    throw new Error(`PDF was not written after ${attempts} attempts: ${tried.join('; ')}`);
  })();
}

// The tailored résumé's file name, from the profile the run applies as. It was a constant
// 'PierreSalama', so on Dad's machine every résumé the agent wrote was PierreSalama_<company>.pdf.
// The content was his, but the agent read the name and refused to submit: 9 of his 48 runs on
// 1-3 Dec 2026 parked on "the resume is named for a different candidate". fullName first because
// it carries the person's own casing ("pierre" / "salama" are stored lower-case on Pierre's node).
function candidateFileStem(profile) {
  const d = (profile && profile.data) || {};
  const raw = String(d.fullName || [d.firstName, d.lastName].filter(Boolean).join(' ') || '').trim();
  const stem = raw.split(/[^A-Za-z0-9\u00C0-\u024F]+/).filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join('');
  return stem || 'Resume';
}

function makeDocumentTools(opts = {}) {
  const {
    root = APPLICATIONS_ROOT,
    template = RESUME_TEMPLATE,
    candidateName = 'PierreSalama',
    // () => fact base (resume/fact-gate.js buildFactBase). When given, write_resume refuses any
    // résumé that names a skill, number, employer or title outside his facts.
    facts = null,
    // (doc) => void. Called once per résumé rendered, so it is kept and linked to its application
    // (db.appDocAdd). A failure here never fails the résumé.
    record = null,
    // Injectable for tests; the real one prints with Chrome.
    render = renderPdf,
  } = opts;

  const folderFor = (company) => path.join(root, slugify(company));

  const tools = [
    {
      name: 'voice_check',
      description: 'Check writing against the house rules before using it anywhere. Reports every violation with a fix.',
      args: ['text'],
      run: ({ text }) => report(voiceCheck(String(text == null ? '' : text))),
    },
    {
      name: 'write_resume',
      // ALWAYS tailored, and tailoring means WORDING, never facts. Pierre's standing rule is that
      // every claim traces to something he actually did. Matching the posting is about describing
      // the same real work in the words this employer uses for it.
      description: 'Write the résumé for one application. Call my_resume FIRST and build from it: '
        + 'it holds the real work history, projects and numbers, and a résumé written without it is '
        + 'three lines of nothing. ALWAYS tailor it to this posting: lead with '
        + 'the experience the job description asks for, and describe it in the words the posting '
        + 'itself uses, so a reader matching the two sees the overlap immediately. Tailoring is '
        + 'WORDING ONLY. Never add a skill, a tool, a title or a number the candidate does not '
        + 'already have. If the posting wants something he lacks, leave it out. '
        + 'Write date ranges as "2024 to Present": the dash a resume would normally use is banned, '
        + 'and the comma that gets substituted for it reads as a typo. TWO THINGS FAIL THE VOICE '
        + 'CHECK MORE THAN ANYTHING ELSE, and a failure means writing the whole document again: an '
        + 'em dash ANYWHERE (use a comma or a full stop) and the word "excited" (say what about the '
        + 'work is interesting, concretely). Pass company and '
        + 'bodyHtml: a complete <body>...</body> element, not a fragment and not a whole document. '
        + 'Renders a PDF and returns the path you must give attach_file. REFUSED if the writing '
        + 'breaks the house rules.',
      args: ['company', 'bodyHtml'],
      // The gate. A failing document is never written, so nothing downstream can attach a draft
      // that was known to be wrong.
      guard: ({ company, bodyHtml }) => {
        if (!company) return 'refused: which company is this résumé for?';
        if (!bodyHtml || !/<body[\s>]/i.test(String(bodyHtml))) {
          return 'refused: bodyHtml must be a full <body>…</body> block — the <head> is added for you';
        }
        const v = voiceCheck(String(bodyHtml), { html: true });
        if (!v.ok) return `refused, the writing breaks the house rules:\n${report(v)}`;
        // A RESUME WITHOUT A WORK HISTORY IS NOT A RESUME.
        //
        // On the real Ritual form the agent rendered 1,262 bytes: a summary and a skills list, no
        // Experience section, no Education, no employer named anywhere. Every fixture run had both.
        // The voice gate passed it because the punctuation was fine, which is the wrong question.
        // The sections a recruiter reads first are the ones it must never drop.
        const text = String(bodyHtml).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
        const missing = [];
        if (!/\b(experience|employment|work history)\b/i.test(text)) missing.push('Experience section');
        if (!/\beducation\b/i.test(text)) missing.push('Education section');
        if (missing.length) {
          return `refused: the résumé has no ${missing.join(' and no ')}. Build from my_resume, which has both. `
            + 'Shortening a résumé never means dropping the work history.';
        }
        // THE FACT GATE (resume/fact-gate.js). "Invent nothing" in the description is a request;
        // this is the check. Loaded per call so a confirmed fact or a new career export counts at once.
        if (typeof facts === 'function') {
          let fb = null;
          try { fb = facts(); } catch (e) { return `refused: the facts could not be loaded (${e.message}), so nothing can be verified`; }
          const check = factGate.checkResume(String(bodyHtml), fb);
          if (!check.ok) return `refused, ${factGate.report(check)}`;
        }
        return null;
      },
      run: async ({ company, bodyHtml }) => {
        const dir = folderFor(company);
        fs.mkdirSync(dir, { recursive: true });
        const bodyPath = path.join(dir, 'body.html');
        const renderPath = path.join(dir, 'render.html');
        const pdfPath = path.join(dir, `${candidateName}_${slugify(company).replace(/-/g, '')}.pdf`);

        fs.writeFileSync(bodyPath, String(bodyHtml), 'utf8');
        fs.writeFileSync(renderPath, resumeHead(template) + String(bodyHtml), 'utf8');
        const size = await render(renderPath, pdfPath);
        log.info(`résumé rendered for ${company}: ${pdfPath} (${size} bytes)`);
        if (typeof record === 'function') {
          try { record({ kind: 'resume', company: String(company), pdfPath, bodyPath, sourceText: String(bodyHtml), sizeBytes: size }); }
          catch (e) { log.warn(`résumé for ${company} rendered but not recorded: ${e.message}`); }
        }
        return `résumé written and rendered: ${pdfPath} (${size} bytes). Attach THIS path.`;
      },
    },
    {
      name: 'write_cover_letter',
      // ONLY WHEN ASKED. An unrequested cover letter is work nobody reads, and on a form with no
      // field for one there is nowhere to put it. Every application before this wrote one anyway.
      description: 'Write a cover letter for one application. ONLY do this when the posting or the '
        + 'form actually asks for one, whether required or optional. If there is no cover letter '
        + 'field and the posting does not ask, skip this tool entirely and carry on with the form. '
        + 'REFUSED if the writing breaks the house rules.',
      args: ['company', 'text'],
      guard: ({ company, text }) => {
        if (!company) return 'refused: which company is this letter for?';
        const t = String(text == null ? '' : text).trim();
        if (t.length < 200) return 'refused: that is too short to be a real cover letter';
        const v = voiceCheck(t, { html: false });
        return v.ok ? null : `refused, the writing breaks the house rules:\n${report(v)}`;
      },
      run: ({ company, text }) => {
        const dir = folderFor(company);
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, 'cover-letter.txt');
        fs.writeFileSync(file, String(text), 'utf8');
        return `cover letter written: ${file}. Attach THIS path.`;
      },
    },
    {
      name: 'list_documents',
      description: 'List the documents already prepared for a company.',
      args: ['company'],
      run: ({ company }) => {
        const dir = folderFor(company);
        if (!fs.existsSync(dir)) return `nothing prepared for ${company} yet`;
        const files = fs.readdirSync(dir)
          .map((f) => `${f} (${fs.statSync(path.join(dir, f)).size} bytes)`);
        return files.length ? `${dir}\n  ${files.join('\n  ')}` : `${dir} is empty`;
      },
    },
  ];

  return { tools, folderFor, resumeHead: () => resumeHead(template) };
}

module.exports = { makeDocumentTools, candidateFileStem, renderPdf, resumeHead, slugify, APPLICATIONS_ROOT, RESUME_TEMPLATE, BUNDLED_TEMPLATE, AUTHORED_TEMPLATE };

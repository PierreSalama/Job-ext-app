'use strict';
// ============================================================================
//  JAT v11 — browser tools (AI Apply chunk 4)
//
//  The verbs the agent uses to see and drive a real page, wired to the chunk-1 CDP harness. This
//  is the exact set the overnight hand-apply run used through a browser extension, minus the
//  extension.
//
//  WHY A FACTORY
//  Each run owns ONE browser on ONE profile and ONE debug port, so Pierre's Chrome and Dad's can
//  run side by side. Tools therefore close over a session rather than reaching for a module-level
//  singleton, which would silently make two concurrent runs share a window.
//
//  LAZY LAUNCH
//  Chrome starts on the first tool that actually needs it. A run that ends up not browsing (parked
//  on a missing answer, say) never pays for a browser it did not use.
//
//  EVERY RESULT IS A SHORT STRING
//  The model re-reads the transcript on every turn, so a verbose observation is paid for over and
//  over. Results are trimmed hard here rather than in the loop, where the useful detail is already
//  gone.
//
//  ON GUARDS
//  Chunk 8 builds the full guardrail layer. Two guards live here anyway because they are intrinsic
//  to their tool: `fill` must never type into a password field, and `attach_file` must never reach
//  outside the folders that hold Pierre's documents. Shipping a tool belt that can type a password
//  and then pointing it at a real login page is not a thing to defer.
// ============================================================================

const fs = require('fs');
const path = require('path');
const os = require('os');
const cdp = require('../../browser/cdp');

let log = { info() {}, warn() {}, error() {} };
try { log = require('../../logger').scope('ai:tools:browser'); } catch { /* usable outside the app */ }

const MAX_RESULT = 1800;      // characters of observation a single tool may return
const MAX_TREE_NODES = 60;    // rows of the accessibility tree per read
// page_text is the one tool that must be able to read a WHOLE job posting. Postings run 4-10k
// characters, so a single MAX_RESULT window permanently hid the requirements section and the agent
// kept refusing to tailor a resume it could not ground. It pages instead of clipping.
const PAGE_TEXT_WINDOW = 3000; // characters of page text returned per call
const PAGE_TEXT_MAX = 60000;   // characters of page text available to page through

const clip = (s, n = MAX_RESULT) => {
  const t = String(s == null ? '' : s);
  return t.length > n ? `${t.slice(0, n)}\n…(${t.length - n} more characters)` : t;
};

// Only ever navigate to the web. file:// would let a posting's text talk the agent into reading
// the local disk, which is a data-exfiltration path, not a browsing feature.
function assertWebUrl(url) {
  let u;
  try { u = new URL(String(url)); } catch { throw new Error(`not a URL: ${url}`); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error(`refused: only http and https are allowed, got ${u.protocol}`);
  }
  return u.toString();
}

// Files the agent may attach. Anything else is refused by path, not by trust.
//
// ONE SOURCE OF TRUTH with the document tools. The agent writes a résumé and then attaches it, so
// wherever documents are written MUST be uploadable — otherwise the run gets all the way to the
// file input and is refused for a file it just created itself. Seen on the third end-to-end run.
// Deriving it here means changing the documents root can never silently break uploads.
let extraUploadRoots = [];
function allowUploadRoot(dir) {
  if (dir) extraUploadRoots = [...new Set([...extraUploadRoots, path.resolve(String(dir)).toLowerCase()])];
}
function allowedUploadRoots() {
  const home = os.homedir();
  let docsRoot = null;
  try { docsRoot = require('./documents').APPLICATIONS_ROOT; } catch { /* module optional */ }
  return [
    docsRoot,
    path.join(home, 'Desktop', 'important', 'resume'),
    path.join(home, 'Documents'),
    path.join(os.tmpdir(), 'jat-ai-apply'),
  ].filter(Boolean).map((p) => path.resolve(p).toLowerCase()).concat(extraUploadRoots);
}
// What is actually sitting in the folder the agent aimed at, and failing that, in every folder it is
// allowed to upload from. Only ever names real files, so it cannot invite another invented path.
function nearbyFiles(abs) {
  const seen = new Set();
  const list = (dir, depth = 0) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (seen.size >= 12) return;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { if (depth < 2) list(full, depth + 1); }
      else seen.add(full);
    }
  };
  list(path.dirname(abs));
  if (!seen.size) for (const root of allowedUploadRoots()) list(root);
  if (!seen.size) return 'Nothing has been written yet. Use write_resume first.';
  return `These files DO exist, use one of them exactly: ${[...seen].join(' | ')}`;
}

function uploadRefusal(file) {
  let abs;
  try { abs = path.resolve(String(file)); } catch { return 'that is not a usable path'; }
  // A bare "no such file" is a dead end, and on a real run the agent answered it by giving up and
  // then inventing a story about the tools being broken. It had guessed `resume.pdf` instead of
  // calling list_documents. Telling it what IS on disk turns the refusal into a way forward.
  if (!fs.existsSync(abs)) return `no such file: ${abs}. ${nearbyFiles(abs)}`;
  const low = abs.toLowerCase();
  if (!allowedUploadRoots().some((root) => low === root || low.startsWith(root + path.sep))) {
    return `refused: ${abs} is outside the folders this agent may upload from`;
  }
  return null;
}

// One window of a page's text, plus the instruction to fetch the next one. Pure so it can be
// tested without a browser: the bug this fixes was never in Chrome, it was in the clipping.
function pageTextWindow(fullText, offset) {
  const full = String(fullText == null ? '' : fullText);
  // An offset past the end is a real stop signal, not an error: the agent has read it all.
  const from = Math.max(0, Math.min(Number.parseInt(offset, 10) || 0, full.length));
  const chunk = full.slice(from, from + PAGE_TEXT_WINDOW);
  const next = from + chunk.length;
  const head = from > 0 ? `(characters ${from}-${next} of ${full.length})
` : '';
  if (next >= full.length) return `${head}${chunk}
…(end of page text)`;
  return `${head}${chunk}
…(${full.length - next} more characters, call page_text with offset=${next} to continue)`;
}

function renderTree(nodes) {
  const shown = nodes.slice(0, MAX_TREE_NODES);
  const lines = shown.map((n) => {
    const ref = n.ref ? n.ref.padEnd(8) : '        ';
    const val = n.value ? `  = ${String(n.value).slice(0, 40)}` : '';
    return `${ref}${n.role.padEnd(12)} ${String(n.name).slice(0, 60)}${val}`;
  });
  if (nodes.length > shown.length) lines.push(`…(${nodes.length - shown.length} more nodes — narrow with find)`);
  return lines.join('\n') || '(no readable nodes)';
}

// ---------------------------------------------------------------------------
function makeBrowserTools(opts = {}) {
  const {
    profileId = 'default',
    port = 9222,
    headless = false,
    shotDir = path.join(os.tmpdir(), 'jat-ai-apply', 'shots'),
  } = opts;

  let handle = null;
  let page = null;
  let shots = 0;
  // The last page actually opened. The guardrail layer needs it to answer "are we on an ATS that
  // will wall us?" before a document is written, and asking the browser for it would be async
  // inside a synchronous policy check.
  let lastUrl = '';

  async function ensure() {
    if (page) return page;
    handle = await cdp.launchChrome({ profileId, port, headless });
    page = await cdp.attachPage({ port: handle.port || port });
    log.info(`browser ready for ${profileId} on ${handle.port || port}`);
    return page;
  }

  async function close() {
    try { if (page) page.close(); } catch { /* closing anyway */ }
    page = null;
    try { await cdp.killChrome(handle); } catch { /* already gone */ }
    handle = null;
  }

  const tools = [
    {
      name: 'navigate',
      description: 'Open a web page. Always read_page afterwards, because refs from a previous page are dead.',
      args: ['url'],
      run: async ({ url }) => {
        const target = assertWebUrl(url);
        const p = await ensure();
        const r = await p.navigate(target);
        lastUrl = r.url || target;
        return `opened ${r.url}`;
      },
    },
    {
      name: 'read_page',
      description: 'Read the page structure and get a ref for each element. Pass interactive:true for only the controls.',
      args: ['interactive'],
      run: async ({ interactive } = {}) => {
        const p = await ensure();
        const nodes = await p.readTree({ interactiveOnly: interactive === true || interactive === 'true' });
        return clip(renderTree(nodes));
      },
    },
    {
      name: 'find',
      description: 'Search the LAST read_page for elements whose label contains this text. Cheaper than re-reading.',
      args: ['query'],
      run: async ({ query }) => {
        const p = await ensure();
        const hits = p.find(query);
        // null (not empty) means nothing has been read on this document yet. Telling the agent
        // "the label may differ" there sends it hunting for a wording problem that does not exist.
        if (hits === null) return `nothing read yet on this page — call read_page first, then find "${query}"`;
        if (!hits.length) return `no match for "${query}" — read_page again, the label may differ`;
        return clip(renderTree(hits));
      },
    },
    {
      name: 'query_ref',
      description: 'Get a ref by CSS selector, for elements the page hides from the tree (file inputs '
        + 'usually are). Says how many elements matched and what identifies each, so an ambiguous '
        + 'selector cannot silently hand you the wrong one.',
      args: ['selector'],
      run: async ({ selector }) => {
        const p = await ensure();
        const sel = String(selector);
        const ref = await p.queryRef(sel);
        if (!ref) return `nothing matches ${sel}`;

        // AN AMBIGUOUS SELECTOR IS A TRAP, NOT A CONVENIENCE.
        //
        // The real Ritual form has TWO file inputs, id="resume" and id="cover_letter", and the
        // accessibility tree calls both of them "Attach". The agent asked for `input[type=file]`,
        // which matches both, and got the first one silently. It happened to be the résumé. On a
        // form that orders them the other way it would have attached the résumé as a cover letter
        // and never known.
        let others = [];
        try {
          others = await p.evaluate(`(() => [...document.querySelectorAll(${JSON.stringify(sel)})]
            .map((el) => el.id || el.name || el.getAttribute('aria-label') || el.tagName.toLowerCase())
            .slice(0, 8))()`) || [];
        } catch { /* the count is a courtesy, never a failure */ }

        if (others.length > 1) {
          return `${ref} matches ${sel}, but so do ${others.length - 1} other element(s): `
            + `${others.join(', ')}. This ref is the FIRST one. If that is not the one you want, `
            + 'ask again with a selector that names it, such as #' + String(others[1] || 'id') + '.';
        }
        return `${ref} matches ${sel}${others[0] ? ` (${others[0]})` : ''}`;
      },
    },
    {
      name: 'click',
      description: 'Click the element with this ref. A checkbox or radio whose input is styled '
        + 'invisible is clicked by its label instead, the way a person would, so consent boxes on '
        + 'Ashby and Lever actually tick.',
      args: ['ref'],
      run: async ({ ref }) => {
        const p = await ensure();
        const r = await p.click(String(ref));
        return r && r.viaLabel ? `clicked ${ref} via its label "${r.viaLabel}"` : `clicked ${ref}`;
      },
    },
    {
      name: 'fill',
      description: 'Type text into a text field. Always blurs afterwards so the page commits the value. For a dropdown use choose_option instead.',
      args: ['ref', 'text'],
      // Intrinsic guard, not a chunk-8 policy: this tool must never be able to type a credential.
      // It asks the DOM what the element actually IS (the a11y tree calls a password box a plain
      // textbox, so the tree cannot answer this). A ref we cannot identify is refused rather than
      // assumed safe — the failure mode of guessing wrong here is typing a password into a page.
      guard: async ({ ref }) => {
        if (!page || !ref) return null;                 // nothing opened yet; run() will ensure()
        try {
          return (await page.isPasswordRef(String(ref)))
            ? 'refused: that is a password field — the agent never types credentials, ask the human'
            : null;
        } catch (e) {
          return `refused: could not identify ${ref} (${e.message}) — re-read the page`;
        }
      },
      run: async ({ ref, text }) => {
        const p = await ensure();
        // A <select> silently swallows typed text. Say so rather than reporting a fill that did
        // nothing: every real Greenhouse form has several dropdowns and the fixture had none.
        if (await p.isSelectRef(ref)) {
          const opts = await p.listOptions(ref);
          return `that is a dropdown, not a text field. Use choose_option with one of: `
            + `${(opts || []).slice(0, 25).join(' | ')}`;
        }
        // A type-ahead box takes the text and commits nothing. Filling it looks like it worked,
        // the field reads back empty, and the run loops. Send it to choose_option instead.
        if (await p.isComboRef(ref)) {
          return 'that is a suggestion box, not a plain text field. Typing into it commits nothing '
            + 'until a suggestion is chosen. Use choose_option with the value you want.';
        }
        if (await p.isPasswordRef(String(ref))) {
          throw new Error('refused: that is a password field — the agent never types credentials');
        }
        await p.fill(String(ref), String(text == null ? '' : text));
        return `filled ${ref} and blurred it`;
      },
    },
    {
      name: 'choose_option',
      description: 'Pick a value in a dropdown OR in a type-ahead suggestion box. Greenhouse renders '
        + 'School, Degree and Discipline as suggestion boxes, and typing into one of those with fill '
        + 'commits nothing. Matches the option text exactly first and then loosely, and tells you the '
        + 'options when nothing matches.',
      args: ['ref', 'value'],
      guard: ({ value }) => (String(value || '').trim() ? null : 'refused: choose WHICH option'),
      run: async ({ ref, value }) => {
        const p = await ensure();
        const r = await p.selectOption(ref, value);
        if (r && r.notASelect) {
          // Not a <select>. Greenhouse renders School, Degree and Discipline as an input with an
          // autocomplete listbox, and typing into one commits nothing until an option is chosen.
          // Saying "use fill" here is what sent a real run into a loop: fill, read back empty,
          // fill again.
          if (await p.isComboRef(ref)) {
            const c = await p.pickSuggestion(ref, value);
            if (c && c.ok) return `typed "${value}" and chose "${c.chose}" from the suggestions`;
            if (c && c.noList) return `typed "${value}" but no suggestion list appeared. Try a shorter or different spelling: these boxes search as you type.`;
            // The first suggestion is NOT chosen for it. "Toronto Metropolitan University" offered
            // "University of Toronto", and picking that would have been a false statement of fact.
            return `nothing offered matches "${value}". The box suggested: ${(c && c.options || []).join(' | ')}. `
              + 'Pick one of those by name if it is right, or try a different spelling. Do not settle for a wrong one.';
          }
          return 'that is not a dropdown and not a suggestion box. Use fill for a plain text field.';
        }
        if (!r || !r.ok) {
          return `no option matches "${value}". The choices are: ${(r && r.options || []).join(' | ')}`;
        }
        return `chose "${r.chose}"`;
      },
    },
    {
      name: 'press_key',
      description: 'Press Tab, Enter, Escape or Backspace.',
      args: ['key'],
      run: async ({ key }) => {
        const p = await ensure();
        await p.pressKey(String(key));
        return `pressed ${key}`;
      },
    },
    {
      name: 'attach_file',
      // On a real run the model invented `resume.pdf` and was refused. Name the source of truth.
      description: 'Attach a file to a file input. Two things first: query_ref to get the ref for that input '
        + '(file inputs are usually hidden), and the EXACT path returned by write_resume or list_documents. '
        + 'Never type a filename you have not been given.',
      args: ['ref', 'file'],
      guard: ({ file }) => uploadRefusal(file),
      run: async ({ ref, file }) => {
        const p = await ensure();
        const set = await p.setFiles(String(ref), String(file));
        return `attached ${path.basename(set[0])}`;
      },
    },
    {
      name: 'page_text',
      description: 'Read the visible text of the page. Use it to check what a form said back to you, '
        + 'and to read a long job posting in full. Returns one window of text at a time. If the result '
        + 'ends with "more characters", call page_text again with the offset it tells you to get the '
        + 'next window, and repeat until you reach the end. Do NOT conclude a posting is unreadable '
        + 'because the first window is cut off. Page through it.',
      args: ['offset'],
      run: async ({ offset } = {}) => {
        const p = await ensure();
        return pageTextWindow(await p.text({ max: PAGE_TEXT_MAX }), offset);
      },
    },
    {
      name: 'screenshot',
      description: 'Save a picture of the page. Use it to prove what happened, or when the text is unclear.',
      args: [],
      run: async () => {
        const p = await ensure();
        fs.mkdirSync(shotDir, { recursive: true });
        const file = path.join(shotDir, `${profileId}-${Date.now()}-${++shots}.jpg`);
        const r = await p.screenshot({ savePath: file });
        return `saved ${file} (${r.bytes} bytes)`;
      },
    },
  ];

  return {
    tools,
    close,
    isOpen: () => !!page,
    page: () => page,
    lastUrl: () => lastUrl,
    _ensure: ensure,
  };
}

module.exports = {
  makeBrowserTools, assertWebUrl, uploadRefusal, allowedUploadRoots, allowUploadRoot,
  renderTree, clip, pageTextWindow, PAGE_TEXT_WINDOW,
};

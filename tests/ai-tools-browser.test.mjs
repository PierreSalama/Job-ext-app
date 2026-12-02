// AI Apply chunk 4 — the browser tool belt.
//
// Every verb is exercised against a real Chrome: a local fixture shaped like the ATS forms the
// overnight run actually met (hidden file input, password field, hydration-style re-render), plus
// one READ-ONLY pass over a live Greenhouse form so the belt is proven against the real thing.
// Nothing is ever submitted anywhere.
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
const bt = require(path.join(root, 'app', 'src', 'ai', 'tools', 'browser.js'));
const cdpMod = require(path.join(root, 'app', 'src', 'browser', 'cdp.js'));
const loop = require(path.join(root, 'app', 'src', 'ai', 'agent-loop.js'));

const chromePath = cdpMod.findChrome();
const PORT = 9345;

// ---- pure policy (no browser needed) ---------------------------------------
test('navigate refuses anything that is not http(s)', () => {
  assert.equal(bt.assertWebUrl('https://example.com/x'), 'https://example.com/x');
  for (const bad of ['file:///C:/Users/pierr/.ssh/id_rsa', 'data:text/html,<b>hi', 'javascript:alert(1)']) {
    assert.throws(() => bt.assertWebUrl(bad), /refused|not a URL/,
      `${bad} must not be reachable — a posting could otherwise talk the agent into reading the disk`);
  }
});

test('attach_file refuses a path outside the document folders', () => {
  const outside = path.join(os.tmpdir(), `jat-outside-${Date.now()}.txt`);
  fs.writeFileSync(outside, 'x');
  try {
    assert.match(bt.uploadRefusal(outside), /outside the folders/);
    assert.match(bt.uploadRefusal(path.join(os.homedir(), 'nope-does-not-exist.pdf')), /no such file/);
  } finally { fs.rmSync(outside, { force: true }); }
});

test('FOUND BY E2E: whatever the document tools write is uploadable', () => {
  // The third end-to-end run wrote a résumé, filled the form, found the file input, and was then
  // refused for uploading the file it had just created. The two roots must be one source of truth.
  const docs = require(path.join(root, 'app', 'src', 'ai', 'tools', 'documents.js'));
  const roots = bt.allowedUploadRoots();
  assert.ok(roots.includes(path.resolve(docs.APPLICATIONS_ROOT).toLowerCase()),
    'the folder résumés are written to must be a folder they can be attached from');
});

test('an extra upload root can be allowed explicitly, and nothing else is', () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'jat-extra-'));
  const f = path.join(scratch, 'cv.pdf');
  fs.writeFileSync(f, 'x');
  try {
    assert.match(bt.uploadRefusal(f), /outside the folders/);
    bt.allowUploadRoot(scratch);
    assert.equal(bt.uploadRefusal(f), null);
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
});

test('an allowed folder is genuinely allowed', () => {
  const dir = path.join(os.tmpdir(), 'jat-ai-apply');
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, 'ok.txt');
  fs.writeFileSync(f, 'x');
  try { assert.equal(bt.uploadRefusal(f), null); } finally { fs.rmSync(f, { force: true }); }
});

test('observations are clipped so the transcript cannot be flooded', () => {
  const out = bt.clip('x'.repeat(9000));
  assert.ok(out.length < 2100, 'a single tool result must stay small — it is re-sent every turn');
  assert.match(out, /more characters/);
});

// ---- the belt against a real browser ----------------------------------------
test('the tool belt drives a real form', { skip: chromePath ? false : 'no Chrome on this machine', timeout: 180000 }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jat-belt-'));
  const upload = path.join(os.tmpdir(), 'jat-ai-apply', 'resume-belt.txt');
  fs.mkdirSync(path.dirname(upload), { recursive: true });
  fs.writeFileSync(upload, 'BELT-RESUME-BYTES');

  const fixture = path.join(tmp, 'form.html');
  fs.writeFileSync(fixture, `<!doctype html><html><head><meta charset="utf-8"><title>Belt Fixture</title></head>
<body>
  <h1>Apply for Software Developer</h1>
  <label for="phone">Phone number</label><input id="phone" aria-label="Phone number" type="text" />
  <label for="pw">Account password</label><input id="pw" aria-label="Account password" type="password" />
  <label for="sneaky">Security answer</label><input id="sneaky" aria-label="Security answer" name="user_passwd" type="text" />
  <input id="cv" type="file" class="hidden" aria-hidden="true" style="display:none" />
  <input id="cover_letter" type="file" class="hidden" aria-hidden="true" style="display:none" />
  <label for="src">How did you hear about us?</label>
  <select id="src" aria-label="How did you hear about us?">
    <option value="">Select...</option><option value="li">LinkedIn</option>
    <option value="ref">Referral from a friend</option><option value="ev">Career fair</option>
  </select>
  <p id="saw">nothing</p>
  <label for="degree">Degree</label>
  <input id="degree" role="combobox" aria-autocomplete="list" aria-controls="degreelist" autocomplete="off" aria-label="Degree" />
  <ul id="degreelist" role="listbox" style="display:none"></ul>
  <p id="chosen">none</p>
  <!-- Ashby and Lever both render consent boxes as a STYLED control whose real input is visually
       hidden. Recon on 2026-09-05: Ashby had 2 hidden checkboxes, Lever had 18 checkboxes and 11
       radios. Clicking the input itself lands nowhere because it has no box. -->
  <label for="consent" id="consentlabel">I agree to the terms</label>
  <input type="checkbox" id="consent" aria-label="I agree to the terms"
         style="position:absolute;opacity:0;width:0;height:0" />
  <fieldset id="startgroup"><legend>When can you start?</legend>
    <label><input type="radio" name="startdate" value="now" aria-label="Immediately" /> Immediately</label>
    <label><input type="radio" name="startdate" value="2w" aria-label="Two weeks" /> Two weeks</label>
  </fieldset>
  <p id="consentstate">unchecked</p>
  <button id="go" type="button" onclick="document.getElementById('out').textContent='CLICKED'">Continue</button>
  <p id="out">waiting</p>
  <script>window.__blur = 0; document.getElementById('phone').addEventListener('blur', () => window.__blur++);
  document.getElementById('consent').addEventListener('change', function () {
    document.getElementById('consentstate').textContent = this.checked ? 'checked' : 'unchecked';
  });
  document.getElementById('src').addEventListener('change', function () {
    document.getElementById('saw').textContent = 'change:' + this.value;
  });
  // A Greenhouse-shaped suggestion box: typing shows a list, and the value only counts once an
  // option is clicked. Typing alone commits nothing, which is the whole point.
  const DEGREES = ["Bachelor's Degree", "Bachelor of Science", "Master's Degree", 'Doctorate'];
  const inp = document.getElementById('degree');
  const list = document.getElementById('degreelist');
  inp.addEventListener('input', function () {
    const q = this.value.toLowerCase();
    list.innerHTML = '';
    DEGREES.filter((d) => d.toLowerCase().includes(q)).forEach((d) => {
      const li = document.createElement('li');
      li.setAttribute('role', 'option');
      li.textContent = d;
      li.addEventListener('mousedown', () => {
        inp.value = d;
        document.getElementById('chosen').textContent = 'chosen:' + d;
        list.style.display = 'none';
      });
      list.appendChild(li);
    });
    list.style.display = list.children.length ? 'block' : 'none';
  });</script>
</body></html>`, 'utf8');

  const belt = bt.makeBrowserTools({ profileId: 'belt-test', port: PORT, headless: true });
  const byName = Object.fromEntries(belt.tools.map((x) => [x.name, x]));
  const call = async (name, args = {}) => {
    const tool = byName[name];
    assert.ok(tool, `no such tool ${name}`);
    if (tool.guard) {
      const refusal = await tool.guard(args, {});
      if (refusal) return { refused: refusal };
    }
    return { result: await tool.run(args, {}) };
  };

  try {
    await t.test('the belt exposes exactly the verbs the agent is told about', () => {
      assert.deepEqual(belt.tools.map((x) => x.name).sort(), [
        'attach_file', 'choose_option', 'click', 'fill', 'find', 'navigate',
        'page_text', 'press_key', 'query_ref', 'read_page', 'screenshot',
      ]);
      for (const x of belt.tools) {
        assert.ok(x.description && x.description.length > 10, `${x.name} needs a real description`);
        assert.ok(Array.isArray(x.args), `${x.name} must declare its args`);
      }
    });

    await t.test('chrome is NOT launched until a tool needs it', () => {
      assert.equal(belt.isOpen(), false, 'a run that never browses must not pay for a browser');
    });

    // The refusal is enforced by the TOOL, not just by the exported helper — a posting that talks
    // the agent into "open file:///…/.credentials.json" must fail at the point of use.
    await t.test('the navigate TOOL itself refuses a file:// URL', async () => {
      await assert.rejects(
        () => byName.navigate.run({ url: 'file:///' + fixture.replace(/\\/g, '/') }, {}),
        /only http and https/,
      );
      assert.equal(belt.isOpen(), false, 'and it must not have opened a browser to find that out');
    });

    // Serve the fixture over http so the belt sees it the way it will see a real ATS.
    const http = await import('node:http');
    const srv = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(fs.readFileSync(fixture));
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${srv.address().port}/`;

    try {
      await t.test('navigate + read_page give refs for the controls', async () => {
        const nav = await call('navigate', { url: base });
        assert.match(nav.result, /^opened http:\/\/127\.0\.0\.1/);
        assert.equal(belt.isOpen(), true, 'now the browser exists');
        const tree = await call('read_page', { interactive: true });
        assert.match(tree.result, /ref_\d+/);
        assert.match(tree.result, /Phone number/);
      });

      await t.test('find narrows without re-reading the whole page', async () => {
        const r = await call('find', { query: 'Phone number' });
        assert.match(r.result, /textbox\s+Phone number/);
        const miss = await call('find', { query: 'Social insurance number' });
        assert.match(miss.result, /no match/);
      });

      await t.test('fill types and blurs, so a framework commits the value', async () => {
        const hit = belt.page().find('Phone number')[0];
        const r = await call('fill', { ref: hit.ref, text: '+1 647 963 7745' });
        assert.match(r.result, /filled .* blurred/);
        assert.equal(await belt.page().evaluate('document.getElementById("phone").value'), '+1 647 963 7745');
        assert.ok(await belt.page().evaluate('window.__blur') >= 1, 'the blur is what commits on Ashby');
      });

      await t.test('fill REFUSES a real password field', async () => {
        await belt.page().readTree();
        const ref = await belt.page().queryRef('#pw');
        const r = await call('fill', { ref, text: 'hunter2' });
        assert.ok(r.refused, 'the guard must stop this before it runs');
        assert.match(r.refused, /password field/);
        assert.equal(await belt.page().evaluate('document.getElementById("pw").value'), '',
          'nothing may have been typed');
      });

      // THE FAIL-CLOSED PROPERTY, WHICH ANOTHER FILE DEPENDS ON.
      //
      // guardrails.js swallows an error from its own isPasswordRef check with the comment "if the
      // ref cannot be identified the tool's own guard handles it". That is only true if THIS guard
      // refuses on an unidentifiable ref rather than assuming it is safe. Nothing asserted it.
      //
      // Checked 2026-09-05 after finding the salary guard in the SAME file failing open in exactly
      // this situation: an unreadable element silently disabled the rule. The password guard gets
      // it right; this pins it so it stays right.
      await t.test('fill refuses a ref it cannot identify, rather than assuming it is safe', async () => {
        await belt.page().readTree();
        // A ref that was NEVER ISSUED. Removing a real node is not enough — isPasswordRef still
        // answers for a detached one, which is how the first version of this test passed even with
        // the guard deliberately broken.
        const r = await call('fill', { ref: 'ref_q9999999', text: 'hunter2' });
        assert.ok(r.refused, 'an unidentifiable ref must be REFUSED, never typed into');
        assert.match(r.refused, /could not identify/,
          'and refused for the RIGHT reason — this is the property guardrails.js relies on');
      });

      await t.test('choose_option drives a real dropdown, and the page sees it', async () => {
        // `fill` types text, and typing into a <select> does nothing at all, silently. Every real
        // Greenhouse form has several: country, phone country, "how did you hear about us". The
        // fixture had none until now, which is why twelve green end-to-end runs never noticed.
        const ref = (await call('query_ref', { selector: '#src' })).result.match(/ref_\w+/)[0];
        const said = await call('choose_option', { ref, value: 'LinkedIn' });
        assert.match(said.result, /chose "LinkedIn"/);
        // Setting .value alone is not enough on a framework form: it keeps its own state and only
        // updates on the events a real user produces. Same lesson as `fill` always blurring.
        assert.match((await call('page_text', {})).result, /change:li/, 'the page must see a change event');
      });

      await t.test('a loose match is allowed, because postings and options never match exactly', async () => {
        const ref = (await call('query_ref', { selector: '#src' })).result.match(/ref_\w+/)[0];
        assert.match((await call('choose_option', { ref, value: 'referral' })).result, /Referral from a friend/);
      });

      await t.test('no matching option lists what there IS, instead of dead-ending', async () => {
        const ref = (await call('query_ref', { selector: '#src' })).result.match(/ref_\w+/)[0];
        const said = (await call('choose_option', { ref, value: 'Antarctica' })).result;
        assert.match(said, /no option matches/);
        assert.match(said, /LinkedIn/);
        assert.match(said, /Career fair/);
      });

      await t.test('fill on a dropdown says so instead of quietly doing nothing', async () => {
        const ref = (await call('query_ref', { selector: '#src' })).result.match(/ref_\w+/)[0];
        const said = (await call('fill', { ref, text: 'LinkedIn' })).result;
        assert.match(said, /that is a dropdown/);
        assert.match(said, /choose_option/);
        assert.match(said, /LinkedIn/, 'and it hands over the options while it is there');
      });

      await t.test('choosing nothing is refused', async () => {
        const ref = (await call('query_ref', { selector: '#src' })).result.match(/ref_\w+/)[0];
        assert.match((await call('choose_option', { ref, value: '  ' })).refused, /choose WHICH option/);
      });

      await t.test('choose_option drives a Greenhouse-style suggestion box', async () => {
        // Typing into one of these commits NOTHING until an option is picked. On a real Ritual
        // application the agent filled the field, read it back empty, and looped: eight calls to
        // my_resume and the same field filled twice, until the run ran out of steps.
        const ref = (await call('query_ref', { selector: '#degree' })).result.match(/ref_\w+/)[0];
        const said = (await call('choose_option', { ref, value: 'Bachelor of Science' })).result;
        assert.match(said, /chose "Bachelor of Science"/);
        assert.match((await call('page_text', {})).result, /chosen:Bachelor of Science/,
          'the page must have received the click, not just the keystrokes');
      });

      await t.test('read_page shows a committed suggestion box as filled', async () => {
        // Greenhouse keeps the chosen value in a rendered element and clears the input it searched
        // with, so the accessibility tree showed School, Degree and Discipline as blank AFTER they
        // were set. On a real Ritual run the agent filled all four type-ahead boxes, read the page,
        // saw them empty, and filled all four again, then ran out of budget on the second pass.
        const ref = (await call('query_ref', { selector: '#degree' })).result.match(/ref_\w+/)[0];
        await call('choose_option', { ref, value: 'Doctorate' });
        const tree = (await call('read_page', { interactive: true })).result;
        assert.match(tree, /combobox\s+Degree\s+=\s+Doctorate/,
          'the tree must carry the chosen value, or the agent redoes its own work');
      });

      await t.test('the annotation is one DOM sweep, not a call per node', () => {
        // A per-node query on a page with forty controls turns every read_page into forty round
        // trips. One query for the page, matched back by ref.
        const src = fs.readFileSync(path.join(root, 'app/src/browser/cdp.js'), 'utf8');
        const sweep = src.slice(src.indexOf('A COMMITTED react-select READS AS EMPTY'), src.indexOf('lastTree = out'));
        assert.match(sweep, /querySelectorAll\('input\[role="combobox"\]/);
        assert.equal((sweep.match(/await evaluate\(/g) || []).length, 1, 'exactly one page query');
      });

      await t.test('a failed sweep never takes read_page down with it', () => {
        // Reading the page is the agent's eyes. A quirk in one widget must not blind it entirely.
        const src = fs.readFileSync(path.join(root, 'app/src/browser/cdp.js'), 'utf8');
        const sweep = src.slice(src.indexOf('A COMMITTED react-select READS AS EMPTY'), src.indexOf('lastTree = out'));
        assert.match(sweep, /catch \(e\) \{ log\.warn/);
      });

      await t.test('fill on a suggestion box says so instead of looping', async () => {
        const ref = (await call('query_ref', { selector: '#degree' })).result.match(/ref_\w+/)[0];
        const said = (await call('fill', { ref, text: "Master's Degree" })).result;
        assert.match(said, /suggestion box/);
        assert.match(said, /commits nothing/);
        assert.match(said, /choose_option/);
      });

      await t.test('a second attempt does not concatenate onto the first', async () => {
        // Without clearing, "Bachelor" typed twice becomes "BachelorBachelor" and matches nothing.
        const ref = (await call('query_ref', { selector: '#degree' })).result.match(/ref_\w+/)[0];
        await call('choose_option', { ref, value: 'Doctorate' });
        const said = (await call('choose_option', { ref, value: 'Doctorate' })).result;
        assert.match(said, /chose "Doctorate"/);
      });

      await t.test('an ambiguous selector says so instead of silently picking one', async () => {
        // The real Ritual form has two file inputs, id="resume" and id="cover_letter", and the
        // accessibility tree calls both "Attach". The agent asked for `input[type=file]`, matched
        // both, and got the first silently. It happened to be the résumé. On a form that orders
        // them the other way it attaches a résumé as a cover letter and never knows.
        const said = (await call('query_ref', { selector: 'input[type=file]' })).result;
        assert.match(said, /but so do 1 other element/);
        assert.match(said, /cv/);
        assert.match(said, /cover_letter/);
        assert.match(said, /FIRST one/);
        assert.match(said, /#cover_letter/, 'and it must suggest how to name the other one');
      });

      await t.test('a checkbox whose input is visually hidden can still be ticked', async () => {
        // Ashby and Lever render consent boxes as a styled control with the real input hidden.
        // click() dispatches a mouse event at the element's box centre, and a hidden input has no
        // usable box, so the click lands nowhere and the box stays unticked in silence.
        const ref = (await call('query_ref', { selector: '#consent' })).result.match(/ref_\w+/)[0];
        const said = (await call('click', { ref })).result;
        assert.match((await call('page_text', {})).result, /(^|\s)checked(\s|$)/,
          `the checkbox must actually be ticked, got: ${said}`);
        // And the agent is told HOW it was clicked, so a label click is never invisible to it.
        assert.match(said, /via its label "I agree to the terms"/);
      });

      await t.test('a radio in a normal fieldset still works', async () => {
        // The ordinary case must keep working: this is only about hidden inputs.
        const ref = (await call('query_ref', { selector: 'input[value="2w"]' })).result.match(/ref_\w+/)[0];
        assert.match((await call('click', { ref })).result, /clicked/);
      });

      await t.test('an unambiguous selector names what it found', async () => {
        const said = (await call('query_ref', { selector: '#cover_letter' })).result;
        assert.match(said, /ref_q\d+ matches #cover_letter \(cover_letter\)/);
        assert.doesNotMatch(said, /other element/);
      });

      await t.test('fill also refuses a password field disguised as type=text', async () => {
        const ref = await belt.page().queryRef('#sneaky');
        const r = await call('fill', { ref, text: 'hunter2' });
        assert.ok(r.refused, 'name="user_passwd" is a credential however it is typed');
      });

      await t.test('query_ref reaches the hidden file input, attach_file fills it for real', async () => {
        const q = await call('query_ref', { selector: '#cv' });
        assert.match(q.result, /^ref_q\d+ matches/);
        const ref = q.result.split(' ')[0];
        const r = await call('attach_file', { ref, file: upload });
        assert.match(r.result, /attached resume-belt\.txt/);
        const got = await belt.page().evaluate(
          '(() => { const f = document.getElementById("cv").files[0]; return f ? f.name + ":" + f.size : "none"; })()',
        );
        assert.equal(got, `resume-belt.txt:${fs.statSync(upload).size}`);
      });

      await t.test('attach_file refuses a file outside the allowed folders', async () => {
        const bad = path.join(os.tmpdir(), 'jat-not-allowed.txt');
        fs.writeFileSync(bad, 'x');
        try {
          const ref = await belt.page().queryRef('#cv');
          const r = await call('attach_file', { ref, file: bad });
          assert.ok(r.refused, 'must be refused by path');
          assert.match(r.refused, /outside the folders/);
        } finally { fs.rmSync(bad, { force: true }); }
      });

      await t.test('click actually fires the handler', async () => {
        await belt.page().readTree();
        const ref = belt.page().find('Continue')[0].ref;
        const r = await call('click', { ref });
        assert.match(r.result, /clicked/);
        assert.equal(await belt.page().evaluate('document.getElementById("out").textContent'), 'CLICKED');
      });

      await t.test('press_key, page_text and screenshot all work', async () => {
        assert.match((await call('press_key', { key: 'Tab' })).result, /pressed Tab/);
        const txt = await call('page_text');
        assert.match(txt.result, /Apply for Software Developer/);
        const shot = await call('screenshot');
        assert.match(shot.result, /saved .*\.jpg \(\d+ bytes\)/);
        const file = shot.result.slice('saved '.length).split(' (')[0];
        assert.ok(fs.statSync(file).size > 1000);
        fs.rmSync(file, { force: true });
      });

      await t.test('a stale ref is refused rather than clicking something else', async () => {
        const r = await call('click', { ref: 'ref_999999' }).catch((e) => ({ threw: e.message }));
        assert.match(r.threw || '', /unknown ref/);
      });

      await t.test('the belt plugs into the agent loop registry unchanged', () => {
        const reg = loop.makeRegistry(belt.tools);
        const described = reg.describe();
        assert.match(described, /- navigate\(url\)/);
        assert.match(described, /- attach_file\(ref, file\)/);
      });
    } finally {
      await new Promise((r) => srv.close(r));
    }
  } finally {
    await belt.close();
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* temp */ }
    try { fs.rmSync(upload, { force: true }); } catch { /* temp */ }
  }
});

// ---- one real ATS, read only ------------------------------------------------
// Proves the belt against a page nobody controlled for the test. Read-only: navigate, read, find.
test('the belt reads a live Greenhouse form', {
  skip: chromePath ? false : 'no Chrome on this machine',
  timeout: 120000,
}, async () => {
  const belt = bt.makeBrowserTools({ profileId: 'belt-live', port: PORT + 1, headless: true });
  const byName = Object.fromEntries(belt.tools.map((x) => [x.name, x]));
  try {
    let nav;
    try {
      nav = await byName.navigate.run({ url: 'https://job-boards.greenhouse.io/embed/job_app?for=knak&token=4725427005' });
    } catch (e) {
      console.log(`[browser-tools] live ATS unreachable, skipping: ${e.message}`);
      return;
    }
    assert.match(nav, /^opened https:\/\/job-boards\.greenhouse\.io/);
    const tree = await byName.read_page.run({ interactive: true });
    if (!/ref_\d+/.test(tree)) {
      console.log('[browser-tools] live form returned no controls (posting may have closed) — skipping');
      return;
    }
    const text = await byName.page_text.run({});
    assert.match(text, /Knak/i, 'must actually be on the employer page');
    // The file input on a Greenhouse form is hidden behind a styled button, exactly as on Seequent.
    const q = await byName.query_ref.run({ selector: 'input[type=file]' });
    assert.match(q, /^ref_q\d+ matches|nothing matches/);
  } finally {
    await belt.close();
  }
});

test('a control with neither a box nor a label is refused, not silently missed', () => {
  // The failure this fix exists to prevent is a REQUIRED consent box that never ticks and says
  // nothing. With no label either, that must surface as an error the agent can act on rather than
  // a click reporting success.
  const src = fs.readFileSync(path.join(root, 'app/src/browser/cdp.js'), 'utf8');
  assert.match(src, /no clickable label, so it cannot be clicked/);
  assert.match(src, /if \(r\.width > 0 && r\.height > 0\) return null;/,
    'a control that HAS a box must still be clicked normally');
});

// ---- page_text paging (no browser needed) ----------------------------------
// 2026-10-11: 33 AI-lane runs in 24h, 0 submissions. 23 of the needs_answer blocks said the same
// thing — "the posting text kept truncating so check_fit could not be run". page_text clipped at
// MAX_RESULT (1800) and took no arguments, so re-reading a 4-10k posting returned the identical
// first 1800 characters forever and the agent correctly refused to tailor a résumé it could not
// ground. These assertions are the regression.
test('page_text pages through a whole posting instead of clipping forever', () => {
  const posting = Array.from({ length: 9000 }, (_, i) => String.fromCharCode(97 + (i % 26))).join('');
  assert.equal(posting.length, 9000);

  const first = bt.pageTextWindow(posting, undefined);
  assert.match(first, /offset=3000 to continue/, 'the first window must say how to get the next one');
  assert.ok(first.includes(posting.slice(0, bt.PAGE_TEXT_WINDOW)), 'first window is the head of the page');

  // Walk the offsets the tool itself hands back and reassemble the posting.
  let seen = '';
  let offset = 0;
  const windows = [];
  for (let i = 0; i < 20; i += 1) {
    const out = bt.pageTextWindow(posting, offset);
    windows.push(out);
    const body = out.replace(/^\(characters [\d-]+ of \d+\)\n/, '').replace(/\n…\(.*\)$/s, '');
    seen += body;
    const m = out.match(/offset=(\d+) to continue/);
    if (!m) break;
    offset = Number(m[1]);
  }
  assert.equal(seen, posting, 'paging must reconstruct the posting exactly — no gaps, no overlap');
  assert.match(windows[windows.length - 1], /end of page text/, 'the last window must say it is the end');
  assert.equal(windows.length, 3, '9000 chars at a 3000 window is exactly 3 reads');
});

test('page_text offsets past the end stop cleanly rather than erroring', () => {
  assert.match(bt.pageTextWindow('short posting', 99999), /end of page text/);
  assert.match(bt.pageTextWindow('', 0), /end of page text/);
  assert.match(bt.pageTextWindow('short posting', -5), /short posting/,
    'a negative offset must not slice from the tail and hide the top of the posting');
  assert.match(bt.pageTextWindow('short posting', 'garbage'), /short posting/);
});

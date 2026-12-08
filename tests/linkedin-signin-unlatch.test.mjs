// The LinkedIn signed-out latch must be releasable by PROOF of a signed-in browser, not only by a LinkedIn success.
//
// Live, Dad's lane, 7-8 Dec 2026: the latch was set at 20:21Z on 7 Dec. Pierre signed back in from the BotView viewer
// at 18:01Z on 8 Dec (BotView's own log: "LinkedIn signed in again (signed in from the viewer)"). The latch did not
// move, because it cleared only when a LinkedIn task succeeded, and while it is set no LinkedIn task is handed out.
// A deadlock: 0 LinkedIn applications for a day on a signed-in browser, and BotView kept re-reading the stale latch
// and marking LinkedIn "signed out" again an hour after the sign-in.
//
// The fix: the extension's LinkedIn search page reports the signed-in global nav to POST /auto-apply/signed-in, which
// releases the latch when the page was seen after the latch was set.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const require = createRequire(import.meta.url);
const db = require(path.join(root, 'app', 'src', 'db.js'));
const server = require(path.join(root, 'app', 'src', 'server.js'));
const { linkedInSessionState } = await import(pathToFileURL(path.join(root, 'extension', 'content', 'discover.js')).href);

let dir, srv, base, token;
test.before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jat-li-unlatch-'));
  db.open(dir);
  srv = await server.startServer(0, { userDataDir: dir });
  base = `http://127.0.0.1:${srv.address().port}`;
  token = server.getToken();
});
test.after(() => {
  try { server.stopServer(); } catch {}
  try { db.close(); } catch {}
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
});

const H = () => ({ 'X-JAT-Token': token, 'Content-Type': 'application/json' });
const post = async (p, body) => { const r = await fetch(base + p, { method: 'POST', headers: H(), body: JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
const signedIn = (extra = {}) => ({ site: 'linkedin', state: 'signed-in', source: 'extension-discovery', evidence: 'global-nav on search page', seenAt: Date.now(), ...extra });
let n = 0;
const linkedInJob = () => db.upsertJob({ title: `Developer ${++n}`, company: `Co${n}`, jobUrl: `https://www.linkedin.com/jobs/view/90000${n}/`, source: 'linkedin', status: 'saved' }).job;
const latch = async () => { db.setSignedOut('linkedin-signed-out - test'); await new Promise((r) => setTimeout(r, 5)); };

// ------------------------------------------------------------------------------------------------ the deadlock case
test('DEADLOCK: a latched lane holds every LinkedIn job, and a signed-in page report releases it', async () => {
  await latch();
  const job = linkedInJob();
  // The deadlock itself: the latch's only self-clear is a LinkedIn success, and no LinkedIn job is eligible.
  assert.equal(db.isSignedOut(), true);
  assert.equal(db.signedOutEligible(job), false, 'a latched lane must hold LinkedIn work (that half is correct)');
  // The way out: proof the browser is signed in, seen after the latch.
  const r = await post('/auto-apply/signed-in', signedIn());
  assert.equal(r.status, 200);
  assert.equal(r.body.cleared, true, JSON.stringify(r.body));
  assert.equal(r.body.signedOut, false);
  assert.equal(db.isSignedOut(), false);
  assert.equal(db.signedOutEligible(job), true, 'LinkedIn work is dispatchable again');
});

test('a page seen BEFORE the sign-out cannot undo it (a scan that loaded first, then the wall)', async () => {
  const before = Date.now() - 60000;
  await latch();
  const r = await post('/auto-apply/signed-in', signedIn({ seenAt: before }));
  assert.equal(r.status, 200);
  assert.equal(r.body.cleared, false);
  assert.equal(r.body.reason, 'evidence-older-than-sign-out');
  assert.equal(db.isSignedOut(), true);
  db.clearSignedOut();
});

test('only site linkedin with state signed-in counts', async () => {
  await latch();
  for (const bad of [{ site: 'indeed' }, { state: 'signed-out' }, { state: 'unknown' }, { site: '' }]) {
    const r = await post('/auto-apply/signed-in', signedIn(bad));
    assert.equal(r.status, 400, JSON.stringify(bad));
  }
  assert.equal(db.isSignedOut(), true, 'nothing but a signed-in LinkedIn report releases the latch');
  db.clearSignedOut();
});

test('a missing or future seenAt is refused', async () => {
  await latch();
  for (const seenAt of [undefined, 0, 'soon', Date.now() + 3600e3]) {
    const r = await post('/auto-apply/signed-in', signedIn({ seenAt }));
    assert.equal(r.body.cleared, false, String(seenAt));
    assert.equal(r.body.reason, 'bad-seen-at', String(seenAt));
  }
  assert.equal(db.isSignedOut(), true);
  db.clearSignedOut();
});

test('a report on a lane that is not latched is a harmless no-op', async () => {
  db.clearSignedOut();
  const r = await post('/auto-apply/signed-in', signedIn());
  assert.equal(r.status, 200);
  assert.equal(r.body.cleared, false);
  assert.equal(r.body.reason, 'not-signed-out');
  assert.equal(db.isSignedOut(), false);
});

test('the manual clear and the success self-clear still work (nothing removed)', () => {
  const srvSrc = fs.readFileSync(path.join(root, 'app', 'src', 'server.js'), 'utf8');
  assert.match(srvSrc, /pathname === '\/auto-apply\/signed-out\/clear'/);
  assert.match(srvSrc, /\['done', 'awaiting_review'\]\.includes\(String\(body\.state \|\| ''\)\) && db\.isSignedOut\(\)/);
});

// ------------------------------------------------------------------------------------------- the extension's evidence
const LI = 'www.linkedin.com';
test('the signed-in search page is recognised (nav labels, verbatim shape)', () => {
  const ok = '0 notifications Skip to search Skip to main content Home 52 My Network Jobs 22 Messaging Notifications Me';
  assert.equal(linkedInSessionState({ host: LI, text: ok }), 'signed-in');
  assert.equal(linkedInSessionState({ host: LI, hasNavEl: true, text: 'Jobs' }), 'signed-in', 'the nav element alone is enough');
});

test('the signed-out search page is never called signed-in', () => {
  const live = 'Skip to main content LinkedIn Java Full stack Developer in North York, ON Expand search Join now Sign in';
  assert.equal(linkedInSessionState({ host: LI, text: live }), 'signed-out');
  assert.equal(linkedInSessionState({ host: LI, hasPassword: true, text: 'Email or phone Password' }), 'signed-out');
  assert.equal(linkedInSessionState({ host: LI, text: 'Continue with google Sign in with Email' }), 'signed-out');
});

test('mixed or thin signals are "unknown", never "signed-in" (a false signed-in would release LinkedIn work)', () => {
  assert.equal(linkedInSessionState({ host: LI, text: 'My Network Messaging Join now Sign in' }), 'unknown');
  assert.equal(linkedInSessionState({ host: LI, hasNavEl: true, hasPassword: true, text: '' }), 'unknown');
  assert.equal(linkedInSessionState({ host: LI, text: 'My Network' }), 'unknown', 'one nav label is not enough');
  assert.equal(linkedInSessionState({ host: LI, text: '' }), 'unknown');
  assert.equal(linkedInSessionState({ host: 'www.indeed.com', hasNavEl: true, text: 'My Network Messaging' }), 'unknown');
  assert.equal(linkedInSessionState({ host: 'evil-linkedin.com', hasNavEl: true, text: 'My Network Messaging' }), 'unknown');
});

test('the extension reports only a signed-in LinkedIn search page, with the page time', () => {
  const bg = fs.readFileSync(path.join(root, 'extension', 'background.js'), 'utf8');
  const disc = fs.readFileSync(path.join(root, 'extension', 'content', 'discover.js'), 'utf8');
  assert.match(bg, /board === 'linkedin' && resp && resp\.session === 'signed-in'/);
  assert.match(bg, /'\/auto-apply\/signed-in', \{ site: 'linkedin', state: 'signed-in'[^}]*seenAt: resp\.sessionSeenAt \}/);
  assert.match(disc, /session, sessionSeenAt: Date\.now\(\)/);
});

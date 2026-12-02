// Company pages that carry ?gh_jid= but never expose the Greenhouse board token (embed not loaded
// yet, or loaded through a script with no `for=`). Movable Ink, 2026-10-14: every AI run parked on
// "resume upload could not be attached" because the form was never reached. The board is guessed
// from the company's own domain and confirmed against Greenhouse's public API before navigating.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const cdp = require(path.join(here, '..', 'app', 'src', 'browser', 'cdp.js'));

test('candidates come from the company domain, never the generic labels', () => {
  assert.deepEqual(cdp.greenhouseBoardCandidates('https://movableink.com/job-listing?gh_jid=8237020'),
    [{ board: 'movableink', jid: '8237020' }]);
  assert.deepEqual(cdp.greenhouseBoardCandidates('https://careers.acme-labs.ca/jobs?gh_jid=12').map((c) => c.board),
    ['acme-labs', 'acmelabs']);
});
test('no gh_jid, or a non-numeric one, gives no candidates', () => {
  assert.deepEqual(cdp.greenhouseBoardCandidates('https://movableink.com/careers'), []);
  assert.deepEqual(cdp.greenhouseBoardCandidates('https://movableink.com/x?gh_jid=abc'), []);
  assert.deepEqual(cdp.greenhouseBoardCandidates('not a url'), []);
});
test('a candidate is only used when the Greenhouse API confirms it', async () => {
  const seen = [];
  const fake = async (url) => { seen.push(url); return { ok: /boards\/acmelabs\//.test(url) }; };
  const got = await cdp.resolveGreenhouseBoard('https://careers.acme-labs.ca/jobs?gh_jid=12', fake);
  assert.equal(got, 'https://job-boards.greenhouse.io/embed/job_app?for=acmelabs&token=12');
  assert.equal(seen.length, 2, 'the wrong guess cost exactly one lookup');
});
test('every guess rejected means no navigation at all', async () => {
  const got = await cdp.resolveGreenhouseBoard('https://movableink.com/job-listing?gh_jid=8237020', async () => ({ ok: false }));
  assert.equal(got, null);
});
test('a network error on one guess is not fatal', async () => {
  const got = await cdp.resolveGreenhouseBoard('https://movableink.com/job-listing?gh_jid=8237020', async () => { throw new Error('offline'); });
  assert.equal(got, null);
});

// Konrad, 2026-12-01: konrad.com renders its own form; the Greenhouse board is "konradgroup".
test('a suffixed board is tried only after the plain guesses miss, and only counts when it points back', async () => {
  const href = 'https://www.konrad.com/careers/job/7989358003?gh_jid=7989358003';
  assert.ok(cdp.greenhouseBoardSuffixCandidates(href).some((c) => c.board === 'konradgroup'));
  const seen = [];
  const fake = async (url) => {
    seen.push(url);
    if (/boards\/konradgroup\//.test(url)) return { ok: true, json: async () => ({ absolute_url: 'https://www.konrad.com/careers/job/7989358003?gh_jid=7989358003' }) };
    if (/boards\/konradinc\//.test(url)) return { ok: true, json: async () => ({ absolute_url: 'https://someone-else.com/jobs/1' }) };
    return { ok: false };
  };
  const got = await cdp.resolveGreenhouseBoard(href, fake);
  assert.equal(got, 'https://job-boards.greenhouse.io/embed/job_app?for=konradgroup&token=7989358003');
  assert.match(seen[0], /boards\/konrad\//, 'the plain guess goes first');
});
test('a suffixed board that belongs to another company is never used', async () => {
  const fake = async (url) => (/boards\/movableinkgroup\//.test(url)
    ? { ok: true, json: async () => ({ absolute_url: 'https://other.example.com/x' }) } : { ok: false });
  assert.equal(await cdp.resolveGreenhouseBoard('https://movableink.com/job-listing?gh_jid=8237020', fake), null);
});

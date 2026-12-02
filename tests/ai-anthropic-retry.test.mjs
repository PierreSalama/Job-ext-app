// A dropped API connection is retried (2026-12-02). Server-PC lost 27 apply runs since 28 Nov to a
// single "fetch failed" with the claude-cli fallback signed out. Global fetch is stubbed throughout.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const anthropic = require(path.join(here, '..', 'app', 'src', 'ai', 'anthropic.js'));

const OK = { content: [{ type: 'text', text: 'hello' }], usage: { input_tokens: 3, output_tokens: 1 } };
const dropped = () => Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
const cfg = { apiKey: 'k', model: 'claude-haiku-5-5', netRetryDelaysMs: [1, 1] };

async function withFetch(impl, fn) {
  const orig = globalThis.fetch;
  globalThis.fetch = impl;
  try { return await fn(); } finally { globalThis.fetch = orig; }
}

test('a dropped connection is retried and the second answer is used', async () => {
  let n = 0;
  const got = await withFetch(async () => {
    n++;
    if (n === 1) throw dropped();
    return { ok: true, status: 200, json: async () => OK, text: async () => '' };
  }, () => anthropic.generate({ prompt: 'hi', cfg }));
  assert.equal(n, 2);
  assert.equal(got.text, 'hello');
});

test('the retry sends the very same request body', async () => {
  const bodies = [];
  await withFetch(async (url, init) => {
    bodies.push(init.body);
    if (bodies.length < 3) throw dropped();
    return { ok: true, status: 200, json: async () => OK, text: async () => '' };
  }, () => anthropic.generate({ prompt: 'same', cfg }));
  assert.equal(bodies.length, 3);
  assert.equal(new Set(bodies).size, 1);
});

test('three drops in a row still fail as ANTHROPIC_NET, naming the cause', async () => {
  let n = 0;
  await assert.rejects(
    withFetch(async () => { n++; throw dropped(); }, () => anthropic.generate({ prompt: 'hi', cfg })),
    (e) => e.code === 'ANTHROPIC_NET' && /ECONNRESET/.test(e.message),
  );
  assert.equal(n, 3);
});

test('a timeout is not retried: that is a slow answer, not a lost one', async () => {
  let n = 0;
  await assert.rejects(
    withFetch(async () => { n++; throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }); },
      () => anthropic.generate({ prompt: 'hi', cfg })),
    (e) => e.code === 'ANTHROPIC_NET',
  );
  assert.equal(n, 1);
});

test('an HTTP error answer is not retried here (the chain handles 4xx/5xx)', async () => {
  let n = 0;
  await assert.rejects(
    withFetch(async () => { n++; return { ok: false, status: 500, json: async () => ({}), text: async () => 'boom' }; },
      () => anthropic.generate({ prompt: 'hi', cfg })),
    (e) => e.code === 'ANTHROPIC_HTTP',
  );
  assert.equal(n, 1);
});

test('the default is two retries, one and three seconds apart', () => {
  assert.deepEqual(anthropic.NET_RETRY_DELAYS_MS, [1000, 3000]);
});

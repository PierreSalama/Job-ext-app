// Workday board discovery, chunk 1 (count only). Runs entirely offline: the CXS responses are a
// recorded Ledcor page (tests/fixtures/workday-ledcor-jobs.json, captured 2026-12-01) plus small
// synthetic pages for pagination and errors. No test touches the network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const wd = require(path.join(here, '..', 'app', 'src', 'discovery', 'workday-boards.js'));
const ledcor = JSON.parse(fs.readFileSync(path.join(here, 'fixtures', 'workday-ledcor-jobs.json'), 'utf8'));

const NOW = Date.parse('2026-12-01T21:00:00Z');
const DAD = {
  keywords: ['project manager', 'senior project manager', 'construction manager', 'infrastructure project manager'],
  excludeKeywords: ['director', 'intern', 'software'],
  locations: ['Toronto, Ontario, Canada', 'Mississauga, Ontario, Canada', 'Markham, Ontario, Canada'],
  country: 'Canada',
};
const noSleep = async () => {};

// A fake client that answers from a script of responses and records every call.
function scriptedClient(responses) {
  const calls = [];
  return {
    calls,
    async post(url, body) {
      calls.push({ url, body });
      const r = responses.length ? responses.shift() : { status: 200, json: { total: 0, jobPostings: [] } };
      return typeof r === 'function' ? r(url, body) : r;
    },
  };
}

// ---- board specs ----

test('parseBoardSpec reads the short form, a careers URL and an object', () => {
  assert.deepEqual(wd.parseBoardSpec('ledcor.wd3/ledcor/Ledcor_External'),
    { host: 'ledcor.wd3.myworkdayjobs.com', tenant: 'ledcor', site: 'Ledcor_External', label: 'ledcor' });
  assert.deepEqual(wd.parseBoardSpec('https://ledcor.wd3.myworkdayjobs.com/en-US/Ledcor_External/details/x'),
    { host: 'ledcor.wd3.myworkdayjobs.com', tenant: 'ledcor', site: 'Ledcor_External', label: 'ledcor' });
  assert.deepEqual(wd.parseBoardSpec({ host: 'slihrms.wd3', tenant: 'slihrms', site: 'Careers', label: 'AtkinsRealis' }),
    { host: 'slihrms.wd3.myworkdayjobs.com', tenant: 'slihrms', site: 'Careers', label: 'AtkinsRealis' });
});

test('parseBoardSpec refuses anything that is not a Workday board', () => {
  for (const bad of ['', null, 'ledcor/Ledcor_External', 'https://example.com/jobs', 'https://ledcor.wd3.myworkdayjobs.com/',
    { host: 'evil.com', tenant: 'x', site: 'y' }, 'a.wd3//site']) {
    assert.equal(wd.parseBoardSpec(bad), null, `should refuse ${JSON.stringify(bad)}`);
  }
});

test('cxsUrl and postingUrl build the public endpoints', () => {
  const b = wd.parseBoardSpec('ledcor.wd3/ledcor/Ledcor_External');
  assert.equal(wd.cxsUrl(b), 'https://ledcor.wd3.myworkdayjobs.com/wday/cxs/ledcor/Ledcor_External/jobs');
  assert.equal(wd.postingUrl(b, '/job/Whitby-ON/Project-Manager--Infrastructure_R31906'),
    'https://ledcor.wd3.myworkdayjobs.com/Ledcor_External/job/Whitby-ON/Project-Manager--Infrastructure_R31906');
  assert.equal(wd.postingUrl(b, ''), '');
});

// ---- dates ----

test('parsePostedOn turns Workday relative text into a date, and 30+ is never exact', () => {
  assert.equal(wd.parsePostedOn('Posted Today', NOW).ageDays, 0);
  assert.equal(wd.parsePostedOn('Posted Yesterday', NOW).ageDays, 1);
  const five = wd.parsePostedOn('Posted 5 Days Ago', NOW);
  assert.equal(five.ageDays, 5);
  assert.equal(five.approx, false);
  assert.equal(five.postedAt, new Date(NOW - 5 * 86400000).toISOString());
  const old = wd.parsePostedOn('Posted 30+ Days Ago', NOW);
  assert.equal(old.ageDays, 30);
  assert.equal(old.approx, true);
  assert.deepEqual(wd.parsePostedOn('', NOW), { postedAt: null, ageDays: null, approx: true });
  assert.equal(wd.parsePostedOn('something else', NOW).postedAt, null);
});

// ---- normalisation against the recorded Ledcor page ----

test('normalizeWorkdayPosting maps a real Ledcor posting to the shared job contract', () => {
  const b = wd.parseBoardSpec({ host: 'ledcor.wd3', tenant: 'ledcor', site: 'Ledcor_External', label: 'Ledcor' });
  const raw = ledcor.jobPostings.find((p) => p.title === 'Project Manager, Infrastructure');
  const job = wd.normalizeWorkdayPosting(raw, b, NOW);
  assert.equal(job.title, 'Project Manager, Infrastructure');
  assert.equal(job.company, 'Ledcor');
  assert.match(job.location, /Whitby, ON/);
  assert.equal(job.jobUrl, 'https://ledcor.wd3.myworkdayjobs.com/Ledcor_External/job/Whitby-ON/Project-Manager--Infrastructure_R31906');
  assert.equal(job.source, 'workday');
  assert.equal(job.externalId, 'workday:ledcor:R31906');
  assert.equal(job.applyCapability, 'account-required');
  assert.equal(job.postedAgeDays, 1);
  assert.equal(job.remote, false);
});

test('a multi-location posting takes its city from the externalPath', () => {
  const b = wd.parseBoardSpec('ledcor.wd3/ledcor/Ledcor_External');
  const raw = ledcor.jobPostings.find((p) => p.title === 'Construction Manager - Powerline Construction');
  const job = wd.normalizeWorkdayPosting(raw, b, NOW);
  assert.match(job.location, /7 Locations/);
  assert.match(job.location, /Milton ON/);
});

test('normalizeWorkdayPosting rejects records with no title or path', () => {
  const b = wd.parseBoardSpec('ledcor.wd3/ledcor/Ledcor_External');
  assert.equal(wd.normalizeWorkdayPosting({ title: 'x' }, b, NOW), null);
  assert.equal(wd.normalizeWorkdayPosting({ externalPath: '/job/a/b_R1' }, b, NOW), null);
  assert.equal(wd.normalizeWorkdayPosting(null, b, NOW), null);
});

// ---- matching ----

test('titleFits takes a phrase or all words of one, with no software fallback', () => {
  assert.ok(wd.titleFits('Project Manager, Infrastructure', DAD.keywords));
  assert.ok(wd.titleFits('Infrastructure Project Manager', DAD.keywords));
  assert.ok(wd.titleFits('Manager of Projects - Infrastructure, Project', ['infrastructure project manager']));
  assert.ok(!wd.titleFits('Software Engineer', DAD.keywords), 'no software-engineer fallback for this feed');
  assert.ok(!wd.titleFits('Mine Superintendent', DAD.keywords));
  assert.ok(wd.titleFits('Anything', []), 'no keywords keeps everything');
});

test('titleExcluded matches whole words only', () => {
  assert.ok(wd.titleExcluded('Director, Project Delivery', DAD.excludeKeywords));
  assert.ok(wd.titleExcluded('Project Manager Intern', DAD.excludeKeywords));
  assert.ok(!wd.titleExcluded('Internal Projects Manager', DAD.excludeKeywords), '"intern" must not hit "internal"');
  assert.ok(!wd.titleExcluded('Project Manager', []));
});

test('locationFits matches by city, widens a GTA target to the GTA, and never on country alone', () => {
  const L = DAD.locations;
  assert.ok(wd.locationFits('Toronto, ON', L, 'Canada'));
  assert.ok(wd.locationFits('Whitby, ON', L, 'Canada'), 'GTA widening');
  assert.ok(wd.locationFits('7 Locations | Milton ON', L, 'Canada'));
  assert.ok(wd.locationFits('CA.ON.Toronto.191 The West Mall', L, 'Canada'), 'Workday dotted location codes');
  assert.ok(!wd.locationFits('Edmonton, AB', L, 'Canada'));
  assert.ok(!wd.locationFits('Vancouver-British Columbia-Canada', L, 'Canada'), 'country alone is not enough');
  assert.ok(!wd.locationFits('Hamilton-Ontario-Canada', L, 'Canada'), 'province alone is not enough');
  assert.ok(!wd.locationFits('Ottawa Office Queensview Drive', L, 'Canada'));
  assert.ok(!wd.locationFits('Reno, NV', L, 'Canada'));
  assert.ok(wd.locationFits('Remote - Canada', L, 'Canada', { remote: true }), 'remote in his country passes');
  assert.ok(!wd.locationFits('Remote - United States', L, 'Canada', { remote: true }));
  assert.ok(!wd.locationFits('Torontonian Way, Calgary', L, 'Canada'), 'whole words only');
  assert.ok(!wd.locationFits('Whitby, ON', ['Calgary, Alberta, Canada'], 'Canada'), 'no GTA widening for a non-GTA target');
  assert.ok(wd.locationFits('Anywhere', [], ''), 'no targets keeps everything');
});

// ---- fetchBoard ----

test('fetchBoard pages until a short page, dedupes by externalPath, and spaces requests', async () => {
  const page1 = { total: 25, jobPostings: Array.from({ length: 20 }, (_, i) => ({ title: `PM ${i}`, externalPath: `/job/Toronto-ON/PM_${i}` })) };
  const page2 = { total: 25, jobPostings: [{ title: 'PM 0', externalPath: '/job/Toronto-ON/PM_0' }, { title: 'PM 20', externalPath: '/job/Toronto-ON/PM_20' }] };
  const client = scriptedClient([{ status: 200, json: page1 }, { status: 200, json: page2 }]);
  const sleeps = [];
  const r = await wd.fetchBoard(wd.parseBoardSpec('acme.wd1/acme/Careers'), {
    searchTexts: ['project manager'], client, maxPages: 3, sleep: async (ms) => sleeps.push(ms), spacingMs: 1500,
  });
  assert.equal(r.ok, true);
  assert.equal(r.total, 25);
  assert.equal(r.postings.length, 21);
  assert.equal(client.calls.length, 2);
  assert.deepEqual(client.calls.map((c) => c.body.offset), [0, 20]);
  assert.equal(client.calls[0].body.limit, 20);
  assert.equal(client.calls[0].body.searchText, 'project manager');
  assert.deepEqual(sleeps, [1500]);
});

test('fetchBoard stops on a 429 and reports it, keeping what it already had', async () => {
  const client = scriptedClient([
    { status: 200, json: { total: 1, jobPostings: [{ title: 'PM', externalPath: '/job/Toronto-ON/PM_1' }] } },
    { status: 429, json: null },
    { status: 200, json: { total: 1, jobPostings: [{ title: 'never', externalPath: '/job/x/never_9' }] } },
  ]);
  const r = await wd.fetchBoard(wd.parseBoardSpec('acme.wd1/acme/Careers'), { searchTexts: ['a', 'b', 'c'], client, sleep: noSleep });
  assert.equal(r.status, 429);
  assert.equal(r.error, 'HTTP 429');
  assert.equal(r.postings.length, 1);
  assert.equal(client.calls.length, 2, 'no request after the 429');
});

test('fetchBoard on a wrong board name reports not-ok with no postings', async () => {
  const client = scriptedClient([{ status: 422, json: null }]);
  const r = await wd.fetchBoard(wd.parseBoardSpec('acme.wd1/acme/Nope'), { client, sleep: noSleep });
  assert.equal(r.ok, false);
  assert.equal(r.status, 422);
  assert.deepEqual(r.postings, []);
});

// ---- shadowCount ----

test('shadowCount on the recorded Ledcor page counts the GTA fits and the recent ones', async () => {
  const client = scriptedClient([{ status: 200, json: ledcor }]);
  const out = await wd.shadowCount(['ledcor.wd3/ledcor/Ledcor_External'], { ...DAD, client, now: NOW, sleep: noSleep });
  const b = out.boards[0];
  assert.equal(b.ok, true);
  assert.equal(b.seen, 20);
  // Whitby PM (yesterday), Milton construction manager (14 days), Bradford assistant PM (30+).
  // Not: Ottawa senior PM (no Ontario signal in its text), Edmonton PM, coordinators, superintendents.
  assert.deepEqual(b.examples.map((e) => e.title).sort(), [
    'Assistant Project Manager, Buildings Construction',
    'Construction Manager - Powerline Construction',
    'Project Manager, Infrastructure',
  ]);
  assert.equal(b.fits, 3);
  assert.equal(b.recent, 1, 'only the Whitby role is inside 7 days; 30+ never counts as recent');
  assert.deepEqual(out.totals, { boards: 1, reachable: 1, fits: 3, recent: 1 });
});

test('shadowCount never writes anywhere: it only calls the client', async () => {
  const client = scriptedClient([{ status: 200, json: ledcor }]);
  const before = JSON.stringify(ledcor);
  await wd.shadowCount(['ledcor.wd3/ledcor/Ledcor_External'], { ...DAD, client, now: NOW, sleep: noSleep });
  assert.equal(JSON.stringify(ledcor), before, 'input untouched');
  assert.ok(client.calls.every((c) => c.url.includes('/wday/cxs/')), 'only the public search endpoint is called');
});

test('shadowCount keeps going past a bad spec and an unreachable board', async () => {
  const client = scriptedClient([{ status: 404, json: null }, { status: 200, json: ledcor }]);
  const out = await wd.shadowCount(['not a board', 'gone.wd1/gone/Careers', 'ledcor.wd3/ledcor/Ledcor_External'],
    { ...DAD, client, now: NOW, sleep: noSleep });
  assert.equal(out.boards.length, 3);
  assert.equal(out.boards[0].error, 'unreadable board spec');
  assert.equal(out.boards[1].ok, false);
  assert.equal(out.boards[1].status, 404);
  assert.equal(out.boards[2].fits, 3);
  assert.deepEqual(out.totals, { boards: 3, reachable: 1, fits: 3, recent: 1 });
});

// ---- curl client (no real process) ----

test('createCurlClient parses the status line and body, and survives a failed launch', async () => {
  let seenArgs;
  const ok = wd.createCurlClient({ execFileFn: (cmd, args, opts, cb) => { seenArgs = { cmd, args, opts }; cb(null, '{"total":2,"jobPostings":[]}\n200'); } });
  const r = await ok.post('https://acme.wd1.myworkdayjobs.com/wday/cxs/acme/Careers/jobs', { searchText: 'pm' });
  assert.equal(r.status, 200);
  assert.equal(r.json.total, 2);
  assert.equal(seenArgs.cmd, 'curl');
  assert.ok(seenArgs.args.includes('--data'));
  assert.equal(seenArgs.args[seenArgs.args.indexOf('--data') + 1], '{"searchText":"pm"}');
  assert.equal(seenArgs.opts.windowsHide, true, 'no console window on his PC');

  const limited = wd.createCurlClient({ execFileFn: (c, a, o, cb) => cb(null, 'Too Many Requests\n429') });
  assert.deepEqual(await limited.post('u', {}), { status: 429, json: null });

  const broken = wd.createCurlClient({ execFileFn: (c, a, o, cb) => cb(new Error('ENOENT'), '') });
  const b = await broken.post('u', {});
  assert.equal(b.status, 0);
  assert.equal(b.json, null);
  assert.match(b.error, /ENOENT/);

  const garbled = wd.createCurlClient({ execFileFn: (c, a, o, cb) => cb(null, '<html>\n200') });
  assert.deepEqual(await garbled.post('u', {}), { status: 200, json: null });
});

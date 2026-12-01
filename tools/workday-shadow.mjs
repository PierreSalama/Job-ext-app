// Workday shadow count (chunk 1 of the Workday plan): what a Workday scan WOULD find for one
// person, without writing anything to any queue or database.
//
//   node tools/workday-shadow.mjs --settings targets.json [--boards a.wd3/a/Site,...] [--json]
//
// targets.json holds only the job-targeting fields of a person's autoApply settings:
//   {"keywords":[...], "excludeKeywords":[...], "locations":[...], "country":"Canada"}
// (never the whole settings object, which also holds keys). With no --boards it scans the seed
// list app/src/discovery/workday-seed-boards.json. Public endpoints only, one request every 1.5 s.
import { createRequire } from 'node:module';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const wd = require(path.join(here, '..', 'app', 'src', 'discovery', 'workday-boards.js'));

const args = process.argv.slice(2);
const val = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
const settingsPath = val('--settings');
const t = settingsPath ? JSON.parse(fs.readFileSync(settingsPath, 'utf8').replace(/^﻿/, '')) : {};
const boards = val('--boards')
  ? val('--boards').split(',').map((s) => s.trim()).filter(Boolean)
  : JSON.parse(fs.readFileSync(path.join(here, '..', 'app', 'src', 'discovery', 'workday-seed-boards.json'), 'utf8'));
// The same three searches the 2026-12-01 probe ran, so the numbers can be compared.
const searchTexts = val('--search') ? val('--search').split('|') : ['project manager Toronto', 'construction manager Ontario', 'project engineer Ontario'];

const out = await wd.shadowCount(boards, {
  keywords: t.keywords || [], excludeKeywords: t.excludeKeywords || [], locations: t.locations || [], country: t.country || '',
  searchTexts,
});

if (args.includes('--json')) { console.log(JSON.stringify(out, null, 2)); process.exit(0); }
const rows = [...out.boards].sort((a, b) => (b.fits || 0) - (a.fits || 0));
for (const b of rows) {
  const state = b.ok ? `seen=${String(b.seen).padStart(3)} fits=${String(b.fits).padStart(2)} recent=${b.recent}` : `MISS ${b.error}`;
  console.log(`${(b.label || b.spec).padEnd(24)} ${state}${b.examples && b.examples.length ? '  e.g. ' + b.examples.map((e) => `${e.title} (${e.location.split(' | ')[0]}, ${e.postedAgeDays ?? '?'}d)`).join('; ') : ''}`.slice(0, 260));
}
const x = out.totals;
console.log(`\nboards ${x.reachable}/${x.boards} reachable | fits ${x.fits} | posted in last 7 days ${x.recent}`);

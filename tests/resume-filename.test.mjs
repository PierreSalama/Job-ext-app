// The tailored résumé is named for the person applying, not for Pierre (3 Dec 2026).
// Dad's agent kept refusing to submit because his own résumé was saved as PierreSalama_<company>.pdf.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const { makeDocumentTools, candidateFileStem } = require(path.join(root, 'app/src/ai/tools/documents.js'));

test("file stem comes from the profile, with the person's casing", () => {
  assert.equal(candidateFileStem({ data: { firstName: 'Ashraf', lastName: 'Salama', fullName: 'Ashraf Salama' } }), 'AshrafSalama');
  assert.equal(candidateFileStem({ data: { firstName: 'pierre', lastName: 'salama', fullName: 'Pierre Salama' } }), 'PierreSalama');
  assert.equal(candidateFileStem({ data: { firstName: 'pierre', lastName: 'salama' } }), 'PierreSalama');
  assert.equal(candidateFileStem({ data: { fullName: "Anne-Marie O'Neil" } }), 'AnneMarieONeil');
  assert.equal(candidateFileStem({ data: { fullName: 'Hélène Côté' } }), 'HélèneCôté');
});
test('no name on the profile never falls back to another person', () => {
  for (const p of [null, {}, { data: {} }, { data: { fullName: '  ' } }]) assert.equal(candidateFileStem(p), 'Resume');
});
test("write_resume saves the PDF under the applying person's name", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jat-fn-'));
  try {
    const tpl = path.join(dir, 'tpl.html'); fs.writeFileSync(tpl, '<html><head><style></style></head><body></body></html>');
    const tools = makeDocumentTools({ root: dir, template: tpl, candidateName: 'AshrafSalama', render: async (_src, out) => { fs.writeFileSync(out, '%PDF'); return 4; } }).tools;
    const w = tools.find((t) => t.name === 'write_resume');
    await w.run({ company: 'Stack Adapt', bodyHtml: '<h1>Ashraf Salama</h1>' });
    const pdfs = fs.readdirSync(path.join(dir, 'stack-adapt')).filter((f) => f.endsWith('.pdf'));
    assert.deepEqual(pdfs, ['AshrafSalama_stackadapt.pdf']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

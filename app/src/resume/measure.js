'use strict';
// Measure how full a résumé page is, in real Chrome (the same browser that prints the PDF).
// The page is laid out at the printable width (7.5in); a script compares the content height with
// the printable height (10.28in on Letter with 0.36in top/bottom margins) and writes the ratio
// into the DOM, which --dump-dom returns. pdfPages() then confirms the printed PDF is ONE page.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const PRINTABLE_PX = 10.28 * 96;

function measureFill(html, chrome, { timeoutMs = 30000 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jat-fill-'));
  const file = path.join(dir, 'page.html');
  const probe = `<script>window.addEventListener('load',()=>{document.fonts.ready.then(()=>{const p=document.querySelector('.page');`
    + `document.body.setAttribute('data-fill',String(p.getBoundingClientRect().height/${PRINTABLE_PX}));});});</script>`;
  fs.writeFileSync(file, html.replace('</body>', `${probe}</body>`).replace(/@media screen \{[^}]*\{[^}]*\}[^}]*\{[^}]*\}\s*\}/, ''));
  return new Promise((resolve, reject) => {
    const child = spawn(chrome, ['--headless=new', '--disable-gpu', `--user-data-dir=${path.join(dir, 'prof')}`,
      '--virtual-time-budget=4000', '--dump-dom', 'file:///' + file.replace(/\\/g, '/')], { windowsHide: true });
    let out = '';
    const timer = setTimeout(() => { try { child.kill(); } catch {} reject(new Error('fill measure timed out')); }, timeoutMs);
    child.stdout.on('data', (d) => { out += d; });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', () => {
      clearTimeout(timer);
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
      const m = out.match(/data-fill="([\d.]+)"/);
      if (!m) return reject(new Error('Chrome returned no fill measurement'));
      resolve({ fill: Number(m[1]) });
    });
  });
}

// Count pages in a Chrome-printed PDF (page objects are written uncompressed as /Type /Page).
function pdfPages(pdfPath) {
  const s = fs.readFileSync(pdfPath).toString('latin1');
  return (s.match(/\/Type\s*\/Page(?!s)/g) || []).length;
}

module.exports = { measureFill, pdfPages, PRINTABLE_PX };

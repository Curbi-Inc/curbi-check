// Test corpus: an HTML file -> PDF printed by Chromium (Playwright). Used only to generate the .pdf fixtures.
const { chromium } = require('playwright'); const fs = require('fs');
(async () => { const b = await chromium.launch(); const p = await b.newPage(); await p.setContent(fs.readFileSync(process.argv[2], 'utf8'));
  await p.pdf({ path: process.argv[3], format: 'Letter', margin: { top: '1in', bottom: '1in', left: '1in', right: '1in' } }); await b.close(); })();

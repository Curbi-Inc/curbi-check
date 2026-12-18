#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Curbi, Inc.
// Builds the policy compiler page: the compiler, validate_policy (mcp/mcp-handler.mjs), the checker and the policy
// schema. Deterministic: the same commit always builds the same bytes. Two targets:
//   --target site --out-dir DIR   index.html + js/*, same-origin files only, no inline script. Works under curbi.io's
//                                 current header (script-src 'self'; connect-src 'self'). This is what gets hosted.
//   --target embed --out-dir DIR  fragment.html + js/*: the compiler for a host page's own chrome (curbi.io/compile/).
//   --target file --out FILE      one self-contained offline file (inline scripts, data: modules), for download.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';

const root = new URL('../../', import.meta.url), read = p => readFileSync(new URL(p, root), 'utf8');
const arg = (k, d) => (process.argv.includes(k) ? process.argv[process.argv.indexOf(k) + 1] : d);
const target = arg('--target', 'site');
const sha = s => createHash('sha256').update(s).digest('hex');
// Modules: [file name in the build, source path, {original import -> new import}].
const MODULES = [
  ['proof.mjs', 'proof/src/proof.mjs', {}],
  ['mcp-handler.mjs', 'mcp/mcp-handler.mjs', { '../proof/src/proof.mjs': './proof.mjs' }],
  ['compiler.mjs', 'adapters/policy-compiler/compiler.mjs', {}],
  ['validate.mjs', 'adapters/policy-compiler/validate.mjs', { '../../mcp/mcp-handler.mjs': './mcp-handler.mjs', './compiler.mjs': './compiler.mjs' }],
  ['document.mjs', 'adapters/policy-compiler/document.mjs', {}],
  ['docx.mjs', 'adapters/policy-compiler/docx.mjs', { './document.mjs': './document.mjs' }],
  ['pdf.mjs', 'adapters/policy-compiler/pdf.mjs', { './document.mjs': './document.mjs' }],
  ['extract.mjs', 'adapters/policy-compiler/extract.mjs', { './document.mjs': './document.mjs', './pdf.mjs': './pdf.mjs', './docx.mjs': './docx.mjs' }],
  ['builder.mjs', 'adapters/policy-compiler/builder.mjs', { './compiler.mjs': './compiler.mjs' }],
  ['templates.mjs', 'adapters/policy-compiler/templates.mjs', {}],
  ['explain.mjs', 'adapters/policy-compiler/explain.mjs', {}],
  ['convert.mjs', 'adapters/policy-compiler/convert.mjs', { './compiler.mjs': './compiler.mjs', './validate.mjs': './validate.mjs', './document.mjs': './document.mjs', './extract.mjs': './extract.mjs', './builder.mjs': './builder.mjs' }],
  ['ui.mjs', 'adapters/policy-compiler/ui.mjs', { './compiler.mjs': './compiler.mjs', './convert.mjs': './convert.mjs', './extract.mjs': './extract.mjs', './builder.mjs': './builder.mjs', './templates.mjs': './templates.mjs', './explain.mjs': './explain.mjs' }],
];
// pdf.js, vendored unmodified and pinned: each file must match vendor/pdfjs/PIN.json, or the build stops. The page
// imports it only when a PDF arrives (ui.mjs PDFJS_MAIN / PDFJS_WORKER).
const PIN = JSON.parse(read('adapters/policy-compiler/vendor/pdfjs/PIN.json'));
const VENDOR = Object.fromEntries(['pdf.min.mjs', 'pdf.worker.min.mjs'].map(f => {
  const text = read(`adapters/policy-compiler/vendor/pdfjs/${f}`);
  if (sha(text) !== PIN.files[f].sha256) throw new Error(`vendor/pdfjs/${f} does not match PIN.json`);
  return [f, text];
}));
const pdfImports = (src, rename) => {
  for (const f of Object.keys(VENDOR)) { const needle = `'./${f}'`; if (src.split(needle).length !== 2) throw new Error(`ui.mjs must name ${needle} once`); src = src.replace(needle, () => `'${rename(`./${f}`)}'`); }
  return src;
};
function moduleSource([, path, rewrites], rename = x => x) {
  let src = read(path);
  for (const [from, to] of Object.entries(rewrites)) {
    const needle = `from '${from}'`;
    if (!src.includes(needle)) throw new Error(`${path}: expected import ${from}`);
    src = src.split(needle).join(`from '${rename(to)}'`);
  }
  // Only relative imports can break when files move; node: lines inside mcp-handler's generated-test template are text.
  const left = [...src.matchAll(/^\s*import\s[^\n]*from\s+'(\.{1,2}\/[^']+)'/gm)].map(m => m[1]).filter(m => !Object.values(rewrites).map(rename).includes(m));
  if (left.length) throw new Error(`${path}: unrewritten import ${left[0]}`);
  return src;
}
const schemaJs = `window.CURBI_POLICY_SCHEMA = ${JSON.stringify(JSON.parse(read('schemas/policy.v1.schema.json'))).replace(/</g, '\\u003c')};\n`;
const esc = s => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
const examples = JSON.parse(read('adapters/policy-compiler/test/descriptions.json')).map(c => `<option value="${esc(c.description)}">${esc(c.domain)}</option>`).join('');
// Function replacers: the inlined sources contain "$&" and "$`", which a string replacement would expand.
const put = (doc, marker, value) => { if (doc.split(marker).length !== 2) throw new Error(`page.html must contain ${marker} once`); return doc.replace(marker, () => value); };
// Sample documents for "Try a sample document": three of the test corpus's policies, as Markdown and plain text.
const SAMPLE_FILES = ['01-saas-billing.md', '06-telecom-plans.txt', '15-airline.md'];
const samples = SAMPLE_FILES.map(f => ({ name: f.replace(/^\d+-/, ''), text: read(`adapters/policy-compiler/test/corpus/${f.endsWith('.md') ? 'md' : 'txt'}/${f}`) }));
const sampleOptions = samples.map(x => `<option value="${esc(x.name)}">${esc(x.name)}</option>`).join('');
// Data, not script: a JSON block the page reads with textContent. It is never executed, so script-src 'self' allows it.
const sampleData = `<script type="application/json" id="samples-data">${JSON.stringify(samples).replace(/</g, '\\u003c')}</script>`;
const { ACCEPT } = await import('./extract.mjs');
const page = (csp, scripts) => [['<!--CSP-->', csp], ['<!--SCRIPTS-->', scripts], ['<!--EXAMPLES-->', examples], ['<!--SAMPLES-->', sampleOptions], ['<!--SAMPLES-DATA-->', sampleData], ['<!--ACCEPT-->', ACCEPT]]
  .reduce((doc, [m, v]) => put(doc, m, v), read('adapters/policy-compiler/page.html'));

if (target === 'site' || target === 'embed') {
  const dir = arg('--out-dir', new URL(`dist/${target}`, import.meta.url).pathname), files = {};
  files['js/schema.js'] = schemaJs;
  files['js/receipts.js'] = read('checker/receipts.js');
  files['js/check-api.js'] = read('checker/check-api.js');
  for (const m of MODULES) files[`js/${m[0]}`] = m[0] === 'ui.mjs' ? pdfImports(moduleSource(m), x => x) : moduleSource(m);
  for (const [f, text] of Object.entries(VENDOR)) files[`js/${f}`] = text;
  files['index.html'] = page("default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; form-action 'none'",
    ['js/schema.js', 'js/receipts.js', 'js/check-api.js'].map(f => `<script src="${f}"></script>`).join('\n') + '\n<script type="module" src="js/ui.mjs"></script>');
  if (target === 'embed') {
    // The compiler inside another page (curbi.io's site chrome): its scoped styles, its <main> and its scripts, with
    // no document shell and no meta CSP (the host page's header applies). Dark mode follows the host's theme switch.
    const html = files['index.html'];
    delete files['index.html'];
    const style = /<style id="pc-style">[\s\S]*?<\/style>/.exec(html)[0], main = /<main id="pc">[\s\S]*<\/main>/.exec(html)[0];
    const scripts = html.slice(html.indexOf('</main>') + 7, html.indexOf('</body>')).trim();
    const dark = /@media \(prefers-color-scheme: dark\) \{ (#pc \{[^}]*\}) \}/;
    if (!dark.test(style)) throw new Error('page.html: expected the #pc dark-mode block');
    files['fragment.html'] = `${style.replace(dark, (_, rule) => `:root[data-c55-theme="dark"] ${rule}`)}\n${main}\n${scripts}\n`;
  }
  for (const [f, text] of Object.entries(files)) { mkdirSync(dirname(join(dir, f)), { recursive: true }); writeFileSync(join(dir, f), text); }
  const listing = Object.keys(files).sort().map(f => `${sha(files[f])}  ${f}`).join('\n');
  console.log(listing); console.log(`${sha(listing + '\n')}  (sha256 of the listing above) -> ${dir}`);
} else if (target === 'file') {
  const out = arg('--out', new URL('dist/policy-compiler.html', import.meta.url).pathname);
  const rename = to => `curbi:${to.slice(2)}`, b64 = t => 'data:text/javascript;base64,' + Buffer.from(t, 'utf8').toString('base64');
  const imports = Object.fromEntries([...MODULES.map(m => [`curbi:${m[0]}`, b64(m[0] === 'ui.mjs' ? pdfImports(moduleSource(m, rename), rename) : moduleSource(m, rename))]),
    ...Object.entries(VENDOR).map(([f, text]) => [`curbi:${f}`, b64(text)])]);
  const inline = t => `<script>\n${t.replace(/<\/script/gi, '<\\/script')}\n</script>`;
  const html = page("default-src 'none'; script-src 'unsafe-inline' data:; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'",
    [inline(schemaJs), inline(read('checker/receipts.js')), inline(read('checker/check-api.js')), `<script type="importmap">${JSON.stringify({ imports })}</script>`,
      `<script type="module">import 'curbi:ui.mjs';</script>`].join('\n'));
  mkdirSync(dirname(out), { recursive: true }); writeFileSync(out, html);
  console.log(`${sha(html)}  ${out} (${html.length} bytes)`);
} else throw new Error('--target must be site, embed or file');

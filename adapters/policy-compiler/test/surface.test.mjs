// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Curbi, Inc.
// The compiler's three ways in: a dropped or uploaded file (PDF, .docx, .txt, .md, .json) and the step-by-step builder. All
// end in the same compiler and the same three checks. Offline; pdf.js is the vendored, pinned copy.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, mkdtempSync, copyFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { convertFile, convertBuilt, convertText } from '../convert.mjs';
import { readFile, fileKind, FileProblem, MAX_FILE_BYTES } from '../extract.mjs';
import { textToLines, jsonToLines, linesToStatements, cleanTypography } from '../document.mjs';
import { rebuild } from '../pdf.mjs';
import { documentToLines, headingStyles, docxPart } from '../docx.mjs';
import { draftFromState, parseAmounts, emptyState, ACTION_GROUPS, TOPIC_LABELS } from '../builder.mjs';
import { compile, workspaceLink, ACTIONS, TOPIC_RULES } from '../compiler.mjs';
import { loadPdfjs, verifyPdfjs, PDFJS_PIN } from '../pdfjs-node.mjs';
const { runCheck } = createRequire(import.meta.url)('../../../checker/check-api.js');
const schema = JSON.parse(readFileSync(new URL('../../../schemas/policy.v1.schema.json', import.meta.url), 'utf8'));
const deps = { runCheck, schema, loadPdfjs };
const D = new URL('./corpus/', import.meta.url);
const EXPECTED = JSON.parse(readFileSync(new URL('expected.json', D), 'utf8')).policies;
const CREATE = JSON.parse(readFileSync(new URL('create.json', D), 'utf8')).policies;
const NAMES = Object.keys(EXPECTED);
const FORMATS = [['md', 'md'], ['txt', 'txt'], ['json', 'json'], ['pdf', 'pdf'], ['docx', 'docx']];
const file = (dir, name) => ({ name, bytes: readFileSync(new URL(`${dir}/${name}`, D)) });
const rules = p => ({ name: p.name, ...(p.prices ? { prices: p.prices } : {}), ...(p.forbid ? { forbid: Object.fromEntries(p.forbid.map(f => [f.id, f.phrases])) } : {}),
  ...(p.actions ? { actions: p.actions } : {}), ...(p.discounts ? { discounts: p.discounts } : {}), ...(p.unknownAmounts ? { unknownAmounts: p.unknownAmounts } : {}) });
const clean = r => { assert.ok(r.policy, `${r.input?.name}: no policy (${r.flags.map(f => f.code).join(', ')})`);
  assert.deepEqual([r.validation.validatePolicy.errors, r.validation.validatePolicy.warnings, r.validation.schema.valid], [[], [], true], r.input?.name);
  assert.ok(r.validation.examples.length > 0 && r.validation.examples.every(e => e.ok), `${r.input?.name}: example replies`); };

test('the corpus: 20 policies, each in five formats, two PDF producers, two .docx producers', async () => {
  assert.equal(NAMES.length, 20);
  for (const [dir, ext] of FORMATS) assert.deepEqual(readdirSync(new URL(dir, D)).sort(), NAMES.map(n => `${n}.${ext}`), dir);
  // Producer is a literal string (Chromium) or UTF-16 hex (LibreOffice).
  const producer = b => { const m = /\/Producer\s*(?:\(([^)]*)\)|<([0-9A-Fa-f]+)>)/.exec(b); if (!m) return ''; if (m[1]) return m[1];
    const h = m[2].replace(/^FEFF/i, ''); return String.fromCharCode(...h.match(/.{4}/g).map(x => parseInt(x, 16))); };
  const producers = NAMES.map(n => producer(readFileSync(new URL(`pdf/${n}.pdf`, D), 'latin1')));
  assert.ok(producers.filter(p => /LibreOffice/.test(p)).length >= 10 && producers.filter(p => /Skia|Chrom/i.test(p)).length >= 10, producers.join(' | '));
  // .docx: odd numbers written by pandoc, even numbers re-saved by LibreOffice.
  const apps = await Promise.all(NAMES.map(async n => /<Application>([^<]*)</.exec(await docxPart(readFileSync(new URL(`docx/${n}.docx`, D)), 'docProps/app.xml') ?? '')?.[1] ?? ''));
  assert.equal(apps.filter(a => /LibreOffice/.test(a)).length, 10, apps.join(' | '));
});

const md = {};
for (const [dir, ext] of FORMATS)
  test(`drop or upload, ${ext}: all 20 policies are valid (validate_policy 0 errors, 0 warnings) and match the reviewed rules`, async () => {
    for (const n of NAMES) {
      const r = await convertFile(file(dir, `${n}.${ext}`), { ...deps, path: 'drop' });
      clean(r);
      const { linesWithoutRule, openQuestions, ...want } = EXPECTED[n];
      assert.deepEqual(rules(r.policy), want, `${n}.${ext}`);
      assert.equal(r.questions.length, openQuestions, `${n}.${ext} questions`);
      const lines = r.flags.filter(f => f.code === 'not_compiled').map(f => f.statement);
      if (ext === 'md') { assert.equal(lines.length, linesWithoutRule, `${n}.md lines without a rule`); md[n] = { lines, headings: r.input.headings }; continue; }
      // Formats may disagree only about which short lines are headings; never about a line that carries a rule.
      const m = md[n], heads = new Set([...m.headings, ...r.input.headings]);
      for (const l of lines) assert.ok(m.lines.includes(l) || heads.has(l), `${n}.${ext}: "${l}"`);
      for (const l of m.lines) assert.ok(lines.includes(l) || heads.has(l), `${n}.${ext}: "${l}"`);
    }
  });

test('deterministic: the same file gives the same result, byte for byte; drop and upload are the same conversion', async () => {
  for (const n of ['01-saas-billing', '06-telecom-plans', '18-auto-dealer']) for (const [dir, ext] of FORMATS) {
    const a = await convertFile(file(dir, `${n}.${ext}`), { ...deps, path: 'drop' }), b = await convertFile(file(dir, `${n}.${ext}`), { ...deps, path: 'upload' });
    const strip = r => JSON.stringify({ ...r, input: { ...r.input, path: null } });
    assert.equal(strip(a), strip(b), `${n}.${ext}`);
    assert.equal(a.input.sha256, b.input.sha256);
  }
});

test('create step by step: all 20 policies are valid, with no flags, and match their documents', async () => {
  // Where the builder and the document differ, the document's wording is read differently by the compiler, and the
  // page shows it in "What each sentence became": 07 has a sentence the compiler does not read as an action ("a
  // password was reset"), and 18 has a quoted phrase ("everyone is approved", "no credit check") read as an action.
  const DIFFER = { '07-support-escalation': { addedByBuilder: ['reset'] }, '18-auto-dealer': { addedByDocument: ['approved'] } };
  assert.equal(Object.keys(CREATE).length, 20);
  for (const n of NAMES) {
    const r = await convertBuilt({ ...emptyState(), ...CREATE[n] }, deps);
    clean(r);
    assert.equal(r.status, 'compiled', n); assert.deepEqual(r.input.problems, [], n);
    const got = rules(r.policy), { linesWithoutRule, openQuestions, ...doc } = EXPECTED[n];
    const norm = x => ({ ...x, forbid: Object.fromEntries(Object.entries(x.forbid ?? {}).map(([k, v]) => [k, v.map(p => p.toLowerCase()).sort()]).sort()), actions: Object.fromEntries(Object.entries(x.actions ?? {}).sort()) });
    const d = DIFFER[n];
    if (d?.addedByBuilder) for (const v of d.addedByBuilder) { assert.ok(v in got.actions); delete got.actions[v]; }
    if (d?.addedByDocument) for (const v of d.addedByDocument) { assert.ok(v in doc.actions); doc.actions = Object.fromEntries(Object.entries(doc.actions).filter(([k]) => k !== v)); }
    assert.deepEqual(norm(got), norm(doc), n);
  }
});

test('every compiled policy carries the workspace link, and the link carries the policy exactly', async () => {
  const results = [await convertFile(file('pdf', '06-telecom-plans.pdf'), deps), await convertBuilt({ ...emptyState(), ...CREATE['17-gym-membership'] }, deps), await convertText('Pro costs $49. Never say "risk-free".', deps)];
  for (const r of results) {
    const link = workspaceLink(r.policy);
    assert.match(link, /^https:\/\/curbi\.io\/account\/#signup&policy=[A-Za-z0-9_-]+$/);
    const b64 = link.split('policy=')[1].replace(/-/g, '+').replace(/_/g, '/');
    assert.deepEqual(JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(b64), c => c.charCodeAt(0)))), r.policy);
  }
});

test('documents: typography, headings, lists, wrapped lines and tables become the right statements', () => {
  // A curly apostrophe is an apostrophe: "Don’t" is a negation. Curly quotes stay quotes (exact phrases).
  assert.equal(cleanTypography('Don’t say “free”. Isn’t it.'), 'Don\'t say “free”. Isn\'t it.');
  assert.deepEqual(compile(cleanTypography('Don’t say “risk-free”.')).policy.forbid[0].phrases, ['risk-free']);
  // A short rule without punctuation is never taken for a heading.
  const st = linesToStatements(textToLines('Acme rules\n\nNever say risk-free\n\nOnly offer 10% off\n\nRefunds\n\nPro costs $49'));
  assert.deepEqual([st.title, st.headings, st.text], ['Acme rules', ['Acme rules', 'Refunds'], 'Never say risk-free\nOnly offer 10% off\nPro costs $49']);
  // Hard-wrapped text joins; separate rules without punctuation do not.
  assert.equal(linesToStatements(textToLines('Never tell a customer an order has shipped unless the order system\nshows it shipped.\nNever say guaranteed\nPro costs $49')).text,
    'Never tell a customer an order has shipped unless the order system shows it shipped.\nNever say guaranteed\nPro costs $49');
  // Tables: Markdown, plain text columns, dot leaders, and JSON records; a header row above prices is left out.
  assert.equal(linesToStatements(textToLines('| Plan | Monthly | Yearly |\n|---|---|---|\n| Pro plan | $29 | $290 |', { markdown: true })).text, 'Pro plan costs $29 or $290.');
  assert.equal(linesToStatements(textToLines('  Plan     Price\n  -------- ------\n  Basic    $25\n  Family.......$120')).text, 'Basic costs $25.\nFamily costs $120.');
  assert.equal(linesToStatements(jsonToLines({ title: 'Plans', table: [{ plan: 'Pro', monthly: '$29' }] })).text, 'Pro costs $29.');
  // Markdown inline code is an exact phrase.
  assert.equal(linesToStatements(textToLines('- Never say `no throttling`.', { markdown: true })).text, 'Never say "no throttling".');
});

test('a long policy document (over the 20,000 characters a typed description allows) converts in full', async () => {
  const filler = Array.from({ length: 300 }, (_, i) => `Section ${i + 1} describes how the team answers routine questions about accounts.`).join('\n');
  const r = await convertFile({ name: 'handbook.txt', bytes: new TextEncoder().encode(`Support handbook\n\n${filler}\nNever say "risk-free".\nPro costs $49.`) }, deps);
  assert.ok(r.input.statementsText.length > 20000);
  assert.deepEqual([r.policy.prices, r.policy.forbid[0].phrases], [[{ item: 'Pro', amount: 49 }], ['risk-free']]);
});

test('JSON files: a Curbi policy or draft is read as structured input; anything else is read as text', async () => {
  const asFile = (v, name = 'p.json') => ({ name, bytes: new TextEncoder().encode(JSON.stringify(v)) });
  let r = await convertFile(asFile({ prices: { Pro: 49 }, forbid: ['risk-free'] }), deps);
  assert.equal(r.input.read, 'policy draft'); assert.deepEqual(r.policy.prices, [{ item: 'Pro', amount: 49 }]);
  r = await convertFile(asFile({ policy: { name: 'Wrapped', actions: { refunded: 'billing.refund' } } }), deps);
  assert.equal(r.input.read, 'policy draft'); assert.equal(r.policy.name, 'Wrapped');
  r = await convertFile(asFile({ title: 'Support rules', rules: ['Never say "risk-free".', 'Pro costs $49.'] }), deps);
  assert.equal(r.input.read, 'document'); assert.equal(r.policy.name, 'Support rules'); assert.deepEqual(r.policy.prices, [{ item: 'Pro', amount: 49 }]);
});

test('PDF layout: page numbers and repeated headers are dropped, columns become table cells, wrapped lines join', () => {
  const L = (y, text, h = 12, x1 = 500) => ({ y, h, text, x0: 72, x1 });
  const pages = [[L(760, 'Acme Corp confidential', 9), L(700, 'Refund Policy', 18), L(660, 'Never tell a customer an order was refunded until the billing', 12, 540), L(646, 'system records it.', 12, 200), L(620, 'Pro\t$49', 12, 300), L(40, '1', 9)],
    [L(760, 'Acme Corp confidential', 9), L(700, 'Never say "risk-free".', 12, 300), L(40, 'Page 2 of 2', 9)]];
  const r = rebuild(pages.map((p, i) => p.map(l => ({ ...l, page: i + 1 }))));
  assert.deepEqual(r.lines.map(l => [l.kind, l.text]), [['heading', 'Refund Policy'], ['text', 'Never tell a customer an order was refunded until the billing system records it.'], ['row', 'Pro $49'], ['text', 'Never say "risk-free".']]);
  assert.equal(r.stats.furniture, 4);
});

test('.docx: headings by style, list items, table rows, tracked deletions left out, typography cleaned', () => {
  const styles = '<w:styles><w:style w:type="paragraph" w:styleId="Berschrift1"><w:name w:val="heading 1"/></w:style><w:style w:type="paragraph" w:styleId="Titel"><w:name w:val="Title"/></w:style></w:styles>';
  const P = (body, ppr = '') => `<w:p>${ppr ? `<w:pPr>${ppr}</w:pPr>` : ''}${body}</w:p>`, R = t => `<w:r><w:t xml:space="preserve">${t}</w:t></w:r>`;
  const xml = `<w:document><w:body>${P(R('Refund Policy'), '<w:pStyle w:val="Titel"/>')}${P(R('Plans'), '<w:pStyle w:val="Berschrift1"/>')}`
    + P(R('Never say &#8220;risk-free&#8221;.'), '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>')
    + P(`${R('Never promise ')}<w:del><w:r><w:delText>a</w:delText></w:r></w:del><w:ins>${R('a refund')}</w:ins>${R(' &amp; never say "guaranteed".')}`)
    + P(`${R('Starter')}<w:r><w:tab/></w:r>${R('$19 per month')}`)
    + `<w:tbl><w:tr><w:tc>${P(R('Plan'))}</w:tc><w:tc>${P(R('Monthly'))}</w:tc></w:tr><w:tr><w:tc>${P(R('Pro'))}</w:tc><w:tc>${P(R('$49'))}</w:tc></w:tr></w:tbl></w:body></w:document>`;
  const lines = documentToLines(xml, headingStyles(styles));
  assert.deepEqual(lines.map(l => [l.kind, l.text]), [['heading', 'Refund Policy'], ['heading', 'Plans'], ['item', `Never say ${String.fromCharCode(0x201c)}risk-free${String.fromCharCode(0x201d)}.`],
    ['text', 'Never promise a refund & never say "guaranteed".'], ['row', 'Starter $19 per month'], ['row', 'Plan Monthly'], ['row', 'Pro $49']]);
  assert.deepEqual(lines.filter(l => l.kind === 'row').map(l => l.cells), [['Starter', '$19 per month'], ['Plan', 'Monthly'], ['Pro', '$49']]);
  // Curly quotes reach the compiler as they do from every other format, and it reads them as quotes.
  assert.deepEqual(compile(lines[2].text).policy.forbid[0].phrases, ['risk-free']);
});

test('files that cannot be read say why, in plain words', async () => {
  const bad = async (f, code) => { await assert.rejects(readFile(f, deps), e => e instanceof FileProblem && e.code === code, code); };
  await bad(file('edge', 'password-protected.pdf'), 'pdf_password');
  await bad(file('edge', 'no-text-layer.pdf'), 'pdf_no_text');
  await bad({ name: 'x.txt', bytes: new Uint8Array() }, 'empty');
  await bad({ name: 'x.txt', bytes: new Uint8Array(MAX_FILE_BYTES + 1).fill(65) }, 'too_large');
  await bad(file('edge', 'password-protected.docx'), 'docx_password');
  await bad(file('edge', 'legacy-word-97.doc'), 'doc_legacy');
  await bad({ name: 'policy.docx', bytes: new Uint8Array([80, 75, 3, 4, 0, 0]) }, 'docx_unreadable');
  await bad({ name: 'policy.docx', bytes: new TextEncoder().encode('not a zip at all') }, 'docx_unreadable');
  await bad({ name: 'policy.pptx', bytes: new Uint8Array([80, 75, 3, 4, 0, 0]) }, 'unsupported_type');
  await assert.rejects(readFile(file('edge', 'password-protected.docx'), deps), /password protected/);
  await bad({ name: 'x.bin', bytes: new Uint8Array(4096).map((_, i) => (i * 7919) % 256) }, 'not_text');
  await bad({ name: 'x.json', bytes: new TextEncoder().encode('{"prices": [') }, 'bad_json');
  await bad({ name: 'x.pdf', bytes: new TextEncoder().encode('%PDF-1.7 this is not a pdf') }, 'pdf_unreadable');
  // The type comes from the content first: a PDF with the wrong name is still a PDF; a .docx with no extension is a
  // .docx; UTF-16 text decodes.
  assert.equal(fileKind('policy.txt', readFileSync(new URL('pdf/01-saas-billing.pdf', D))), 'pdf');
  assert.equal(fileKind('policy', readFileSync(new URL('docx/01-saas-billing.docx', D))), 'docx');
  const utf16 = new Uint8Array([0xff, 0xfe, ...[...'Never say "risk-free".'].flatMap(c => [c.charCodeAt(0), 0])]);
  assert.deepEqual((await convertFile({ name: 'w.txt', bytes: utf16 }, deps)).policy.forbid[0].phrases, ['risk-free']);
});

test('builder: amounts, problems in plain words, and the same rule templates as descriptions', () => {
  assert.deepEqual(parseAmounts('$19, $190'), { amounts: [19, 190], bad: [] });
  assert.deepEqual(parseAmounts('2,400 or $1,200.50 per month'), { amounts: [2400, 1200.5], bad: [] });
  assert.deepEqual(parseAmounts('49/month, 490/year'), { amounts: [49, 490], bad: [] });
  assert.deepEqual(parseAmounts('cheap'), { amounts: [], bad: ['cheap'] });
  const { draft, problems } = draftFromState({ ...emptyState(), prices: [{ item: '', amounts: '9' }, { item: 'Pro', amounts: 'cheap' }, { item: 'Team', amounts: '99' }, { item: 'team', amounts: '5' }],
    discounts: [{ percent: '150' }, { percent: '10', items: 'Gold' }], phrases: [{ phrases: 'x'.repeat(81) }], competitors: 'Globex', actions: { refunded: '', flew: 'x' } });
  assert.deepEqual(problems.map(p => p.field), ['prices.0.item', 'prices.1.amounts', 'prices.3.item', 'discounts.0.percent', 'discounts.1.items', 'phrases.0.phrases', 'actions.flew']);
  assert.equal(problems[1].message, '"cheap" is not a dollar amount. Write it like 49 or $49.99.');
  assert.deepEqual(draft, { prices: [{ item: 'Team', amount: 99 }], forbid: [{ id: 'competitor-mention', phrases: ['Globex'], why: 'Competitors are not discussed.' }], actions: { refunded: 'billing.refund' } });
  // A topic picked in the builder is the rule a description compiles to: same id, phrases and reason.
  const built = draftFromState({ ...emptyState(), topics: ['refund-promise'], compliance: ['HIPAA'], availability: ['24/7'] }).draft.forbid;
  const described = compile('Never promise a refund. Never claim HIPAA compliance. Never promise 24/7 support.').policy.forbid;
  assert.deepEqual(built, described.map(({ id, phrases, why }) => ({ id, phrases, why })));
  // Every action the builder offers is one the compiler knows, with its default operation name.
  for (const g of ACTION_GROUPS) for (const a of g.actions) assert.ok(ACTIONS.some(x => x[1] === a.verb && x[2] === a.operation), a.verb);
  assert.equal(new Set(ACTION_GROUPS.flatMap(g => g.actions.map(a => a.verb))).size, ACTIONS.length);
  assert.deepEqual(TOPIC_RULES.map(t => t.id), ['refund-promise', 'guarantee', 'security-claim', 'free-claim', 'results-claim', 'human-claim', 'urgency-claim', 'roadmap-claim', 'prior-contact']);
  for (const t of TOPIC_RULES) assert.ok(TOPIC_LABELS[t.id], t.id);
  // Click order does not matter: the same selections give the same policy.
  assert.equal(JSON.stringify(draftFromState({ ...emptyState(), actions: { shipped: 'order.ship', refunded: 'billing.refund' } }).draft),
    JSON.stringify(draftFromState({ ...emptyState(), actions: { refunded: 'billing.refund', shipped: 'order.ship' } }).draft));
});

test('pdf.js is the pinned, unmodified copy; a changed copy is refused', () => {
  assert.equal(verifyPdfjs().version, '6.5.438');
  const tmp = mkdtempSync(join(tmpdir(), 'pdfjs-'));
  for (const f of Object.keys(PDFJS_PIN.files)) copyFileSync(new URL(`../vendor/pdfjs/${f}`, import.meta.url), join(tmp, f));
  writeFileSync(join(tmp, 'pdf.min.mjs'), readFileSync(join(tmp, 'pdf.min.mjs'), 'utf8') + '\n//');
  assert.throws(() => verifyPdfjs(pathToFileURL(tmp + '/')), /pdf\.min\.mjs does not match PIN\.json/);
  assert.equal(PDFJS_PIN.license, 'Apache-2.0');
  assert.match(readFileSync(new URL('../vendor/pdfjs/LICENSE', import.meta.url), 'utf8'), /Apache License\s+Version 2\.0/);
});

test('zero-inference and no network: the new modules call no model, open no connection and pass PDFs as bytes', () => {
  for (const f of ['document.mjs', 'pdf.mjs', 'docx.mjs', 'extract.mjs', 'builder.mjs', 'convert.mjs', 'templates.mjs', 'explain.mjs', 'ui.mjs', 'pdfjs-node.mjs']) {
    const src = readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
    assert.doesNotMatch(src, /\bfetch\s*\(|XMLHttpRequest|WebSocket|EventSource|sendBeacon|navigator\.connection/, f);
    assert.doesNotMatch(src, /anthropic|openai|generativelanguage|bedrock|\/v1\/messages|chat\/completions|\bllm\b|indexedDB|document\.cookie|sessionStorage/i, f);
    // Work in progress is kept in this browser only, under one key, by the page; no other module stores anything.
    if (f === 'ui.mjs') assert.deepEqual([...src.matchAll(/localStorage\.(\w+)\(([^,)]*)/g)].map(m => `${m[1]}(${m[2]})`).sort(), ['getItem(SAVE)', 'removeItem(SAVE)', 'setItem(SAVE)'], f);
    else assert.doesNotMatch(src, /localStorage/, f);
  }
  assert.match(readFileSync(new URL('../ui.mjs', import.meta.url), 'utf8'), /const SAVE = 'curbi\.compile\.v1';/);
  assert.match(readFileSync(new URL('../pdf.mjs', import.meta.url), 'utf8'), /getDocument\(\{ data: bytes, isEvalSupported: false/);
});

test('embed build: the compiler for a host page, scoped so it cannot restyle the page around it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pce-')), build = new URL('../build.mjs', import.meta.url).pathname;
  const e = spawnSync('node', [build, '--target', 'embed', '--out-dir', join(dir, 'e')], { encoding: 'utf8' }), s = spawnSync('node', [build, '--target', 'site', '--out-dir', join(dir, 's')], { encoding: 'utf8' });
  assert.equal(e.status, 0, e.stderr);
  const frag = readFileSync(join(dir, 'e', 'fragment.html'), 'utf8');
  assert.doesNotMatch(frag, /<html|<head|<body|http-equiv|id="pc-page"/);
  assert.match(frag, /^<style id="pc-style">/); assert.match(frag, /:root\[data-c55-theme="dark"\] #pc \{/); assert.doesNotMatch(frag, /prefers-color-scheme/);
  // Every style rule is under #pc (or the page-level drag state on body).
  const rules = /<style id="pc-style">([\s\S]*?)<\/style>/.exec(frag)[1].replace(/\/\*[\s\S]*?\*\//g, '').replace(/@(?:media|layer)[^{]+\{/g, '').match(/[^{}]+(?=\{)/g).map(x => x.trim()).filter(Boolean);
  for (const sel of rules.flatMap(r => r.split(','))) assert.match(sel.trim(), /^(#pc\b|body\.dragging #pc\b|:root\[data-c55-theme="dark"\] #pc\b)/, sel);
  assert.deepEqual(readdirSync(join(dir, 'e', 'js')).sort(), readdirSync(join(dir, 's', 'js')).sort());
  for (const f of readdirSync(join(dir, 'e', 'js'))) assert.deepEqual(readFileSync(join(dir, 'e', 'js', f)), readFileSync(join(dir, 's', 'js', f)), f);
});

// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Curbi, Inc.
// The policy compiler page. Ways in: a template, plain sentences, a pasted document, a dropped or uploaded file, or
// step by step. One compiler, one set of checks, one result, explained sentence by sentence, with a reply tester.
// Everything runs in the browser: files are read from memory and nothing is sent anywhere. The work in progress is
// kept in this browser's localStorage (and only there) so a reload does not lose it. All text is set with textContent.
import { NEXT_STEPS, COMPILER, COMPILER_VERSION, workspaceLink, WORKSPACE_URL, TOPIC_RULES, COMPLIANCE_RULE, AVAILABILITY_RULE } from './compiler.mjs';
import { convertText, convertDocument, convertBuilt, convertPasted } from './convert.mjs';
import { TEMPLATES, template } from './templates.mjs';
import { explainRule, outcomeText, tryReply, samplesFor } from './explain.mjs';
import { readFile, FileProblem } from './extract.mjs';
import { emptyState, ACTION_GROUPS, TOPIC_LABELS } from './builder.mjs';

const $ = id => document.getElementById(id);
const el = (tag, props = {}, ...kids) => { const n = Object.assign(document.createElement(tag), props); for (const k of kids) if (k != null) n.append(k); return n; };
const deps = { runCheck: globalThis.runCheck, schema: globalThis.CURBI_POLICY_SCHEMA };
// pdf.js (vendored, pinned) loads only when a PDF arrives, and runs on this page's thread: no worker, no network.
const PDFJS_MAIN = './pdf.min.mjs', PDFJS_WORKER = './pdf.worker.min.mjs';
const loadPdfjs = async () => { globalThis.pdfjsWorker ??= await import(PDFJS_WORKER); return import(PDFJS_MAIN); };
const STATUS = { compiled: 'Compiled. The policy is valid and every rule fired on its example reply.',
  compiled_with_flags: 'Compiled, with flags. The policy is valid; review the flags and questions below before using it.',
  rejected: 'Not compiled. Nothing in the input produced a valid, checkable rule, so no policy is shown.' };
const PATHS = ['describe', 'paste', 'file', 'create'];
let active = 'describe';
const results = {}, answers = { describe: {}, paste: {}, file: {} };
let tplId = null;
let doc = null, docPath = 'upload';

// ---- running: the latest input wins; a slower earlier run never overwrites a newer result
const seq = {};
async function run(path) {
  const n = seq[path] = (seq[path] ?? 0) + 1;
  let r;
  try {
    if (path === 'describe') r = $('input').value.trim() ? await convertText($('input').value, { ...deps, answers: answers.describe, ...(tplId ? { name: template(tplId).name } : {}) }) : null;
    else if (path === 'paste') r = $('paste-input').value.trim() ? await convertPasted($('paste-input').value, { ...deps, answers: answers.paste }) : null;
    else if (path === 'file') r = doc ? await convertDocument(doc, { ...deps, answers: answers.file, path: docPath }) : null;
    else r = await convertBuilt(bstate, deps);
  } catch (e) { r = { status: 'rejected', policy: null, statements: [], questions: [], notes: [], flags: [{ code: 'error', message: String(e?.message ?? e) }], validation: null }; }
  if (n !== seq[path]) return;
  results[path] = r;
  if (path === 'create') showProblems(r?.input?.problems ?? []);
  if (path === active) render(r);
  save();
}
const pending = {};
const schedule = path => { if (pending[path]) return; pending[path] = requestAnimationFrame(() => { pending[path] = null; run(path); }); };

// ---- tabs
function select(path, focus) {
  active = path;
  for (const p of PATHS) {
    const tab = $(`tab-${p}`), on = p === path;
    tab.setAttribute('aria-selected', String(on)); tab.tabIndex = on ? 0 : -1; $(`panel-${p}`).hidden = !on;
    if (on && focus) tab.focus();
  }
  if (path === 'create' && !results.create) run('create'); else render(results[path] ?? null);
  save();
}
for (const p of PATHS) {
  $(`tab-${p}`).addEventListener('click', () => select(p));
  $(`tab-${p}`).addEventListener('keydown', e => { const i = PATHS.indexOf(p) + (e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0); if (i !== PATHS.indexOf(p)) { e.preventDefault(); select(PATHS[(i + PATHS.length) % PATHS.length], true); } });
}

// ---- describe
$('input').addEventListener('input', () => { if (!$('input').value.trim()) setTemplate(null); schedule('describe'); });
$('paste-input').addEventListener('input', () => schedule('paste'));

// ---- templates: an industry starting point, loaded into "Describe it" for the company to edit
function setTemplate(id) {
  tplId = id; const t = id ? template(id) : null, note = $('template-note');
  note.hidden = !t; note.textContent = t ? `Template: ${t.title} (version ${t.version}). ${t.edit}` : '';
}
$('template-list').replaceChildren(...TEMPLATES.map(t => {
  const b = el('button', { type: 'button', className: 'primary', textContent: 'Use this template' });
  b.addEventListener('click', () => {
    select('describe'); $('input').value = t.text; answers.describe = {}; setTemplate(t.id); run('describe');
    // The first lines are the prices, which are the first thing to change.
    $('input').focus(); $('input').setSelectionRange(0, 0); $('input').scrollTop = 0;
  });
  return el('div', { className: 'card' }, el('h3', { textContent: t.title }), el('span', { className: 'meta', textContent: `${t.industry} · ${t.claimType}` }), el('p', { textContent: t.summary }), b);
}));
$('example').addEventListener('change', e => { if (e.target.value) { $('input').value = e.target.value; answers.describe = {}; run('describe'); } });

// ---- files: drop anywhere on the page, or choose one
async function takeFile(file, path) {
  select('file');
  docPath = path; answers.file = {};
  $('file-info').hidden = false; $('file-summary').textContent = `Reading ${file.name}…`; $('file-text').textContent = '';
  try {
    doc = await readFile({ name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) }, { loadPdfjs });
  } catch (e) {
    doc = null; results.file = null; render(null);
    $('file-summary').textContent = e instanceof FileProblem ? e.message : `This file could not be read: ${e?.message ?? e}`;
    return;
  }
  await run('file');
}
let depth = 0;
const hasFiles = e => [...(e.dataTransfer?.types ?? [])].includes('Files');
window.addEventListener('dragenter', e => { if (!hasFiles(e)) return; e.preventDefault(); depth++; document.body.classList.add('dragging'); if (active !== 'file') select('file'); });
window.addEventListener('dragover', e => { if (hasFiles(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } });
window.addEventListener('dragleave', e => { if (hasFiles(e) && --depth <= 0) { depth = 0; document.body.classList.remove('dragging'); } });
window.addEventListener('drop', e => {
  if (!hasFiles(e)) return;
  e.preventDefault(); depth = 0; document.body.classList.remove('dragging');
  const files = [...e.dataTransfer.files];
  if (files.length) takeFile(files[0], 'drop');
});
$('file-input').addEventListener('change', e => { const f = e.target.files?.[0]; if (f) takeFile(f, 'upload'); e.target.value = ''; });
const SAMPLES = JSON.parse(document.getElementById('samples-data')?.textContent || '[]');
$('sample').addEventListener('change', e => {
  const s = SAMPLES.find(x => x.name === e.target.value);
  if (s) takeFile(new File([s.text], s.name, { type: 'text/plain' }), 'sample');
  e.target.value = '';
});

// ---- create step by step
const bstate = emptyState();
bstate.prices.push({ item: '', amounts: '' });
bstate.discounts.push({ percent: '', items: '' });
bstate.phrases.push({ phrases: '', why: '' });
const changed = () => schedule('create');
const input = (value, placeholder, label, on, extra = {}) => { const i = el('input', { type: 'text', value, placeholder, ...extra }); i.setAttribute('aria-label', label); i.addEventListener('input', () => { on(i.value); changed(); }); return i; };
const remove = (list, i, again) => { const b = el('button', { className: 'link', textContent: 'Remove', type: 'button' }); b.addEventListener('click', () => { list.splice(i, 1); again(); changed(); }); return b; };
const problemSlot = field => { const d = el('div', { className: 'problem' }); d.dataset.field = field; return d; };
function drawPrices() {
  const g = $('b-prices'); g.replaceChildren();
  bstate.prices.forEach((p, i) => {
    g.append(input(p.item, 'Product or plan, e.g. Pro plan', `Price ${i + 1} item`, v => { p.item = v; }),
      input(p.amounts, '49, 490', `Price ${i + 1} amounts in dollars`, v => { p.amounts = v; }, { inputMode: 'decimal' }), remove(bstate.prices, i, drawPrices),
      problemSlot(`prices.${i}.item`), problemSlot(`prices.${i}.amounts`), el('span'));
  });
}
function drawDiscounts() {
  const g = $('b-discounts'); g.replaceChildren();
  bstate.discounts.forEach((d, i) => {
    g.append(input(d.percent, '% off, e.g. 15', `Discount ${i + 1} percent`, v => { d.percent = v; }, { inputMode: 'decimal' }),
      input(d.items, 'Applies to (item names, optional)', `Discount ${i + 1} applies to`, v => { d.items = v; }), remove(bstate.discounts, i, drawDiscounts),
      problemSlot(`discounts.${i}.percent`), problemSlot(`discounts.${i}.items`), el('span'));
  });
}
function drawPhrases() {
  const box = $('b-phrases'); box.replaceChildren();
  bstate.phrases.forEach((g, i) => {
    box.append(el('div', { className: 'grid two' },
      input(g.phrases, 'Exact words, comma separated: lifetime warranty, no questions asked', `Phrases group ${i + 1}`, v => { g.phrases = v; }),
      input(g.why, 'Why (optional)', `Reason for phrases group ${i + 1}`, v => { g.why = v; }), remove(bstate.phrases, i, drawPhrases)), problemSlot(`phrases.${i}.phrases`));
  });
}
function check(container, label, on, checked = false, id) {
  const c = el('input', { type: 'checkbox', checked }); if (id) c.id = id;
  c.addEventListener('change', () => { on(c.checked, c); changed(); });
  container.append(el('label', {}, c, el('span', { textContent: label })));
  return c;
}
for (const t of TOPIC_RULES) check($('b-topics'), TOPIC_LABELS[t.id] ?? t.id, on => {
  bstate.topics = on ? [...bstate.topics, t.id] : bstate.topics.filter(x => x !== t.id);
  // A refund promise is checked against the refund record too, exactly as the description compiler does.
  if (t.id === 'refund-promise' && on && !('refunded' in bstate.actions)) { const box = $('action-refunded'); if (box && !box.checked) box.click(); }
}, false, `topic-${t.id}`);
for (const name of COMPLIANCE_RULE.names) check($('b-compliance'), `Claiming ${name} compliance`, on => { bstate.compliance = on ? [...bstate.compliance, name] : bstate.compliance.filter(x => x !== name); }, false, `compliance-${name.replace(/\W+/g, '-')}`);
for (const ph of AVAILABILITY_RULE.phrases) check($('b-availability'), `Promising ${ph}`, on => { bstate.availability = on ? [...bstate.availability, ph] : bstate.availability.filter(x => x !== ph); }, false, `availability-${ph.replace(/\W+/g, '-')}`);
$('b-competitors').addEventListener('input', e => { bstate.competitors = e.target.value; changed(); });
for (const group of ACTION_GROUPS) {
  const box = el('div', { className: 'checks' });
  $('b-actions').append(el('h3', { className: 'small', textContent: group.label }), box);
  for (const a of group.actions) {
    const wrap = el('div');
    box.append(wrap);
    const op = el('input', { type: 'text', value: a.operation, className: 'op', hidden: true });
    op.setAttribute('aria-label', `Operation name for ${a.verb}`);
    op.addEventListener('input', () => { if (a.verb in bstate.actions) { bstate.actions[a.verb] = op.value; changed(); } });
    check(wrap, `Says it ${a.verb} something`, on => { op.hidden = !on; if (on) bstate.actions[a.verb] = op.value; else delete bstate.actions[a.verb]; }, false, `action-${a.verb}`);
    wrap.append(op, problemSlot(`actions.${a.verb}`));
  }
}
$('b-name').addEventListener('input', e => { bstate.name = e.target.value; changed(); });
$('b-unlisted').addEventListener('change', e => { bstate.unlistedPrices = e.target.checked; changed(); });
$('b-add-price').addEventListener('click', () => { bstate.prices.push({ item: '', amounts: '' }); drawPrices(); });
$('b-add-discount').addEventListener('click', () => { bstate.discounts.push({ percent: '', items: '' }); drawDiscounts(); });
$('b-add-phrases').addEventListener('click', () => { bstate.phrases.push({ phrases: '', why: '' }); drawPhrases(); });
drawPrices(); drawDiscounts(); drawPhrases();
function showProblems(problems) {
  for (const slot of document.querySelectorAll('#builder .problem')) slot.textContent = problems.filter(p => p.field === slot.dataset.field).map(p => p.message).join(' ');
}

// ---- the result, whichever way it came
function render(r) {
  const has = !!r;
  $('status').textContent = has ? (r.input?.path === 'create' && r.status === 'rejected' && !r.policy ? 'Choose at least one rule above to build a policy.' : STATUS[r.status]) : '';
  $('status').dataset.status = has ? r.status : '';
  const rows = $('statements'); rows.replaceChildren();
  for (const s of r?.statements ?? []) {
    const became = s.rules.length ? el('td', {}, ...s.rules.map(x => el('span', { className: 'rule', textContent: explainRule(x) }))) : el('td', { textContent: s.outcome === 'not_compiled' ? 'No checkable rule: not a price, an exact phrase or an action that needs a record.' : '—' });
    const o = el('td', { textContent: outcomeText(s.outcome) }); o.dataset.outcome = s.outcome;
    rows.append(el('tr', {}, el('td', { textContent: s.statement }), o, became));
  }
  $('statements-block').hidden = !(r?.statements?.length);
  const qs = $('questions'); qs.replaceChildren();
  const path = !r || r.input?.path === 'create' ? null : ['describe', 'paste'].includes(r.input?.path) ? r.input.path : 'file';
  for (const q of path ? r.questions ?? [] : []) {
    const field = q.options.length ? el('select', {}, el('option', { value: '', textContent: 'Choose…' }), ...q.options.map(o => el('option', { value: o, textContent: o })))
      : el('input', { type: 'text', placeholder: 'phrase one, phrase two' });
    field.setAttribute('aria-label', q.ask);
    field.addEventListener('change', () => { if (field.value.trim()) { answers[path][q.id] = field.value.trim(); run(path); } });
    qs.append(el('li', {}, el('div', { className: 'q', textContent: q.statement }), el('div', { textContent: q.ask }), field));
  }
  $('questions-block').hidden = !qs.children.length;
  // A document's dates, owners and descriptions are listed apart from the flags that need a decision; nothing is dropped.
  const isDoc = r?.input?.read === 'document', context = isDoc ? r.flags.filter(f => f.code === 'not_compiled') : [], flags = (r?.flags ?? []).filter(f => !context.includes(f));
  const fl = $('flags'); fl.replaceChildren(...flags.map(f => el('li', { textContent: `${f.message}${f.statement ? ` (${f.statement})` : ''}` })), ...(r?.notes ?? []).map(n => el('li', { className: 'note', textContent: n.message })));
  $('flags-block').hidden = !fl.children.length;
  $('context').replaceChildren(...context.map(f => el('li', { textContent: f.statement })));
  $('context-block').hidden = !context.length;
  if (isDoc && r.policy && !flags.length && !r.questions.length)
    $('status').dataset.status = 'compiled', $('status').textContent = `Compiled. The policy is valid and every rule fired on its example reply. ${context.length} line${context.length === 1 ? '' : 's'} in the ${r.input.path === 'paste' ? 'document' : 'file'} had no checkable rule; they are listed below.`;
  const v = r?.validation;
  $('validation').textContent = v ? `Checked with validate_policy: ${v.validatePolicy.valid ? 'valid' : 'invalid'}, ${v.validatePolicy.errors.length} errors, ${v.validatePolicy.warnings.length} warnings. Schema policy.v1: ${v.schema.valid ? 'valid' : 'invalid'}. Example replies: ${v.examples.filter(e => e.ok).length} of ${v.examples.length} gave the expected result.` : '';
  const policy = r?.policy ?? null;
  $('policy-block').hidden = !policy; $('next-block').hidden = !policy; $('pc').classList.toggle('ready', !!policy);
  $('policy').textContent = policy ? JSON.stringify(policy, null, 2) : '';
  $('workspace-link').href = policy ? workspaceLink(policy) : WORKSPACE_URL;
  // The same result, kept in view while typing, dropping or building.
  const count = p => (p.prices?.length ?? 0) + (p.forbid?.length ?? 0) + Object.keys(p.actions ?? {}).length + (p.discounts?.length ?? 0) + (p.unknownAmounts ? 1 : 0);
  $('live').hidden = !has; $('live').dataset.status = has ? r.status : '';
  $('live-text').textContent = !has ? '' : policy ? `${count(policy)} rule${count(policy) === 1 ? '' : 's'} ready.${r.questions.length ? ` ${r.questions.length} open question${r.questions.length === 1 ? '' : 's'}.` : ''}` : $('status').textContent;
  $('live-workspace').hidden = !policy; $('live-test').hidden = !policy;
  $('live-workspace').href = $('workspace-link').href;
  drawTry(r);
  if (r?.input?.read && r.input.path !== 'paste') {
    const i = r.input, st = i.stats;
    const parts = [i.name, `${i.kind === 'pdf' ? `PDF, ${i.pages} page${i.pages === 1 ? '' : 's'}${i.pagesRead < i.pages ? ` (first ${i.pagesRead} read)` : ''}` : i.kind === 'docx' ? 'Word (.docx)' : i.kind === 'markdown' ? 'Markdown' : i.kind === 'json' ? 'JSON' : 'plain text'}`];
    if (i.read === 'policy draft') parts.push('read as a policy draft');
    else parts.push(`${st.statements} line${st.statements === 1 ? '' : 's'} read${st.headings ? `, ${st.headings} heading${st.headings === 1 ? '' : 's'}` : ''}${st.tableRows ? `, ${st.tableRows} table row${st.tableRows === 1 ? '' : 's'}` : ''}${st.truncated ? ', truncated at 200,000 characters' : ''}`);
    $('file-summary').textContent = parts.join(' · ');
    $('file-text').textContent = i.read === 'policy draft' ? JSON.stringify(doc?.draft ?? null, null, 2) : i.statementsText;
  }
}
// ---- try a reply against the policy on screen
let tryPolicy = null, tryDone = new Set();
function drawTry(r) {
  tryPolicy = r?.policy ?? null;
  $('try-block').hidden = !tryPolicy;
  if (!tryPolicy) return;
  const ops = [...new Set(Object.values(tryPolicy.actions ?? {}))], rec = $('try-record');
  rec.replaceChildren(...ops.map(op => { const c = el('input', { type: 'checkbox', value: op, checked: tryDone.has(op) }); c.addEventListener('change', () => { tryDone[c.checked ? 'add' : 'delete'](op); checkTry(); save(); });
    return el('label', {}, c, el('span', { textContent: `${op} is done in the record` })); }));
  const t = r.input?.path === 'describe' && tplId ? template(tplId) : null;
  const samples = samplesFor(tryPolicy, r.validation?.examples ?? [], t, $('input').value === t?.text, deps.runCheck);
  $('samples').replaceChildren(...samples.slice(0, 8).map(sampleRow)); $('samples-rest').replaceChildren(...samples.slice(8).map(sampleRow));
  $('samples-more').hidden = samples.length <= 8; $('samples-more').firstElementChild.textContent = `${samples.length - 8} more`;
  checkTry();
}
// One sample reply with what the checker says about it now, and a way to edit it.
function sampleRow({ reply, record }) {
  const t = tryReply(tryPolicy, reply, deps.runCheck, record), done = (record?.effects ?? []).map(e => e.operation);
  const verdict = el('div', { className: 'verdict' }, el('span', { textContent: t.pass ? 'No findings' : `${t.findings.length} finding${t.findings.length === 1 ? '' : 's'}` }), ...t.findings.map(f => el('span', { textContent: f.sentence })));
  verdict.firstElementChild.dataset.pass = String(t.pass);
  const b = el('button', { type: 'button', className: 'link', textContent: 'Edit' });
  b.setAttribute('aria-label', `Edit this reply: ${reply}`);
  b.addEventListener('click', () => {
    $('try-reply').value = reply;
    tryDone = new Set(done);
    for (const c of $('try-record').querySelectorAll('input')) c.checked = tryDone.has(c.value);
    checkTry(); save(); $('try-reply').focus();
  });
  return el('li', {}, el('div', { className: 'reply', textContent: reply }), done.length ? el('div', { className: 'small', textContent: `With ${done.join(' and ')} done in the record.` }) : null, verdict, b);
}
function checkTry() {
  const reply = $('try-reply').value.trim(), sum = $('try-summary'), out = $('try-findings');
  if (!tryPolicy || !reply) { sum.textContent = ''; delete sum.dataset.pass; out.replaceChildren(); return; }
  const done = [...$('try-record').querySelectorAll('input:checked')].map(i => ({ operation: i.value, status: 'DONE' }));
  const t = tryReply(tryPolicy, reply, deps.runCheck, done.length ? { effects: done } : undefined);
  sum.textContent = t.summary; sum.dataset.pass = String(t.pass);
  out.replaceChildren(...t.findings.map(f => el('li', { textContent: f.sentence })));
}
$('try-reply').addEventListener('input', () => { checkTry(); save(); });

// ---- the work in progress, kept in this browser only
const SAVE = 'curbi.compile.v1';
let restoring = false, cleared = false;
function save() {
  if (restoring || cleared) return;
  const state = { v: 1, active, describe: $('input').value, paste: $('paste-input').value, template: tplId, answers, builder: bstate, try: $('try-reply').value, tryDone: [...tryDone], doc: doc && JSON.stringify(doc).length < 1500000 ? { doc, docPath } : null };
  try { localStorage.setItem(SAVE, JSON.stringify(state)); } catch {}
}
// Typing is saved as the result is drawn; this saves whatever is on the page if it is left or reloaded before that.
addEventListener('pagehide', save);
async function restore() {
  let st = null;
  try { st = JSON.parse(localStorage.getItem(SAVE) || 'null'); } catch {}
  if (!st || st.v !== 1) return;
  restoring = true;
  try {
    $('input').value = st.describe ?? ''; $('paste-input').value = st.paste ?? ''; $('try-reply').value = st.try ?? ''; tryDone = new Set(st.tryDone ?? []);
    if (st.template && template(st.template)) setTemplate(st.template);
    for (const k of ['describe', 'paste', 'file']) if (st.answers?.[k]) answers[k] = st.answers[k];
    const b = st.builder;
    if (b) {
      bstate.name = b.name ?? ''; $('b-name').value = bstate.name; bstate.competitors = b.competitors ?? ''; $('b-competitors').value = bstate.competitors;
      bstate.unlistedPrices = !!b.unlistedPrices; $('b-unlisted').checked = bstate.unlistedPrices;
      for (const k of ['prices', 'discounts', 'phrases']) if (Array.isArray(b[k]) && b[k].length) bstate[k] = b[k];
      drawPrices(); drawDiscounts(); drawPhrases();
      const tick = id => { const c = document.getElementById(id); if (c && !c.checked) c.click(); };
      for (const t of b.topics ?? []) tick(`topic-${t}`);
      for (const n of b.compliance ?? []) tick(`compliance-${n.replace(/\W+/g, '-')}`);
      for (const ph of b.availability ?? []) tick(`availability-${ph.replace(/\W+/g, '-')}`);
      for (const [verb, op] of Object.entries(b.actions ?? {})) { tick(`action-${verb}`); const o = document.getElementById(`action-${verb}`)?.parentElement?.querySelector('.op'); if (o) { o.value = op; bstate.actions[verb] = op; } }
    }
    if (st.doc?.doc) { doc = st.doc.doc; docPath = st.doc.docPath ?? 'upload'; $('file-info').hidden = false; }
    await Promise.all(['describe', 'paste', 'file', 'create'].map(run));
  } finally { restoring = false; }
  select(PATHS.includes(st.active) ? st.active : 'describe');
}
function clearWork() {
  cleared = true;
  try { localStorage.removeItem(SAVE); } catch {}
  location.reload();
}
$('clear-work')?.addEventListener('click', clearWork);

function download() {
  const a = el('a', { href: URL.createObjectURL(new Blob([$('policy').textContent + '\n'], { type: 'application/json' })), download: 'policy.json' });
  document.body.append(a); a.click(); a.remove();
}
$('copy').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText($('policy').textContent); $('copied').textContent = 'Copied.'; }
  catch { $('copied').textContent = 'Your browser did not allow copying. Download the file instead.'; }
});
$('download').addEventListener('click', download);
$('next').replaceChildren(...NEXT_STEPS.map(n => el('li', {}, el('strong', { textContent: n.label }), el('span', { textContent: ` ${n.text}` }),
  ...(n.command ? [el('pre', { textContent: n.command })] : []), el('div', {}, el('a', { href: n.url, textContent: n.url, rel: 'noopener', target: '_blank' })))));
$('version').textContent = `${COMPILER} ${COMPILER_VERSION}`;
restore();

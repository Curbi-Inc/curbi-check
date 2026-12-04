// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Curbi, Inc.
// The policy compiler page. Everything runs in the browser: the compiler, validate_policy and the checker. All user
// text is rendered with textContent; nothing is sent anywhere.
import { NEXT_STEPS, COMPILER, COMPILER_VERSION, workspaceLink, WORKSPACE_URL } from './compiler.mjs';
import { compileAndValidate } from './validate.mjs';

const $ = id => document.getElementById(id);
const el = (tag, props = {}, ...kids) => { const n = Object.assign(document.createElement(tag), props); for (const k of kids) n.append(k); return n; };
const STATUS = { compiled: 'Compiled. The policy is valid and every rule fired on its example reply.',
  compiled_with_flags: 'Compiled, with flags. The policy is valid; review the flags and questions below before using it.',
  rejected: 'Not compiled. Nothing in the input produced a valid, checkable rule, so no policy is shown.' };
let answers = {};

async function run() {
  const r = await compileAndValidate($('input').value, { runCheck: globalThis.runCheck, schema: globalThis.CURBI_POLICY_SCHEMA, answers });
  $('status').textContent = STATUS[r.status]; $('status').dataset.status = r.status;
  const rows = $('statements'); rows.replaceChildren();
  for (const s of r.statements) rows.append(el('tr', {}, el('td', { textContent: s.statement }), el('td', { textContent: s.outcome.replace('_', ' ') }), el('td', { textContent: s.rules.join('\n') || '—' })));
  $('statements-block').hidden = !r.statements.length;
  const qs = $('questions'); qs.replaceChildren();
  for (const q of r.questions) {
    const input = q.options.length ? el('select', { id: `a-${q.id}` }, el('option', { value: '', textContent: 'Choose…' }), ...q.options.map(o => el('option', { value: o, textContent: o })))
      : el('input', { id: `a-${q.id}`, type: 'text', placeholder: 'phrase one, phrase two' });
    qs.append(el('li', {}, el('div', { className: 'q', textContent: q.statement }), el('div', { textContent: q.ask }), input));
  }
  $('questions-block').hidden = !r.questions.length;
  const fl = $('flags'); fl.replaceChildren(...r.flags.map(f => el('li', { textContent: `${f.message}${f.statement ? ` (${f.statement})` : ''}` })), ...r.notes.map(n => el('li', { className: 'note', textContent: n.message })));
  $('flags-block').hidden = !(r.flags.length || r.notes.length);
  const v = r.validation;
  $('validation').textContent = v ? `validate_policy: ${v.validatePolicy.valid ? 'valid' : 'invalid'}, ${v.validatePolicy.errors.length} errors, ${v.validatePolicy.warnings.length} warnings. Schema policy.v1: ${v.schema.valid ? 'valid' : 'invalid'}. Example replies: ${v.examples.filter(e => e.ok).length} of ${v.examples.length} gave the expected result.` : '';
  const ex = $('examples'); ex.replaceChildren(...(v?.examples ?? []).map(e => el('li', { textContent: `${e.ok ? '✓' : '✗'} "${e.reply}"${e.record ? ' (with the operation DONE in the record)' : ''}: expected ${e.expect === 'pass' ? 'no findings' : e.rule}, got ${e.got.length ? e.got.join(', ') : 'no findings'}` })));
  $('policy-block').hidden = !r.policy; $('next-block').hidden = !r.policy;
  $('policy').textContent = r.policy ? JSON.stringify(r.policy, null, 2) : '';
  $('workspace-link').href = r.policy ? workspaceLink(r.policy) : WORKSPACE_URL;
}
function download() {
  const a = el('a', { href: URL.createObjectURL(new Blob([$('policy').textContent + '\n'], { type: 'application/json' })), download: 'policy.json' });
  document.body.append(a); a.click(); a.remove();
}
function nextSteps() {
  $('next').replaceChildren(...NEXT_STEPS.map(n => el('li', {}, el('strong', { textContent: n.label }), el('span', { textContent: ` ${n.text}` }),
    ...(n.command ? [el('pre', { textContent: n.command })] : []), el('div', {}, el('a', { href: n.url, textContent: n.url, rel: 'noopener', target: '_blank' })))));
}
$('compile').addEventListener('click', () => { answers = {}; run(); });
$('recompile').addEventListener('click', () => { for (const i of document.querySelectorAll('#questions select, #questions input')) if (i.value.trim()) answers[i.id.slice(2)] = i.value.trim(); run(); });
$('copy').addEventListener('click', () => navigator.clipboard?.writeText($('policy').textContent));
$('download').addEventListener('click', download);
$('example').addEventListener('change', e => { if (e.target.value) { $('input').value = e.target.value; answers = {}; run(); } });
$('version').textContent = `${COMPILER} ${COMPILER_VERSION}`;
nextSteps();

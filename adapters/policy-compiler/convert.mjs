// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Curbi, Inc.
// One entry point for every way a policy arrives: typed, dropped or uploaded as a file, or built step by step. Each
// path ends in the same compiler (compiler.mjs) and the same three checks (validate.mjs), and returns the same result
// shape. Deterministic: the result depends only on the input. No model, no network.
import { compile, compileDescription, compileDraft } from './compiler.mjs';
import { checkCompiled } from './validate.mjs';
import { cleanTypography, linesToStatements, textToLines } from './document.mjs';
import { readFile } from './extract.mjs';
import { draftFromState } from './builder.mjs';

// Typed or pasted text (or a JSON draft), exactly as before, after cleaning typographic characters.
export async function convertText(text, { runCheck, schema, answers, name } = {}) {
  const input = typeof text === 'string' ? cleanTypography(text) : text;
  const r = await checkCompiled(compile(input, { answers, name }), { runCheck, schema });
  return { ...r, input: { path: 'describe' } };
}

// A document that has been read (extract.mjs readFile): its statements, or its policy draft, through the compiler.
export async function convertDocument(doc, { runCheck, schema, answers, path = 'upload' } = {}) {
  const info = { path, kind: doc.kind, name: doc.name, size: doc.size, sha256: doc.sha256, ...(doc.pages ? { pages: doc.pages, pagesRead: doc.pagesRead } : {}) };
  if (doc.draft) return { ...(await checkCompiled(compileDraft(doc.draft), { runCheck, schema })), input: { ...info, read: 'policy draft' } };
  const st = linesToStatements(doc.lines);
  const r = compileDescription(st.text, { answers, name: st.title ?? undefined });
  return { ...(await checkCompiled(r, { runCheck, schema })), input: { ...info, read: 'document', title: st.title, headings: st.headings, statementsText: st.text, stats: st.stats } };
}

// A pasted document (headings, bullets, tables as plain text or Markdown): read like an uploaded text file.
export async function convertPasted(text, opts = {}) {
  const t = cleanTypography(String(text ?? ''));
  return convertDocument({ kind: 'pasted', name: 'Pasted document', size: t.length, sha256: null, lines: textToLines(t, { markdown: true }) }, { ...opts, path: 'paste' });
}

// A file's bytes -> result. path records how it arrived ('drop' or 'upload'); the conversion is the same.
export async function convertFile(file, opts = {}) {
  return convertDocument(await readFile(file, opts), opts);
}

// The builder's answers -> result, through the compiler's structured-draft path.
export async function convertBuilt(state, { runCheck, schema } = {}) {
  const { draft, problems } = draftFromState(state);
  const r = await checkCompiled(compileDraft(draft), { runCheck, schema });
  return { ...r, input: { path: 'create', problems, draft } };
}

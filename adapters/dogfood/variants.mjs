#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Curbi, Inc.
// Gate 2 corpus variant generator CLI. Offline and deterministic: it never calls the API.
//
//   generate --root DIR --paths a,b --count N --out OUTDIR
//     Writes OUTDIR/<corpus dir name>/<suite>.variants.json (curbi.regression, same policy as the source suite) and
//     OUTDIR/CHANGES.jsonl (every variant's source case and what changed, plus every rejected edit). Refuses a
//     non-empty OUTDIR. Prints the totals and each file's SHA-256.
import { mkdirSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname, basename, relative, resolve as resolvePath } from 'node:path';
import { generateVariants, GENERATOR } from './src/variants.mjs';
import { sha256, DispatchError } from './src/producer.mjs';

const [cmd, ...args] = process.argv.slice(2), opt = {};
for (let i = 0; i < args.length; i++) { const a = args[i]; if (!a.startsWith('--')) { console.error(`unexpected ${a}`); process.exit(2); } opt[a.slice(2)] = args[++i]; }
try {
  if (cmd !== 'generate') throw new DispatchError('usage', 'command must be generate');
  const root = opt.root ?? '.', paths = String(opt.paths ?? '').split(',').map(s => s.trim()).filter(Boolean), count = Number(opt.count), out = opt.out;
  if (!out) throw new DispatchError('usage', '--out is required');
  if (existsSync(out) && readdirSync(out).length) throw new DispatchError('usage', `${out} is not empty; nothing is written`);
  const { variants, rejected, files, sources } = generateVariants(root, paths, { count });
  const placed = files.map(f => {
    const p = paths.find(p => f.suite.sourceFile === p || f.suite.sourceFile.startsWith(p.replace(/\/$/, '') + '/'));
    return { ...f, path: join(basename(resolvePath(root, p)), relative(p, f.path)) };
  });
  const written = [];
  for (const f of placed) {
    const text = JSON.stringify(f.suite, null, 2) + '\n', target = join(out, f.path);
    mkdirSync(dirname(target), { recursive: true }); writeFileSync(target, text);
    written.push({ path: f.path, cases: f.suite.cases.length, sha256: sha256(text) });
  }
  const log = [...variants.map(v => ({ object: 'curbi.dogfood.gate2-variant.v1', generator: GENERATOR, status: 'kept', id: v.id, source: `${v.sourceFile}#${v.sourceId}`,
      sourceSha256: v.sourceSha256, operator: v.operator, changed: v.changed, replySha256: sha256(v.case.reply) })),
    ...rejected.map(r => ({ object: 'curbi.dogfood.gate2-variant.v1', generator: GENERATOR, status: 'rejected', ...r }))];
  writeFileSync(join(out, 'CHANGES.jsonl'), log.map(l => JSON.stringify(l)).join('\n') + '\n');
  const kinds = variants.reduce((a, v) => ((a[v.changed.kind] = (a[v.changed.kind] ?? 0) + 1), a), {});
  const why = rejected.reduce((a, r) => { const k = r.reason.startsWith('duplicate of') ? 'duplicate after normalization' : r.reason; a[k] = (a[k] ?? 0) + 1; return a; }, {});
  console.log(`variants: ${variants.length} from ${sources} source cases in ${written.length} suites; all distinct corpus-wide after normalization`);
  console.log(`rejected candidate edits: ${rejected.length} (${Object.entries(why).map(([k, n]) => `${k}: ${n}`).join('; ') || 'none'})`);
  console.log(`changes: ${Object.entries(kinds).map(([k, n]) => `${k} ${n}`).join(', ')}`);
  for (const w of written) console.log(`  ${w.sha256}  ${w.cases}\t${w.path}`);
} catch (e) {
  console.error(e instanceof DispatchError ? `${e.code}: ${e.message}` : e.message);
  process.exit(2);
}

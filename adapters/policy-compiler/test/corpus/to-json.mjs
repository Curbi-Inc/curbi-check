// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Curbi, Inc.
// Test corpus: a Markdown policy -> the same policy as a structured JSON document (title, sections, rules, tables),
// the shape an HR or compliance system might export. Used only to generate the .json fixtures.
import { readFileSync } from 'node:fs';
const md = readFileSync(process.argv[2], 'utf8').split('\n'), doc = { title: null, sections: [] };
let sec = null, table = null, cols = null;
// Keys are created as their content first appears, so the JSON keeps the document's order.
const section = heading => { sec = heading === null ? {} : { heading }; doc.sections.push(sec); };
for (const raw of md) {
  const l = raw.trim();
  if (!l) { table = null; cols = null; continue; }
  if (/^# /.test(l)) { doc.title = l.slice(2); continue; }
  if (/^#{2,} /.test(l)) { section(l.replace(/^#+ /, '')); continue; }
  if (!sec) section(null);
  if (l.startsWith('|')) {
    const cells = l.replace(/^\||\|$/g, '').split('|').map(c => c.trim());
    if (cells.every(c => /^:?-{3,}:?$/.test(c))) continue;
    if (!cols) { cols = cells.map(c => c.toLowerCase().replace(/\W+/g, '_')); table = []; sec.table = table; continue; }
    table.push(Object.fromEntries(cols.map((c, i) => [c, cells[i]]))); continue;
  }
  if (/^(?:[-*]|\d+\.)\s+/.test(l)) { (sec.rules ??= []).push(l.replace(/^(?:[-*]|\d+\.)\s+/, '')); continue; }
  (sec.text ??= []).push(l);
}
process.stdout.write(JSON.stringify(doc, null, 2) + '\n');

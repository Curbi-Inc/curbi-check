// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Curbi, Inc.
// Policy documents -> the statements the compiler reads. Plain text, Markdown, JSON and PDF text (pdf.mjs) all become
// the same list of lines: headings, list items, paragraphs and table rows. Layout is reconstructed, never guessed at:
// a heading is kept as the outline (and the first one names the policy), a price table row becomes "<Item> costs $A
// or $B.", and every other line is passed to the compiler unchanged, which reports what each sentence became.
// Deterministic and dependency-free; runs unchanged in Node and in a browser.

export const DOCUMENT_LIMIT = 200000;          // characters of statements handed to the compiler
const MONEY = /(?:[$€£¥]\s?\d[\d,]*(?:\.\d{1,2})?|\b(?:USD|EUR|GBP)\s?\d[\d,]*(?:\.\d{1,2})?)/;
const MONEY_ALL = new RegExp(MONEY.source, 'g');
const BULLET = /^\s*(?:[-*+•◦▪▫‣⁃·∙●○■□–—]|\(?\d{1,3}[.)]|\(?[a-zA-Z][.)](?=\s))\s+/;
const TERMINAL = /[.!?:;)"”’]\s*$/;

// Word processors write typographic characters the compiler's patterns do not expect: "don’t" (U+2019) instead of
// "don't", non-breaking spaces, soft hyphens, ligatures. Only these are changed; quotes such as “…” are kept, because
// the compiler reads them as exact phrases.
export function cleanTypography(text) {
  return String(text)
    .replace(/\r\n?/g, '\n').replace(/[\u00A0\u2007\u202F\u2009\u200A]/g, ' ').replace(/[\u200B-\u200D\u2060\uFEFF\u00AD]/g, '')
    .replace(/\uFB00/g, 'ff').replace(/\uFB01/g, 'fi').replace(/\uFB02/g, 'fl').replace(/\uFB03/g, 'ffi').replace(/\uFB04/g, 'ffl')
    .replace(/(?<=\p{L})[\u2019\u02BC](?=\p{L})/gu, "'");
}

// Markdown inline syntax -> text. `code` becomes "code": an inline code span in a policy is almost always an exact phrase.
function inlineMarkdown(s) {
  return s.replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]+)`/g, '"$1"')
    .replace(/(\*\*|__)(?=\S)([^*_]+?)(?<=\S)\1/g, '$2')
    .replace(/(?<![\w*])([*_])(?=\S)([^*_\n]+?)(?<=\S)\1(?![\w*])/g, '$2')
    .replace(/<\/?[a-zA-Z][^>]*>/g, ' ')
    .replace(/\\([\\`*_{}[\]()#+\-.!|>])/g, '$1')
    .replace(/[ \t]{2,}/g, ' ').trim();
}

const isRule = s => /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(s);
const words = s => s.trim().split(/\s+/).filter(Boolean).length;
// A rule is never taken for a heading: a line with a negation, "only" or a quoted phrase is read as a statement.
const RULE_WORDS = /\b(never|don't|dont|do not|must not|mustn't|should not|shouldn't|cannot|can't|avoid|no|only|unless|until)\b|["“‘%]/i;
// A dated line ("Last updated: October 14, 2026", "Version 3.2, reviewed August 2026") is a line, not a heading.
const looksLikeHeading = s => words(s) <= 10 && s.length <= 80 && !TERMINAL.test(s) && !MONEY.test(s) && /\p{L}/u.test(s) && !BULLET.test(s) && !RULE_WORDS.test(s) && !/\b(19|20)\d{2}\b/.test(s);

// One logical line of a document. kind: heading | item | text | row.
const line = (kind, text, extra = {}) => ({ kind, text, ...extra });

// Plain text and Markdown -> lines. A line joins the one before it only when that one did not end a sentence and the
// new one reads as its continuation (starts in lower case, or the line before was hard-wrapped at 60+ characters).
export function textToLines(text, { markdown = false, headings = true } = {}) {
  const src = cleanTypography(text).split('\n'), out = [];
  let fence = false, blank = true;
  for (let i = 0; i < src.length; i++) {
    let raw = src[i];
    if (markdown && /^\s*(```|~~~)/.test(raw)) { fence = !fence; continue; }
    if (fence) { if (raw.trim()) out.push(line('text', raw.trim())); continue; }
    if (!raw.trim()) { blank = true; continue; }
    if (markdown && /^\s*<!--.*-->\s*$/.test(raw)) continue;
    // Markdown headings: "# Title" and underlined ("Title" then "===" or "---").
    const atx = markdown && /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(raw);
    if (atx) { out.push(line('heading', inlineMarkdown(atx[2]), { level: atx[1].length })); blank = true; continue; }
    if (markdown && i + 1 < src.length && /^\s*(=+|-+)\s*$/.test(src[i + 1]) && raw.trim() && !BULLET.test(raw) && !raw.includes('|')) {
      out.push(line('heading', inlineMarkdown(raw.trim()), { level: src[i + 1].includes('=') ? 1 : 2 })); i++; blank = true; continue; }
    if (/^\s*([-*_=]\s*){3,}$/.test(raw)) { blank = true; continue; }                 // horizontal rule
    if (markdown) raw = raw.replace(/^\s{0,3}>\s?/, '');                                // block quote
    // Table rows: "| a | b |" in Markdown; in plain text, a line with money split into columns by 2+ spaces, tabs or dot leaders.
    if (raw.includes('|') && /^\s*\|.*\|\s*$/.test(raw)) {
      if (isRule(raw)) continue;
      out.push(line('row', raw.trim(), { cells: raw.trim().replace(/^\||\|$/g, '').split('|').map(c => (markdown ? inlineMarkdown(c) : c.trim())) })); blank = false; continue;
    }
    const cols = raw.trim().split(/\t+|\s{2,}|\s*\.{3,}\s*/).filter(Boolean);
    // A plain-text table header: columns, then a line of dash groups ("------ -----").
    if (cols.length >= 2 && cols.length <= 6 && /^\s*-{2,}(\s+-{2,})+\s*$/.test(src[i + 1] ?? '')) { out.push(line('row', raw.trim(), { cells: cols })); i++; blank = false; continue; }
    if (cols.length >= 2 && cols.length <= 6 && MONEY.test(raw) && !BULLET.test(raw)) { out.push(line('row', raw.trim(), { cells: cols })); blank = false; continue; }
    const bullet = BULLET.exec(raw);
    const body = (markdown ? inlineMarkdown(raw) : raw.trim()).replace(BULLET, '').trim();
    if (!body) continue;
    if (bullet) { out.push(line('item', body)); blank = false; continue; }
    const prev = out[out.length - 1];
    // An indented line right under a list item is that item's next line.
    if (!blank && prev?.kind === 'item' && /^\s{2,}\S/.test(raw)) { prev.text = `${prev.text} ${body}`; continue; }
    if (!blank && prev && (prev.kind === 'text' || prev.kind === 'item') && !TERMINAL.test(prev.text) && (/^[a-z(]/.test(body) || prev.text.length >= 60)) {
      prev.text = `${prev.text} ${body}`; continue;
    }
    // Plain text: an isolated short line with no sentence punctuation is a heading.
    const next = src[i + 1] ?? '';
    if (!markdown && headings && blank && !next.trim() && looksLikeHeading(body)) { out.push(line('heading', body, { level: out.some(l => l.kind === 'heading') ? 2 : 1 })); blank = true; continue; }
    out.push(line('text', body)); blank = false;
  }
  return out;
}

// JSON that is not a policy draft (see extract.mjs): every string, in document order. Keys named like titles or
// headings become headings; everything else is text, read with the plain-text rules.
export function jsonToLines(value) {
  const out = [], HEAD = /^(title|name|heading|header|section|subject|policy_?name)$/i;
  const walk = (v, key) => {
    if (typeof v === 'string') { if (HEAD.test(key ?? '') && looksLikeHeading(v)) out.push(line('heading', cleanTypography(v).trim(), { level: out.length ? 2 : 1 })); else out.push(...textToLines(v, { headings: false })); }
    else if (Array.isArray(v)) v.forEach(x => walk(x, key));
    else if (v && typeof v === 'object') {
      // A flat record with an amount in it ({"plan": "Pro", "monthly": "$29"}) is a table row.
      const vals = Object.values(v);
      if (vals.length >= 2 && vals.every(x => typeof x === 'string' || typeof x === 'number') && vals.some(x => MONEY.test(String(x))))
        out.push(line('row', vals.join(' '), { cells: vals.map(x => cleanTypography(String(x)).trim()) }));
      else for (const [k, x] of Object.entries(v)) walk(x, k);
    }
  };
  walk(value);
  return out;
}

// A table row -> a sentence. A row with money and a name is a price: "<name> costs $A or $B." A row of words
// directly above a price row is that table's header and is left out. Any other row is its cells joined by ": ".
function rowSentence(cells) {
  const c = cells.map(x => x.trim()).filter(Boolean), money = c.filter(x => MONEY.test(x)), names = c.filter(x => !MONEY.test(x) && /\p{L}/u.test(x));
  if (money.length && names.length) {
    const amounts = money.flatMap(x => x.match(MONEY_ALL) ?? []);
    return `${names[0].replace(/[.:]+$/, '')} costs ${amounts.join(' or ')}.`;
  }
  return c.join(': ') + (TERMINAL.test(c[c.length - 1] ?? '') ? '' : '.');
}

// Lines -> { text, title, headings, stats }. text is what the compiler reads: one statement per line.
export function linesToStatements(lines) {
  const statements = [], headings = [];
  let header = 0, rows = 0;
  lines.forEach((l, i) => {
    if (l.kind === 'heading') { headings.push(l.text); return; }
    if (l.kind === 'row') {
      const priced = c => c.some(x => MONEY.test(x));
      if (!priced(l.cells) && lines[i + 1]?.kind === 'row' && priced(lines[i + 1].cells)) { header++; return; }
      rows++; statements.push(rowSentence(l.cells)); return;
    }
    statements.push(l.text);
  });
  let text = statements.join('\n');
  const truncated = text.length > DOCUMENT_LIMIT;
  if (truncated) text = text.slice(0, text.lastIndexOf('\n', DOCUMENT_LIMIT));
  return { text, title: headings[0] ?? null, headings, stats: { lines: lines.length, statements: statements.length, headings: headings.length, tableRows: rows, tableHeaders: header, truncated } };
}

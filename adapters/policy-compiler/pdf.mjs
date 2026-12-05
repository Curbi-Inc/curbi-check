// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Curbi, Inc.
// PDF -> document lines (see document.mjs). Text and positions come from pdf.js (Mozilla, Apache-2.0, vendored and
// pinned in vendor/pdfjs/PIN.json); this file only rebuilds lines, columns, headings and paragraphs from positions.
// The caller supplies the pdf.js module, so the same code runs in a browser and in Node. Deterministic.
import { cleanTypography } from './document.mjs';

export const PDF_PAGE_LIMIT = 300;
const MONEY = /(?:[$€£¥]\s?\d|\b(?:USD|EUR|GBP)\s?\d)/;
const MARKER = /^(?:[•◦▪▫‣⁃·∙●○■□–—-]|\(?\d{1,3}[.)]|\(?[a-zA-Z][.)])$/;
const LEAD_MARKER = /^(?:[•◦▪▫‣⁃·∙●○■□–—]\s*|\(?\d{1,3}[.)]\s+)/;
const TERMINAL = /[.!?:;)"”’]\s*$/;
const NEGATION = /\b(never|don't|do not|must not|mustn't|should not|cannot|can't|avoid|no|only)\b|["“‘]/i;
const FURNITURE = /^(?:page\s*)?\d{1,4}(?:\s*(?:of|\/)\s*\d{1,4})?$/i;

// pdf.js text items -> physical lines with geometry.
async function pageLines(page, n) {
  const { items } = await page.getTextContent();
  const lines = [];
  let cur = null;
  for (const it of items) {
    if (!it.str || !it.str.trim()) { if (it.hasEOL && cur) cur.eol = true; continue; }
    const [, , , d, x, y] = it.transform, h = Math.abs(it.height || d) || 10;
    if (!cur || cur.eol || Math.abs(y - cur.y) > Math.max(h, cur.h) * 0.5) { cur = { page: n, y, h, parts: [] }; lines.push(cur); }
    cur.parts.push({ x, w: it.width, str: it.str, h });
    cur.h = Math.max(cur.h, h);
    if (it.hasEOL) cur.eol = true;
  }
  for (const l of lines) {
    l.parts.sort((a, b) => a.x - b.x);
    let text = '', end = null;
    for (const p of l.parts) {
      if (end !== null) { const gap = p.x - end; if (gap > l.h * 0.8) text = text.trimEnd() + '\t'; else if (gap > l.h * 0.12 && !/\s$/.test(text) && !/^\s/.test(p.str)) text += ' '; }
      text += p.str; end = p.x + p.w;
    }
    l.text = cleanTypography(text).replace(/ {2,}/g, ' ').trim();
    l.x0 = l.parts[0].x; l.x1 = end;
  }
  return lines.filter(l => l.text);
}

export async function pdfToLines(bytes, pdfjs) {
  const task = pdfjs.getDocument({ data: bytes, isEvalSupported: false, disableFontFace: true, useSystemFonts: false, verbosity: 0, stopAtErrors: false });
  const doc = await task.promise;
  const pages = [];
  try {
    const count = Math.min(doc.numPages, PDF_PAGE_LIMIT);
    for (let n = 1; n <= count; n++) { const page = await doc.getPage(n); pages.push(await pageLines(page, n)); page.cleanup(); }
    return { ...rebuild(pages), pages: doc.numPages, pagesRead: count };
  } finally { await task.destroy(); }
}

// Physical lines -> document lines. Exported for tests.
export function rebuild(pages) {
  const all = pages.flat();
  // Page furniture: page numbers, and the same first or last line repeated on most pages (digits ignored).
  const key = l => l.text.replace(/\d+/g, '#').toLowerCase();
  const edges = new Map();
  for (const p of pages) for (const l of [p[0], p[p.length - 1]]) if (l) edges.set(key(l), (edges.get(key(l)) ?? 0) + 1);
  const repeated = new Set([...edges].filter(([, c]) => pages.length >= 2 && c >= Math.max(2, Math.ceil(pages.length / 2))).map(([k]) => k));
  let furniture = 0;
  const body = pages.map(p => p.filter((l, i) => {
    const edge = i === 0 || i === p.length - 1;
    if (FURNITURE.test(l.text) || (edge && repeated.has(key(l)))) { furniture++; return false; }
    return true;
  }));
  // The body text size: the line height that carries the most characters.
  const size = new Map();
  for (const l of body.flat()) size.set(Math.round(l.h * 2) / 2, (size.get(Math.round(l.h * 2) / 2) ?? 0) + l.text.length);
  const bodyH = [...size].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]?.[0] ?? 10;
  const right = Math.max(...body.flat().filter(l => Math.abs(l.h - bodyH) < 0.6).map(l => l.x1), 0);
  const out = [];
  let prev = null;
  for (const p of body) for (const l of p) {
    let text = l.text;
    const cells = text.split('\t').map(c => c.trim()).filter(Boolean);
    let kind = 'text';
    if (cells.length > 1 && MARKER.test(cells[0])) { kind = 'item'; text = cells.slice(1).join(' '); }
    else if (LEAD_MARKER.test(text)) { kind = 'item'; text = text.replace(LEAD_MARKER, ''); }
    else if (cells.length > 1) kind = 'row';
    const heading = kind === 'text' && l.h >= bodyH * 1.15 && text.split(/\s+/).length <= 16 && !MONEY.test(text) && !NEGATION.test(text);
    if (heading) {
      if (prev?.kind === 'heading' && prev.page === l.page && Math.abs(prev.h - l.h) < 0.6 && prev.y - l.y < l.h * 2) { prev.line.text += ` ${text}`; prev.y = l.y; continue; }
      const h = { kind: 'heading', text, level: l.h >= bodyH * 1.5 ? 1 : 2 };
      out.push(h); prev = { kind: 'heading', line: h, page: l.page, y: l.y, h: l.h }; continue;
    }
    if (kind === 'row') {
      if (cells.some(c => MONEY.test(c)) || cells.length <= 6) {
        const r = { kind: 'row', text: cells.join(' '), cells };
        out.push(r); prev = { kind: 'row', line: r, page: l.page, y: l.y, h: l.h }; continue;
      }
      text = cells.join(' '); kind = 'text';
    }
    // A wrapped line continues the line above when that line ran to the right margin, or when this one starts in
    // lower case, and the line above did not end a sentence. Same page, or the top of the next page.
    const near = prev && (prev.page === l.page ? prev.y - l.y < Math.max(prev.h, l.h) * 1.9 : l.page === prev.page + 1);
    if (kind === 'text' && near && (prev.kind === 'text' || prev.kind === 'item') && !TERMINAL.test(prev.line.text) &&
        ((prev.x1 ?? 0) >= right * 0.85 || /^[a-z(]/.test(text))) {
      prev.line.text += ` ${text}`; prev.y = l.y; prev.x1 = l.x1; prev.page = l.page; continue;
    }
    const d = { kind, text };
    out.push(d); prev = { kind, line: d, page: l.page, y: l.y, h: l.h, x1: l.x1 };
  }
  return { lines: out, stats: { furniture, bodyHeight: bodyH } };
}

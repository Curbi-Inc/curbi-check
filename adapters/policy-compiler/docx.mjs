// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Curbi, Inc.
// Word (.docx) -> document lines (see document.mjs). A .docx is a ZIP of XML parts; this reads word/document.xml
// (and word/styles.xml for heading names) with the platform's own DecompressionStream, so it needs no dependency and
// runs unchanged in a browser and in Node. Paragraphs, heading styles, list items and tables become the same lines as
// every other format. Deleted text (tracked changes) and field codes are left out. Deterministic.
import { cleanTypography } from './document.mjs';

export const DOCX_PART_LIMIT = 20 * 1024 * 1024;   // uncompressed bytes per XML part
const fail = code => { throw Object.assign(new Error(code), { code }); };
const u16 = (b, o) => b[o] | (b[o + 1] << 8);
const u32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;

// The ZIP central directory: name -> { method, flags, csize, usize, local }.
export function zipEntries(b) {
  let end = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 65557); i--) if (u32(b, i) === 0x06054b50) { end = i; break; }
  if (end < 0) fail('docx_unreadable');
  const count = u16(b, end + 10), entries = new Map();
  let p = u32(b, end + 16);
  for (let n = 0; n < count; n++) {
    if (p + 46 > b.length || u32(b, p) !== 0x02014b50) fail('docx_unreadable');
    const nlen = u16(b, p + 28), name = new TextDecoder().decode(b.subarray(p + 46, p + 46 + nlen));
    entries.set(name, { flags: u16(b, p + 8), method: u16(b, p + 10), csize: u32(b, p + 20), usize: u32(b, p + 24), local: u32(b, p + 42) });
    p += 46 + nlen + u16(b, p + 30) + u16(b, p + 32);
  }
  return entries;
}

async function readPart(b, entry) {
  if (!entry) return null;
  if (entry.flags & 1) fail('docx_password');                       // ZIP-level encryption
  if (entry.usize > DOCX_PART_LIMIT || entry.csize === 0xffffffff) fail('docx_too_large');
  const l = entry.local;
  if (u32(b, l) !== 0x04034b50) fail('docx_unreadable');
  const start = l + 30 + u16(b, l + 26) + u16(b, l + 28), data = b.subarray(start, start + entry.csize);
  let bytes;
  if (entry.method === 0) bytes = data;
  else if (entry.method === 8) {
    const reader = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader(), chunks = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > DOCX_PART_LIMIT) { await reader.cancel(); fail('docx_too_large'); }
      chunks.push(value);
    }
    bytes = new Uint8Array(size); let o = 0; for (const c of chunks) { bytes.set(c, o); o += c.length; }
  } else fail('docx_unreadable');
  return new TextDecoder('utf-8').decode(bytes);
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decode = s => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => e[0] === '#' ? String.fromCodePoint(/^#x/i.test(e) ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : ENTITIES[e] ?? m);
const attr = (attrs, name) => (new RegExp(`\\b${name}="([^"]*)"`).exec(attrs) ?? [])[1];

// Style ids whose style is a heading or the title ("heading 1"... in styles.xml, whatever the display language).
export function headingStyles(stylesXml) {
  const ids = new Map();
  for (const m of (stylesXml ?? '').matchAll(/<w:style\b([^>]*)>([\s\S]*?)<\/w:style>/g)) {
    const id = attr(m[1], 'w:styleId'), name = attr(/<w:name\b([^>]*)\/?>/.exec(m[2])?.[1] ?? '', 'w:val') ?? '';
    const level = /^heading (\d)$/i.exec(name)?.[1] ?? (/^title$/i.test(name) ? '1' : null);
    if (id && level) ids.set(id, Number(level));
  }
  return ids;
}

// word/document.xml -> lines: { kind: heading | item | text | row, text, cells? }.
export function documentToLines(xml, headings = new Map()) {
  const out = [], paras = [], tables = [];
  let inText = false, skip = 0, runs = 0;
  const level = style => headings.get(style) ?? (/^(heading)(\d)$/i.test(style ?? '') ? Number(style.slice(-1)) : /^title$/i.test(style ?? '') ? 1 : null);
  for (const m of xml.matchAll(/<(\/?)([A-Za-z][\w.]*:[\w.]+)((?:\s[^>]*?)?)(\/?)>|([^<]+)/g)) {
    if (m[5] !== undefined) { if (inText && !skip && paras.length) paras[paras.length - 1].text += decode(m[5]); continue; }
    const close = m[1] === '/', name = m[2], self = m[4] === '/', open = !close && !self, p = paras[paras.length - 1], t = tables[tables.length - 1];
    switch (name) {
      case 'w:p':
        if (open) paras.push({ text: '', style: null, list: false });
        else if (close && paras.length) {
          const para = paras.pop(), text = cleanTypography(para.text);
          if (t?.cell) { if (text.trim()) t.cell.push(text.trim()); break; }
          const lvl = level(para.style);
          for (const piece of text.split('\n').map(x => x.trim()).filter(Boolean)) {
            // Text set in columns with tabs ("Pro<tab>$49") is a table row, as it is in a PDF.
            const cells = piece.split('\t').map(c => c.trim()).filter(Boolean);
            if (lvl) out.push({ kind: 'heading', text: cells.join(' '), level: lvl });
            else if (!para.list && cells.length > 1) out.push({ kind: 'row', text: cells.join(' '), cells });
            else out.push({ kind: para.list ? 'item' : 'text', text: cells.join(' ') });
          }
        }
        break;
      case 'w:pStyle': if (p) p.style = attr(m[3], 'w:val') ?? null; break;
      case 'w:numPr': if (open && p) p.list = true; break;
      case 'w:r': runs += open ? 1 : close ? -1 : 0; break;
      case 'w:t': inText = open; break;
      case 'w:tab': if (runs > 0 && p && !skip) p.text += '\t'; break;     // a tab character, not a tab-stop definition
      case 'w:br': case 'w:cr': if (runs > 0 && p && !skip) p.text += '\n'; break;
      case 'w:del': case 'w:moveFrom': skip += open ? 1 : close ? -1 : 0; break;
      case 'w:tbl': if (open) tables.push({ row: null, cell: null }); else if (close) tables.pop(); break;
      case 'w:tr': if (t) { if (open) t.row = []; else if (close && t.row) { if (t.row.some(Boolean)) out.push({ kind: 'row', text: t.row.join(' '), cells: t.row }); t.row = null; } } break;
      case 'w:tc': if (t) { if (open) t.cell = []; else if (close && t.cell) { t.row?.push(t.cell.join(' ')); t.cell = null; } } break;
    }
  }
  return out;
}

// A password-protected Word file is not a ZIP: it is an OLE compound file holding an "EncryptedPackage" stream.
// A compound file without one is the old binary .doc format.
export function oleKind(b) {
  if (!(b[0] === 0xd0 && b[1] === 0xcf && b[2] === 0x11 && b[3] === 0xe0 && b[4] === 0xa1 && b[5] === 0xb1 && b[6] === 0x1a && b[7] === 0xe1)) return null;
  const needle = [...'EncryptedPackage'].flatMap(c => [c.charCodeAt(0), 0]);
  outer: for (let i = 0; i + needle.length <= b.length; i++) { for (let j = 0; j < needle.length; j++) if (b[i + j] !== needle[j]) continue outer; return 'encrypted'; }
  return 'legacy';
}

// One part of a .docx (or any ZIP) as text, or null when it is not there.
export async function docxPart(bytes, name) { return readPart(bytes, zipEntries(bytes).get(name)); }

export async function docxToLines(bytes) {
  const entries = zipEntries(bytes);
  const xml = await readPart(bytes, entries.get('word/document.xml'));
  if (xml === null) fail('docx_unreadable');
  return documentToLines(xml, headingStyles(await readPart(bytes, entries.get('word/styles.xml'))));
}

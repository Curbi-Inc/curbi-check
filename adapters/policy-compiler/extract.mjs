// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Curbi, Inc.
// A dropped or uploaded file -> a document the compiler can read. PDF (via pdf.mjs), plain text, Markdown and JSON.
// The file never leaves the page: it is read from memory, and the result depends only on its bytes and its type.
import { textToLines, jsonToLines, cleanTypography } from './document.mjs';
import { pdfToLines } from './pdf.mjs';

export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const ACCEPT = '.pdf,.txt,.text,.md,.markdown,.json,application/pdf,text/plain,text/markdown,application/json';
const POLICY_KEYS = ['prices', 'forbid', 'actions', 'discounts', 'unknownAmounts'];

export class FileProblem extends Error { constructor(code, message) { super(message); this.code = code; } }

// The file's type: PDF by its signature; otherwise by extension; a file with no known extension that decodes as text is text.
export function fileKind(name, bytes) {
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, 1024));
  if (head.includes('%PDF-')) return 'pdf';
  const ext = (/\.([a-z0-9]+)$/i.exec(name ?? '') ?? [])[1]?.toLowerCase();
  if (ext === 'pdf') return 'pdf';
  if (ext === 'md' || ext === 'markdown') return 'markdown';
  if (ext === 'json') return 'json';
  if (ext === 'txt' || ext === 'text' || !ext) return 'text';
  if (['doc', 'docx', 'odt', 'rtf', 'pages', 'xls', 'xlsx', 'ppt', 'pptx', 'zip', 'png', 'jpg', 'jpeg', 'gif', 'heic'].includes(ext))
    throw new FileProblem('unsupported_type', `.${ext} files are not read here. Save it as PDF, plain text or Markdown, or paste the text into the description box.`);
  return 'text';
}

export function decodeText(bytes) {
  let text;
  if (bytes[0] === 0xff && bytes[1] === 0xfe) text = new TextDecoder('utf-16le').decode(bytes.subarray(2));
  else if (bytes[0] === 0xfe && bytes[1] === 0xff) text = new TextDecoder('utf-16be').decode(bytes.subarray(2));
  else text = new TextDecoder('utf-8').decode(bytes).replace(/^\uFEFF/, '');
  const bad = (text.match(/[�\u0000]/g) ?? []).length;
  if (bad > Math.max(8, text.length / 200)) throw new FileProblem('not_text', 'This file is not readable text. Use a PDF, a .txt, a .md or a .json file.');
  return text;
}

async function sha256(bytes) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return [...d].map(b => b.toString(16).padStart(2, '0')).join('');
}

// { name, bytes } -> { kind, name, size, sha256, lines | draft, pages? }. pdfjs is the pdf.js module (loaded on demand).
export async function readFile({ name, bytes }, { loadPdfjs } = {}) {
  bytes = bytes instanceof Uint8Array && bytes.constructor === Uint8Array ? bytes : new Uint8Array(bytes);
  if (bytes.length === 0) throw new FileProblem('empty', 'The file is empty.');
  if (bytes.length > MAX_FILE_BYTES) throw new FileProblem('too_large', 'Files up to 10 MB are read here.');
  const kind = fileKind(name, bytes), base = { kind, name: name ?? null, size: bytes.length, sha256: await sha256(bytes) };
  if (kind === 'pdf') {
    if (!loadPdfjs) throw new FileProblem('pdf_unavailable', 'PDF reading is not available in this build.');
    const pdfjs = await loadPdfjs();
    let r;
    try { r = await pdfToLines(new Uint8Array(bytes), pdfjs); }
    catch (e) {
      if (e?.name === 'PasswordException') throw new FileProblem('pdf_password', 'This PDF is password protected. Remove the password, or paste its text into the description box.');
      throw new FileProblem('pdf_unreadable', `This PDF could not be read (${e?.message ?? e}).`);
    }
    if (!r.lines.length) throw new FileProblem('pdf_no_text', 'This PDF has no text layer; it may be a scan. Export it with text, or paste the text into the description box.');
    return { ...base, lines: r.lines, pages: r.pages, pagesRead: r.pagesRead, layout: r.stats };
  }
  const text = decodeText(bytes);
  if (kind === 'json') {
    let value;
    try { value = JSON.parse(text); } catch (e) { throw new FileProblem('bad_json', `This .json file does not parse: ${e.message}`); }
    const src = value && typeof value === 'object' && !Array.isArray(value) && value.policy && typeof value.policy === 'object' && !Array.isArray(value.policy) ? value.policy : value;
    // A Curbi policy or policy draft goes to the compiler as structured input; any other JSON is read as text.
    if (src && typeof src === 'object' && !Array.isArray(src) && POLICY_KEYS.some(k => k in src)) return { ...base, draft: value };
    return { ...base, lines: jsonToLines(value) };
  }
  return { ...base, lines: textToLines(text, { markdown: kind === 'markdown' }) };
}

export { cleanTypography };

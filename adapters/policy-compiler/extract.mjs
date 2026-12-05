// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Curbi, Inc.
// A dropped or uploaded file -> a document the compiler can read. PDF (via pdf.mjs), Word .docx (via docx.mjs), plain
// text, Markdown and JSON.
// The file never leaves the page: it is read from memory, and the result depends only on its bytes and its type.
import { textToLines, jsonToLines, cleanTypography } from './document.mjs';
import { pdfToLines } from './pdf.mjs';
import { docxToLines, oleKind } from './docx.mjs';

export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const ACCEPT = '.pdf,.docx,.txt,.text,.md,.markdown,.json,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,text/plain,text/markdown,application/json';
const POLICY_KEYS = ['prices', 'forbid', 'actions', 'discounts', 'unknownAmounts'];

export class FileProblem extends Error { constructor(code, message) { super(message); this.code = code; } }

const DOCX_PASSWORD = 'This Word file is password protected. Remove the password, or paste its text into the description box.';
const WORD_EXT = ['docx', 'docm', 'dotx', 'doc'];

// The file's type: PDF and Word by their signatures; otherwise by extension; a file with no known extension that decodes
// as text is text. A password-protected Word file is an encrypted container, not a .docx, and is refused here.
export function fileKind(name, bytes) {
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, 1024));
  if (head.includes('%PDF-')) return 'pdf';
  const ext = (/\.([a-z0-9]+)$/i.exec(name ?? '') ?? [])[1]?.toLowerCase();
  const zip = bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04, ole = oleKind(bytes);
  if (zip && (!ext || WORD_EXT.includes(ext))) return 'docx';
  if (ole && (!ext || WORD_EXT.includes(ext))) {
    if (ole === 'encrypted') throw new FileProblem('docx_password', DOCX_PASSWORD);
    throw new FileProblem('doc_legacy', 'This is an older Word file (.doc, Word 97-2003), which is not read here. Save it as .docx or PDF, or paste the text into the description box.');
  }
  if (ext === 'docx') return 'docx';
  if (ext === 'pdf') return 'pdf';
  if (ext === 'md' || ext === 'markdown') return 'markdown';
  if (ext === 'json') return 'json';
  if (ext === 'txt' || ext === 'text' || !ext) return 'text';
  if (['doc', 'docm', 'dotx', 'odt', 'rtf', 'pages', 'xls', 'xlsx', 'ppt', 'pptx', 'zip', 'png', 'jpg', 'jpeg', 'gif', 'heic'].includes(ext))
    throw new FileProblem('unsupported_type', `.${ext} files are not read here. Save it as PDF, .docx, plain text or Markdown, or paste the text into the description box.`);
  return 'text';
}

export function decodeText(bytes) {
  let text;
  if (bytes[0] === 0xff && bytes[1] === 0xfe) text = new TextDecoder('utf-16le').decode(bytes.subarray(2));
  else if (bytes[0] === 0xfe && bytes[1] === 0xff) text = new TextDecoder('utf-16be').decode(bytes.subarray(2));
  else text = new TextDecoder('utf-8').decode(bytes).replace(/^\uFEFF/, '');
  const bad = (text.match(/[�\u0000]/g) ?? []).length;
  if (bad > Math.max(8, text.length / 200)) throw new FileProblem('not_text', 'This file is not readable text. Use a PDF, a .docx, a .txt, a .md or a .json file.');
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
  if (kind === 'docx') {
    let lines;
    try { lines = await docxToLines(bytes); }
    catch (e) {
      if (e?.code === 'docx_password') throw new FileProblem('docx_password', DOCX_PASSWORD);
      if (e?.code === 'docx_too_large') throw new FileProblem('docx_too_large', 'This Word file holds more text than is read here. Save it as PDF or text, or paste the text into the description box.');
      throw new FileProblem('docx_unreadable', `This Word file could not be read${e?.code ? '' : ` (${e?.message ?? e})`}. Save it as PDF or text, or paste the text into the description box.`);
    }
    if (!lines.length) throw new FileProblem('docx_no_text', 'This Word file has no text; it may hold only images or scans. Paste the text into the description box.');
    return { ...base, lines };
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

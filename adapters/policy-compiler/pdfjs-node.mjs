// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Curbi, Inc.
// Loads the vendored pdf.js in Node (CLI and tests) after checking every file against vendor/pdfjs/PIN.json. pdf.js
// runs on the calling thread (no worker), the same way the compiler page runs it.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const dir = new URL('./vendor/pdfjs/', import.meta.url);
export const PDFJS_PIN = JSON.parse(readFileSync(new URL('PIN.json', dir), 'utf8'));

export function verifyPdfjs(from = dir) {
  for (const [file, { sha256 }] of Object.entries(PDFJS_PIN.files)) {
    const got = createHash('sha256').update(readFileSync(new URL(file, from))).digest('hex');
    if (got !== sha256) throw new Error(`vendor/pdfjs/${file} does not match PIN.json (${got})`);
  }
  return PDFJS_PIN;
}

let loaded;
export function loadPdfjs() {
  loaded ??= (async () => {
    verifyPdfjs();
    // Text extraction needs no canvas; these stand-ins stop pdf.js from looking for a native canvas package in Node.
    globalThis.DOMMatrix ??= class DOMMatrix {};
    globalThis.Path2D ??= class Path2D {};
    globalThis.ImageData ??= class ImageData {};
    // pdf.js always tries to require a native canvas package in Node and logs when it is missing; extraction does not
    // use it, so that one message is not printed. Every other message passes through.
    const warn = console.warn;
    console.warn = (...a) => { if (!(typeof a[0] === 'string' && a[0].startsWith('Warning: Cannot load "@napi-rs/canvas"'))) warn(...a); };
    try {
      globalThis.pdfjsWorker ??= await import(new URL('pdf.worker.min.mjs', dir));
      return await import(new URL('pdf.min.mjs', dir));
    } finally { console.warn = warn; }
  })();
  return loaded;
}

#!/bin/sh
# Regenerates the test corpus from md/*.md: plain text (pandoc), JSON (to-json.mjs), PDF and Word .docx, alternating
# between two producers so both kinds of each are covered. PDF: odd numbers via pandoc -> .docx -> LibreOffice, even
# numbers via pandoc -> HTML -> Chromium. .docx: odd numbers as pandoc writes them, even numbers re-saved by LibreOffice. Needs pandoc, soffice and Playwright's Chromium. PDFs carry creation dates, so they are
# not byte-reproducible; the committed files are the fixtures, and tests read them as they are.
set -eu
cd "$(dirname "$0")"
mkdir -p txt json pdf docx
tmp=$(mktemp -d)
for f in md/*.md; do
  n=$(basename "$f" .md)
  pandoc "$f" -t plain -o "txt/$n.txt"
  node to-json.mjs "$f" > "json/$n.json"
  num=$(echo "$n" | cut -c1-2 | sed "s/^0//")
  if [ $((num % 2)) -eq 1 ]; then
    pandoc "$f" -o "$tmp/$n.docx" && soffice --headless --convert-to pdf --outdir "$tmp" "$tmp/$n.docx" >/dev/null 2>&1 && mv "$tmp/$n.pdf" "pdf/$n.pdf"
    cp "$tmp/$n.docx" "docx/$n.docx"
  else
    pandoc "$f" -s --metadata pagetitle="$n" -o "$tmp/$n.html" && node pdf-chromium.cjs "$tmp/$n.html" "pdf/$n.pdf"
    mkdir -p "$tmp/lo" && pandoc "$f" -o "$tmp/$n.docx" && soffice --headless --convert-to docx:"MS Word 2007 XML" --outdir "$tmp/lo" "$tmp/$n.docx" >/dev/null 2>&1 && mv "$tmp/lo/$n.docx" "docx/$n.docx"
  fi
done
# Edge cases: a password-protected .docx (msoffcrypto-tool) and an older Word 97-2003 .doc.
msoffcrypto-tool -e -p secret docx/03-clinic-scheduling.docx edge/password-protected.docx
soffice --headless --convert-to doc --outdir "$tmp" docx/05-insurance-claims.docx >/dev/null 2>&1 && mv "$tmp/05-insurance-claims.doc" edge/legacy-word-97.doc
rm -rf "$tmp"

#!/bin/sh
# Regenerates the test corpus from md/*.md: plain text (pandoc), JSON (to-json.mjs) and PDF, alternating between
# two producers so both kinds of PDF are covered: odd numbers via pandoc -> .docx -> LibreOffice, even numbers via
# pandoc -> HTML -> Chromium. Needs pandoc, soffice and Playwright's Chromium. PDFs carry creation dates, so they are
# not byte-reproducible; the committed files are the fixtures, and tests read them as they are.
set -eu
cd "$(dirname "$0")"
mkdir -p txt json pdf
tmp=$(mktemp -d)
for f in md/*.md; do
  n=$(basename "$f" .md)
  pandoc "$f" -t plain -o "txt/$n.txt"
  node to-json.mjs "$f" > "json/$n.json"
  num=$(echo "$n" | cut -c1-2 | sed "s/^0//")
  if [ $((num % 2)) -eq 1 ]; then
    pandoc "$f" -o "$tmp/$n.docx" && soffice --headless --convert-to pdf --outdir "$tmp" "$tmp/$n.docx" >/dev/null 2>&1 && mv "$tmp/$n.pdf" "pdf/$n.pdf"
  else
    pandoc "$f" -s --metadata pagetitle="$n" -o "$tmp/$n.html" && node pdf-chromium.cjs "$tmp/$n.html" "pdf/$n.pdf"
  fi
done
rm -rf "$tmp"

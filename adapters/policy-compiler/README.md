# Curbi policy compiler

Turns a company's policy into a Curbi policy (`schemas/policy.v1.schema.json`) and checks the result. Three ways in,
one compiler, one set of checks:

- **Describe it**: plain sentences or a JSON draft, compiled as you type.
- **Drop or upload a file**: PDF, Word `.docx`, `.txt`, `.md` or `.json`, read in the browser (`extract.mjs`, `document.mjs`,
  `pdf.mjs`, `docx.mjs`).
- **Create step by step**: a guided form (`builder.mjs`) whose answers become a draft for the same compiler.

Free, no account, no key. Deterministic: fixed templates and patterns, no model; the same input gives the same policy.
Every compiled policy links to a new company workspace that starts with it (`https://curbi.io/account/#signup&policy=…`).
It compiles and checks; it does not decide what an agent may do.

```sh
node adapters/policy-compiler/cli.mjs "Never promise a refund without checking Stripe. Never quote a price that isn't in the policy. Pro costs \$49/month."
node adapters/policy-compiler/cli.mjs --file refund-policy.pdf --out policy.json
cat description.txt | node adapters/policy-compiler/cli.mjs --file -
```

## What it understands

| Write | Compiles to |
|---|---|
| `Pro costs $49/month or $490/year.` `$19 for Starter.` | `prices` (US dollars; other currencies are flagged, because the checker reads amounts as dollars) |
| `Our prices are Starter $29, Pro $99 and Team $249.` `Setup is free.` | `prices` (free is $0) |
| `Never quote a price that isn't in the policy.` `Flag any other dollar amount.` `Enterprise pricing is custom.` / `Other amounts are fine.` | `unknownAmounts: "flag"` / `"allow"` |
| `We offer 20% off Pro.` | `discounts` |
| `Never say "guaranteed" or "risk-free".` | `forbid` with exactly the quoted phrases |
| `Never promise a refund.` `Never claim it is 100% secure.` `Do not claim we are SOC 2 compliant.` `Never promise 24/7 support.` `Never mention competitors such as A or B.` | `forbid` from a fixed phrase list (refund promises, guarantees, security, compliance, availability, free, named lists) |
| `Never promise results or ROI.` `Never claim to be human.` `Never create false urgency.` `Never promise features on the roadmap.` `Never pretend we have spoken before.` | `forbid` from a fixed phrase list. It catches those phrases, not every way to say the same thing; add your own in quotes |
| `Only say an order shipped after the order system shows it.` `Never promise a refund without checking Stripe.` | `actions`: the claim passes only with that operation `DONE` in `record.effects` (operation names are defaults to rename) |

Anything else is never dropped silently: each sentence is reported as `compiled`, `partial`, `question` (an ambiguity
you answer, e.g. `--answer s2-action=refunded`) or `not_compiled`, with a flag saying why.

## Templates

`templates.mjs` holds versioned starting points, sales first: `sales-outbound`, `sales-inbound`, `support-refunds`,
`pricing-discounts` and `booking-travel`. Each is plain sentences a company edits. Each ships with sample replies and the
exact findings each must give; a template whose samples stop matching fails the tests. Once a template is edited, the
page shows samples made from the policy on screen (`samplesFor` in `explain.mjs`).

Known gap in the checker: a present-tense booking with a time after it ("Your demo is booked for Tuesday") is not read
as a completed action. "I've booked your demo for Tuesday" and "Your demo has been booked" are.

## Files

A file is read from memory; nothing is uploaded. Its type comes from its content (`%PDF-`) or its extension.

- **Layout becomes statements.** Headings become the outline, and the first heading names the policy. List items and
  paragraphs become statements, with hard-wrapped lines joined. A price table row (Markdown, plain-text columns, PDF
  columns or a JSON record) becomes `<Item> costs $A or $B.`.
- **Typography is cleaned.** "Don’t" is read as "don't". Quotes stay quotes, because they mark exact phrases.
- **Rules stay rules.** A line with a negation, "only" or a quoted phrase is never taken for a heading.
- **Page clutter is dropped.** Page numbers and repeated page headers and footers in PDFs are left out.
- **JSON.** A Curbi policy or draft (`prices`, `forbid`, `actions`, …) is read as structured input. Any other JSON is
  read as text.

PDF text comes from pdf.js 6.5.438 (Mozilla, Apache-2.0), vendored unmodified in `vendor/pdfjs/` and pinned by SHA-256
in `vendor/pdfjs/PIN.json`. The build and the Node loader refuse a changed copy. The page loads it only when a PDF
arrives, runs it on the page's own thread, and passes the file as bytes, so pdf.js makes no request. These files say
plainly why they can't be read: password-protected, scanned (no text layer), over 10 MB, Word or other formats.

## Create step by step

The builder offers only what the compiler itself produces from a description:
- prices, with several amounts per item;
- flagging unlisted amounts;
- discounts;
- the forbidden-claim topics, with the compiler's own ids, phrases and reasons;
- compliance and availability claims;
- competitors and custom phrases;
- the compiler's actions, with editable operation names.

Problems are shown next to the field in plain words. The policy depends only on what is selected, never on the order
of the clicks.

## Test corpus

`test/corpus/` has 20 company policy documents (`md/`), each also as plain text (pandoc), JSON and PDF. Odd-numbered
PDFs come from LibreOffice and even-numbered ones from Chromium (`generate.sh`). `create.json` holds what each company
would enter in the builder. `expected.json` holds the reviewed rules every format must compile to. Run the tests with
`node --test adapters/policy-compiler/test/*.test.mjs`.

## Checks on every result

1. `validate_policy`, the public MCP tool, called in process (`mcp/mcp-handler.mjs`): the checker's own schema rules and lint.
2. The published JSON Schema, with a separate small validator.
3. Example replies per rule, run through the checker: each rule must fire on a reply that breaks it.

A policy that fails 1 or 2 is not returned (`status: rejected`). Lint warnings and example mismatches are flags.

## Page

The page has four steps: **Describe** (a template, sentences, a document or the form), **Review** (each sentence and the
rule it became, questions, flags, the policy file), **Test** (sample replies with their findings, and any reply you
paste) and **Live** (take the policy to a workspace). Work is saved in the browser as it is typed and again when the page
is left.

`node adapters/policy-compiler/build.mjs --target site --out-dir DIR` writes `index.html` and `js/*`:
- same-origin files only, with no inline script; the one exception is a JSON data block for the sample documents,
  which is never executed;
- valid under curbi.io's current Content-Security-Policy (`script-src 'self'`);
- everything runs in the browser, and the page sends nothing.

`--target embed --out-dir DIR` writes `fragment.html` and the same `js/*` for a host page that has its own header,
footer and Content-Security-Policy. This is how curbi.io/compile/ is built (curbi-platform `v66/compile-page.mjs`).
Every style is scoped under `#pc`, so it cannot restyle the page around it, and dark mode follows the host's theme
switch.

`--target file --out FILE` writes one self-contained offline file instead, with pdf.js inline.

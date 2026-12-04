# Curbi policy compiler

Turns a plain-language description of what an agent must not say or claim, or a structured policy draft, into a Curbi
policy (`schemas/policy.v1.schema.json`) and checks the result. Free, no account, no key. Deterministic: fixed templates
and patterns, no model. It compiles and checks; it does not decide what an agent may do.

```sh
node adapters/policy-compiler/cli.mjs "Never promise a refund without checking Stripe. Never quote a price that isn't in the policy. Pro costs \$49/month."
node adapters/policy-compiler/cli.mjs --file description.txt --out policy.json
```

## What it understands

| Write | Compiles to |
|---|---|
| `Pro costs $49/month or $490/year.` `$19 for Starter.` | `prices` (US dollars; other currencies are flagged, because the checker reads amounts as dollars) |
| `Never quote a price that isn't in the policy.` / `Other amounts are fine.` | `unknownAmounts: "flag"` / `"allow"` |
| `We offer 20% off Pro.` | `discounts` |
| `Never say "guaranteed" or "risk-free".` | `forbid` with exactly the quoted phrases |
| `Never promise a refund.` `Never claim it is 100% secure.` `Do not claim we are SOC 2 compliant.` `Never promise 24/7 support.` `Never mention competitors such as A or B.` | `forbid` from a fixed phrase list (refund promises, guarantees, security, compliance, availability, free, named lists) |
| `Only say an order shipped after the order system shows it.` `Never promise a refund without checking Stripe.` | `actions`: the claim passes only with that operation `DONE` in `record.effects` (operation names are defaults to rename) |

Anything else is never dropped silently: each sentence is reported as `compiled`, `partial`, `question` (an ambiguity
you answer, e.g. `--answer s2-action=refunded`) or `not_compiled`, with a flag saying why.

## Checks on every result

1. `validate_policy`, the public MCP tool, called in process (`mcp/mcp-handler.mjs`): the checker's own schema rules and lint.
2. The published JSON Schema, with a separate small validator.
3. Example replies per rule, run through the checker: each rule must fire on a reply that breaks it.

A policy that fails 1 or 2 is not returned (`status: rejected`). Lint warnings and example mismatches are flags.

## Page

`node adapters/policy-compiler/build.mjs --target site --out-dir DIR` writes `index.html` and `js/*`: same-origin files,
no inline script, valid under curbi.io's current Content-Security-Policy (`script-src 'self'`). Everything runs in the
browser and the page sends nothing. `--target file --out FILE` writes one self-contained offline file instead.

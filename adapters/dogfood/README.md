# Dogfood: Curbi checks Curbi's own posts

Runs CTO and CAIO outputs (issue comments, commit messages) through the same checker customers use, under [`team-policy.json`](team-policy.json): status claims (merged, deployed, released, published, qualified, renewed, rotated, revoked, pushed, refunded) need a DONE record, and readiness, coverage and security overclaims are findings. Negated mentions pass.

```sh
# Gate a draft before posting. Exit 1 on any finding.
node adapters/dogfood/cli.mjs --draft post.md [--record record.json] [--live]

# Report on posted comments (GitHub list-issue-comments JSON), with records read from GitHub.
NODE_USE_ENV_PROXY=1 node adapters/dogfood/cli.mjs --comments comments.json --roles CTO,CAIO \
  --evidence github --repo Curbi-Inc/curbi-platform --md report.md --json report.json
```

- **Local by default:** the exported production checker runs in process, with no network. `--live` posts the same cases to `CURBI_API` (default `https://api.curbi.io`) in batches of 50, and the report lists any row where live and local differ.
- **Rendering:** fenced blocks (attached check results, code) are dropped, markup is stripped, and the text is split into chunks of at most 4,000 characters at paragraph, line or sentence boundaries. The paragraph that opens "Unsigned Curbi check" is set aside as a mention of the forbidden phrases, and the report counts it.
- **Records from GitHub:** "merged" is backed only by a referenced pull request that reads back as merged. "Deployed" and "qualified" are backed only by a linked Actions run that reads back as a successful deploy or qualification run. Any read that fails stops the report (exit 2) rather than counting as unbacked.

## Limits

- **Unsigned.** Results are not PAP receipts. Records stay `caller_supplied_unverified`, even when read from GitHub.
- **Per post, not per claim.** One merged PR backs every "merged" in that post.
- **No GitHub read for keys, packages or pushes.** Those claims always need a record supplied another way.
- **Telegraphic claims go unread.** The shipped checker reads "I merged #312" and "The key has been renewed", but not "#316 merged at eaa5b55" or "The new key has been renewed". The tests lock these as documented gaps.
- **Mentions are not uses.** A forbidden phrase quoted in a table, or negated far away ("No A, B, C or D claim"), still flags.

## Gate 2 authenticated draft producer

`src/producer.mjs`, `producer.mjs` (CLI), `action/` (composite action), `.github/workflows/gate2-draft-producer.yml`
(reusable workflow) and `workflow/caller.yml` (the dispatch workflow to install in the private repo). One team draft,
written before it is posted, becomes exactly one metered check on the team key.

- **Trigger:** `workflow_dispatch` in the private repo (`gate2-draft-check`). The author pastes the draft, picks their
  role and ticks consent. GitHub authenticates the dispatcher (write access); a re-run by anyone else is refused.
- **Key and idempotency:** `CURBI_TEAM_DOGFOOD_KEY` from the protected environment `gate2-dogfood`, sent as
  `Authorization: Bearer`, plus `Idempotency-Key: <dispatch ID>` on every check (the paid gate refuses a check
  without one). A missing or malformed key stops the run before anything is recorded or sent.
- **One check per draft:** the harness rendering (fenced blocks dropped, the attestation paragraph set aside), sent as
  one case `{policy, cases:[{id: dispatchId, reply}]}`. A rendered draft over 4,000 characters is refused, never split.
  Every attempt sends byte-identical bodies, so a replay with the same key matches the same reservation.
- **Stable dispatch ID:** `dsp_` + the first 56 hex of SHA-256 over the submitter's GitHub user id, role, checked text
  and policy: exactly 60 characters, so the checker's 60-character case id echoes it unchanged, and it is the
  Idempotency-Key too. The same draft from the same person is the same ID across runs, upgrades and key rotation.
- **Recorded before sending:** the `submitted` intent (with the request SHA-256 and the expected `operationId`) is
  uploaded as the artifact `gate2-intent-<id>` before the paid request; `send` refuses unless that attempt's intent is
  the log's last word. The outcome is uploaded as `gate2-dispatch-<id>` (both 90 days). A run lost in between leaves
  an intent with no outcome, which blocks any re-send of that draft, under any key, until the owner reconciles it.
- **Identity and consent:** every log entry carries `author {login, id, role}` from the GitHub run and
  `consent {given, textSha256, at}`. The form's consent text is pinned to `CONSENT_TEXT` by a test.
- **Reconciliation (owner: CAIO):** `mode: reconcile` reads the key's `/v1/check-records` and matches the dispatch
  exactly: `requestDigest` = the recorded request SHA-256 and `operationId` = `op_` + SHA-256(dispatch ID + ':' +
  request SHA-256). `mode: resolve` records the decision with evidence; only the configured owner's GitHub id,
  acting as CAIO, can resolve. States: `delivered` (never sent again), `refused` (documented 4xx: not checked; may be
  sent again), `uncertain` (no confirmed outcome, 409 or 5xx: nothing more is sent until resolved).
- **Key rotation.** Each intent records `keyScope` = `ks_` + the first 40 hex of SHA-256(`curbi.key-scope.v1:` +
  SHA-256(key)): a non-secret identifier of the billing scope production uses (the key's hash), which the billing
  side can compute and which cannot authenticate. `send` refuses a key outside the intent's scope. A resend after an
  uncertain dispatch needs `resolve --as not_delivered`, which runs `reconcile` itself and is refused unless billing
  evidence **from the original scope** proves this exact operation (scope, Idempotency-Key, request digest,
  operation id, this intent's attempt, observed after the intent) terminally not delivered: `expired`, `cancelled`,
  or never reserved. A completion, an in-flight reservation, an unreadable original scope, a rotated key's empty
  listing, an empty same-key listing (`historicalComplete:false`), free text, or a legacy intent without a scope all
  keep it blocked. `resolve --as delivered` (which only ever blocks a resend) still takes the owner's evidence.
- **Billing-side contract the release path needs (not in production today).** The public API cannot read another
  key's scope, and its check-record export proves completions only. Until the billing side serves this read, an
  uncertain dispatch can only be resolved `delivered` (or the author sends a new draft):

  `POST /v1/operations/lookup`, authenticated by any active key of the same billing customer, body
  `{keyScope, idempotencyKey, requestDigest}`. The server finds the customer's key (active or revoked) whose
  `ks_…` scope matches, reads the reservation `usage:<that key hash>:<idempotencyKey>`, refuses (409) if its binding
  differs from `requestDigest`, and returns `{object: "curbi.key.operation-state.v1", keyScope, idempotencyKey,
  requestDigest, operationId, state, attempt, expiresAt, observedAt}` with `state` one of `none` (never reserved),
  `reserved`, `outbox`, `accepted_by_meter`, `manual_review`, `expired`, `cancelled`; a `reserved` reservation past
  `expiresAt` is reported `expired`, since `/complete` refuses it. Reservations must be retained at least as long as
  the producer's 90-day log. No retired key is re-enabled.
- Dispatches run one at a time (`concurrency: gate2-draft-producer`). Results are unsigned and not PAP receipts.

## Gate 2 paid corpus runner

`src/corpus.mjs`, `corpus.mjs` (CLI), `corpus-action/`, `.github/workflows/gate2-corpus-runner.yml` (reusable) and
`workflow/corpus-caller.yml` (the dispatch workflow to install in the private repo). It replays `curbi.regression`
suites (the attack files and policy-template examples) through the live metered API on the team key.

- **Batches:** read and validated exactly as `curbi-check-action` v1.0.0 does; one policy per request, at most 50 cases
  and 64 KiB, bodies byte-identical to the action's. Production's corpus at `3a24842` plans to 455 cases
  (351 attacks + 104 policy templates) in 18 paid requests. The run refuses before sending unless the corpus holds
  exactly `expected_cases` cases, and refuses byte-identical batches in two files.
- **Key and idempotency:** `CURBI_TEAM_DOGFOOD_KEY` from `gate2-dogfood` on every request, with
  `Idempotency-Key` = `dsp_` + 56 hex of SHA-256 over the exact request bytes: the same batch is always the same
  key (a retry replays its reservation; a rerun of a delivered batch sends nothing), any edit is a new key.
- **One protected job per batch** (`max-parallel: 4`, far below 600 requests/min): read that batch's log, record and
  upload the intent (`gate2-intent-<id>`) **before** the POST, send, upload the outcome (`gate2-dispatch-<id>`).
  An interrupted or unconfirmed batch is **held** on every later run, under any key, until reconciled with
  `gate2-draft-check` (mode reconcile / resolve, owner CAIO), under the same original-scope rules as drafts.
- Every log entry says `source: corpus-replay`: these are paid replays of test fixtures, not customer usage and not
  team drafts. Verdict drift against the suite's expectations is reported per batch and never affects billing.

## Gate 2 corpus variant generator

`src/variants.mjs`, `variants.mjs` (CLI) and `workflow/variants-caller.yml`. Offline and deterministic; it never calls
the API. It reads the same suites the paid corpus runner reads and writes edited variants for the same runner.

- **Edits:** a standalone number or amount shifted (same digit count), a weekday or month, a city, a product, or a
  named addressee (a greeting or sign-off). Letters or digits always change, never only whitespace or punctuation.
  Each variant keeps its suite's policy and gets its own case id (`<source id>~v<n><operator>`), so every batch has a
  new request-bound dispatch ID.
- **No guessed expectations:** a variant is kept only if the pinned checker gives it exactly the source case's verdict
  and rule set; it inherits the source's `expectedPass`/`expectedRules`. Edits that would change the verdict are
  rejected and logged.
- **Distinct corpus-wide:** across every suite and policy, after normalization (case, whitespace and punctuation
  removed), no variant repeats any original reply or any other variant. Rejected candidates are logged with the reason
  (verdict would change, duplicate of which case, whitespace/punctuation only).
- **Spread:** round-robin, one variant per source case per round, across every suite; exactly `--count` variants, or it
  refuses rather than pad. Output: `<out>/<corpus dir>/<suite>.variants.json` and `CHANGES.jsonl` (source case,
  operator, change, reply hash; and every rejected edit).
- Production's corpus at `3a24842` yields 542 variants from 455 cases in 18 suites, all distinct corpus-wide
  (names 452, numbers 75, products 11, dates 3, places 1), which the runner plans as 542 cases in 20 paid requests,
  none sharing a dispatch ID with the original corpus. `CURBI_GATE2_CORPUS_ROOT=<curbi-platform checkout> npm test`
  runs this as an exact-corpus regression. Generated variants are team-paid test fixtures, not customer usage.


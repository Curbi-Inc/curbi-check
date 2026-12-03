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
- Dispatches run one at a time (`concurrency: gate2-draft-producer`). Results are unsigned and not PAP receipts.

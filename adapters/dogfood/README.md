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
- **Key:** `CURBI_TEAM_DOGFOOD_KEY` from the protected environment `gate2-dogfood`, sent as `Authorization: Bearer`
  with every check. Without it nothing is sent, because an unmetered check would not count.
- **One check per draft:** the harness rendering (fenced blocks dropped, the attestation paragraph set aside), sent as a
  single-case batch `{policy, cases:[{id: dispatchId, reply}]}`. A rendered draft over 4,000 characters is refused,
  never split. The dispatch ID travels as the case `id` (the contract refuses unknown top-level fields) and must come
  back as `results[0].id`.
- **Stable dispatch ID:** `dsp_` + SHA-256 of the submitter's GitHub user id, role, checked text and policy. The same
  draft from the same person is the same ID across runs and producer upgrades.
- **Identity and consent:** every log entry carries `author {login, id, role}` from the GitHub run and
  `consent {given, textSha256, at}`. The form's consent text is pinned to `CONSENT_TEXT` by a test.
- **Reconciliation log:** append-only JSONL (`curbi.dogfood.gate2-dispatch.v1`), uploaded as the artifact
  `gate2-dispatch-<dispatchId>` (90 days) and read back before every dispatch. States: `delivered` (never sent again),
  `refused` (documented 4xx: the reply was not checked; may be sent again), `uncertain` (transport error, 5xx, or no
  verifiable single-case result; nothing more is sent until the owner resolves it). `mode: reconcile` lists the
  team key's `/v1/check-records` completed within 10 minutes of the submission as candidates; `mode: resolve` records
  the owner's decision with evidence. Owner: CAIO.
- Dispatches run one at a time (`concurrency: gate2-draft-producer`). Results are unsigned and not PAP receipts.


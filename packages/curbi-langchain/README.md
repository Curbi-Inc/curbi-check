# curbi-langchain

Curbi checks for LangChain agents. One line:

```python
from curbi_langchain import CurbiMiddleware

agent = create_agent(model, tools, middleware=[CurbiMiddleware(policy)])
```

`policy` is a Curbi policy (`prices`, `forbid`, `actions`). See https://curbi.io/developers/.

## What it does

| Hook | When | Cost | Record |
|---|---|---|---|
| `wrap_tool_call` (advisory) | before each state-changing tool call (names not starting with get/read/list/search/fetch/lookup/find/query/describe; override with `is_state_changing`) | $0: **local**, offline, no API call (`LocalChecker`) | none |
| `after_agent` (boundary) | once, on the final reply | metered when you pass `api_key` | exactly one boundary record |

**Curbi checks, it doesn't enforce.** Each check returns findings. What happens next is your rule, set in the
constructor:

- `on_fail="proceed"` (default) lets the reply through and keeps the finding in `.records`. Curbi ships no hard-deny
  default. `on_fail="raise"` raises `CurbiBlocked` with `.findings`, `.reply` and `.record`, so your code decides.
  A callable `on_fail(result, reply, record)` lets you retry, escalate or log.
- `on_tool_finding="proceed"` (default) runs the tool and keeps the finding in `.advisories`. Use `"skip"` or a
  callable to change that.
- **Fails closed.** A timeout, network error, HTTP error or malformed result raises `CurbiCheckError`; it never
  counts as a pass. To change that, pass `on_check_error=` explicitly.

Remove the middleware and the agent works exactly as before.

## What happened: the record

A claimed action ("Your demo is booked for Tuesday", "I've refunded your order") passes only when the matching
operation is `DONE` in the record you supply. Pass a function of the agent's state, so each run brings its own:

```python
CurbiMiddleware(policy, record=lambda state: {"effects": effects_for(state)})
# {"effects": [{"operation": "calendar.book", "status": "DONE"}]}
```

`effects_for` is yours: it reads your calendar, billing or order system. `curbi_verify` takes the same argument. Without
a record, every completed-action claim is reported as `action:unrecorded`.

## Local checker

Advisory checks run the pinned open-source Curbi checker (`curbi-check` `checker/check-api.js`, MIT) inside an
embedded V8 engine (`mini-racer`): the same code and the same regex engine as the hosted Check API, so verdicts
match by construction. The vendored files are pinned by SHA-256 in `_checker/PIN.json` and refuse to load if
changed. `tests/parity.json` holds the JS checker's exact output for 382 cases (attack corpus, policy templates,
corpus.v1 and Unicode-evasion cases); the Python path must reproduce every one.

```python
from curbi_langchain.local import LocalChecker
LocalChecker().check(policy, reply)   # no network, no key
```

## LangGraph: a human gate

```python
from curbi_langchain import curbi_verify

class State(MessagesState):
    curbi: dict          # the node writes its result here

graph.add_node("curbi_verify", curbi_verify(policy))
# compile with a checkpointer; on findings the graph pauses with interrupt():
# {"curbi_findings": [...], "reply": ..., "record": ..., "options": ["proceed", "retry", "escalate"]}
# Resume with Command(resume="proceed"); the human's choice is stored as state["curbi"]["decision"].
```

## The boundary record

`curbi.langchain.boundary-record.v1` binds the SHA-256 of the policy, the final reply and the result. It is
**unsigned**. This adapter creates a local boundary record for replay.
[Managed checks](https://curbi.io/pricing/) return a separate signed check receipt that you can verify offline.
It attests to the check result. A provider-confirmed PAP receipt requires separate evidence.
Use the [hosted workspace](https://curbi.io/account/) to access managed receipts.

Anyone can verify the local record offline by replaying the same check (for example `npx @curbi/cli check --policy P --reply R`)
and calling `verify_record(record, policy, reply, replayed_result)`. The replay must include the findings, pass
flag and `recordTrust` from the check. The verifier also checks the record fields and fixed unsigned metadata.
Replay cannot verify the `checked_at` timestamp. The record covers only the final reply.

## Agent skill

`SKILL.md` ships in the package (`importlib.resources.files("curbi_langchain") / "SKILL.md"`) and in this repo
at `packages/curbi-langchain/src/curbi_langchain/SKILL.md`. It tells agents when and how to call Curbi's `policy_check` MCP tool.

## Tests

`pip install -e ".[test]" && pytest`: offline tests with a fake Check API. Regenerate the parity
fixture with `node tests/build_parity.mjs <curbi-check checkout>`.

# curbi-openai-agents

A Curbi output guardrail for the [OpenAI Agents SDK](https://github.com/openai/openai-agents-python). It checks the
agent's final reply against your policy and returns a Curbi verdict. One line:

```python
from agents import Agent, Runner
from curbi_openai_agents import curbi_guardrail, curbi_verdicts

agent = Agent(name="support", instructions="...", output_guardrails=[curbi_guardrail(policy)])
result = await Runner.run(agent, "Can I get a refund?")
for v in curbi_verdicts(result):
    print(v["pass"], [f["rule"] for f in v["findings"]])
```

`policy` is a Curbi policy (`prices`, `forbid`, `actions`). See https://curbi.io/developers/.

## Curbi checks, it doesn't enforce

The guardrail returns a `GuardrailFunctionOutput` whose `output_info` is the Curbi verdict:

```python
{"object": "curbi.verdict.v1", "pass": False,
 "findings": [{"rule": "action:unrecorded", "text": "I've refunded", "why": "...", "span": [0, 13]}],
 "record_trust": "caller_supplied_unverified", "checker": "check_api", "agent": "support",
 "reply": "...", "record": {...unsigned boundary record...}, "tripwire_triggered": False}
```

Whether a finding stops the run is your rule, set in one argument:

| `on_fail=` | What happens on a finding |
|---|---|
| `"proceed"` (default) | `tripwire_triggered=False`. The reply goes out. The verdict is in `result.output_guardrail_results` (read it with `curbi_verdicts(result)`) and in `guardrail.records`. Curbi ships no hard-deny default. |
| `"trip"` | You chose the SDK tripwire: `Runner.run` raises `OutputGuardrailTripwireTriggered`; the verdict is at `exc.guardrail_result.output.output_info`. |
| `callable(verdict) -> bool` | Your own rule, e.g. trip on price findings only, escalate, or log. `True` trips. |

A clean reply never trips. **Fails closed:** a timeout, network error, HTTP error or malformed result raises
`CurbiCheckError` out of `Runner.run`; it never counts as a pass. The same holds for any checker, built-in or
custom: one that returns `None` or a result without a boolean `pass` and a `findings` list raises `CurbiCheckError`,
whatever `on_fail` is. To change that, pass `on_check_error=` (return a verdict dict to use, or `None` to skip the
check for that run explicitly; anything else raises).

## What happened: the record

A claimed action ("I've refunded your order") passes only when the matching operation is `DONE` in the record you
supply. Pass a dict, or a function of the run context (sync or async), so the record comes from your own systems:

```python
curbi_guardrail(policy, record=lambda ctx, agent: {"effects": ctx.context.effects})
```

Without a record, every completed-action claim is reported as `action:unrecorded`.

## Live Check API or local checker

| `checker=` | Where | Cost |
|---|---|---|
| `"api"` (default) | hosted Check API, `POST https://api.curbi.io/v1/check` | metered with `api_key=`; public rate-limited tier without one ($0) |
| `"local"` | `LocalChecker`: the pinned open-source checker (`curbi-check` `checker/check-api.js`, MIT) in embedded V8 (`mini-racer`, ISC) | no network, no key, $0 |

The vendored checker is pinned by SHA-256 in `_checker/PIN.json` and refuses to load if changed.
`tests/parity.json` holds the JS checker's exact output for 201 cases; the Python path must reproduce every one.

Structured outputs (`output_type=` a Pydantic model or dataclass) are checked as canonical JSON, so every field is
checked. `Runner.run` is what the tests cover; streamed runs are not tested yet.

## The boundary record

`curbi.openai_agents.boundary-record.v1` binds the SHA-256 of the policy, the final reply and the result. It is
**unsigned**. This adapter creates a local boundary record for replay.
[Managed checks](https://curbi.io/pricing/) return a separate signed check receipt that you can verify offline.
It attests to the check result. A provider-confirmed PAP receipt requires separate evidence.
Use the [hosted workspace](https://curbi.io/account/) to access managed receipts.

Verify the local record offline by replaying the same check and calling
`verify_record(record, policy, reply, replayed_result)` with the replayed CheckResult. It returns `True` only when the
record has exactly the boundary-record fields, `object`, `signed: false` and `scope` are the fixed values, the hashes
bind this policy and reply, and the stored `pass`, `findings`, `record_trust` and `result_sha256` equal the replay.
Any altered, added or missing field returns `False`. `checked_at` is the one field a replay cannot confirm.

## Tests

`pip install -e ".[test]" && pytest`: offline, driving a real `Runner.run` with a scripted model and a fake Check
API. `CURBI_LIVE=1 pytest` adds two tests against the hosted Check API, including live/local agreement.

## Release

Released through `publish-python.yml` (project choice `curbi-openai-agents`) with PyPI trusted publishing, the same
way as the other Python packages in `packages/PUBLISHING.md`: tuple `Curbi-Inc` / `curbi-check` /
`publish-python.yml` / environment `pypi`. Add its pending publisher only after the previous project's first upload
has converted, then dispatch selecting `curbi-openai-agents`.

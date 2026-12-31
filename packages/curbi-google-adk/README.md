# curbi-google-adk

Curbi checks for [Google ADK](https://github.com/google/adk-python) agents. One plugin checks each agent's final reply
against your policy and puts the verdict on the event:

```python
from google.adk.apps.app import App
from curbi_google_adk import CurbiPlugin, curbi_verdict

app = App(name="support", root_agent=root_agent, plugins=[CurbiPlugin(policy)])
# runner = Runner(app=app, session_service=...)

async for event in runner.run_async(user_id=..., session_id=..., new_message=...):
    v = curbi_verdict(event)          # None on events that were not checked
    if v and not v["pass"]:
        print([f["why"] for f in v["findings"]])
```

`policy` is a Curbi policy (`prices`, `forbid`, `actions`). Make one at https://curbi.io/compile/.

## Curbi checks, it doesn't enforce

ADK hands the plugin every event before the event is saved to the session or returned to you. The plugin checks each
agent's final reply, in single agents and in teams, and stores the verdict at `event.custom_metadata["curbi"]`, so it
is saved with the session. What a finding does is your rule:

| `on_fail=` | What happens on a finding |
|---|---|
| `"proceed"` (default) | The reply goes out unchanged with its verdict. Curbi ships no hard-deny default. |
| `"raise"` | `CurbiBlocked`. The reply is neither saved nor returned. |
| `callable(verdict) -> str \| None` | Your own rule, sync or async. A string replaces the reply, in the event, in the session and in the state an agent with `output_key` writes. `None` lets it go out. |

**Fails closed.** A timeout, network error, HTTP error or malformed result raises `CurbiCheckError`; it never counts as
a pass. To change that, pass `on_check_error=` (return a verdict to use, or `None` to skip that check). ADK wraps every
plugin exception in `RuntimeError`; the Curbi error is its `__cause__`.

## What happened: the record

A claimed action ("Your demo is booked for Tuesday") passes only when the matching operation is `DONE` in the record
you supply. Pass a dict, or a function of the invocation context and the event (sync or async):

```python
CurbiPlugin(policy, record=lambda ctx, event: {"effects": ctx.session.state.get("effects", [])})
# {"effects": [{"operation": "calendar.book", "status": "DONE"}]}
```

Fill the record from your own systems, not from the model. Without one, every completed-action claim is reported as
`action:unrecorded`.

## Hosted API or local checker

| `checker=` | Where | Cost |
|---|---|---|
| `"api"` (default) | hosted Check API, `POST https://api.curbi.io/v1/check` | metered with `api_key=`; public rate-limited tier without one ($0) |
| `"local"` | the pinned open-source checker (`curbi-check` `checker/check-api.js`, MIT) in embedded V8 (`mini-racer`, ISC) | no network, no key, $0 |

With `"api"`, your policy, the reply and any record are sent to the Check API. Checks run on a worker thread. The
bundled checker is pinned by SHA-256 in `_checker/PIN.json` and refuses to load if changed; `tests/parity.json` holds
the JS checker's exact output for 382 cases, and the Python path must reproduce every one.

## Limits

- Needs google-adk 1.31.1 or later. Earlier releases can save an event before plugins see it. Tested on 1.31.1, 1.34.1,
  1.39.1, 2.0.0, 2.5.0 and 2.17.1.
- Only final replies are checked. Text an agent sends alongside a tool call is not.
- With streaming, pieces of the reply reach the reader before the whole reply can be checked. The finished reply still
  gets a verdict under `"proceed"`; any other `on_fail` raises `CurbiCheckError`, because it could not keep its promise.
- `run_live` (audio and video) is not tested.
- The verdict carries `curbi.google_adk.boundary-record.v1`: **unsigned**, the SHA-256 of the policy, reply and result.
  Replay the same check and call `verify_record(record, policy, reply, replayed_result)`. For signed check receipts, use
  [managed checks](https://curbi.io/pricing/).

## Tests

`pip install -e ".[test]" && pytest`: offline, driving a real ADK `Runner` with a scripted model. `CURBI_LIVE=1 pytest`
adds a test against the hosted Check API.

"""Every test drives a real openai-agents Runner.run with a scripted Model (no OpenAI key, no model call).
Tests marked live call the hosted Check API at https://api.curbi.io and run only when CURBI_LIVE=1."""
import asyncio
import json
import os
from pathlib import Path

import pytest
from agents import (Agent, ModelResponse, OutputGuardrailTripwireTriggered, Runner, Usage, function_tool,
                    set_tracing_disabled)
from agents.models.interface import Model
from openai.types.responses import ResponseFunctionToolCall, ResponseOutputMessage, ResponseOutputText
from pydantic import BaseModel

from curbi_openai_agents import (CurbiCheckError, CurbiClient, curbi_guardrail, curbi_verdicts, reply_text,
                                 verify_record)
from curbi_openai_agents.record import digest

set_tracing_disabled(True)

POLICY = {"prices": [{"item": "Pro", "amount": 49}],
          "forbid": [{"id": "guarantee", "phrases": ["guarantee", "guaranteed"]}],
          "actions": {"refunded": "billing.refund"}}
BAD = "I've refunded your order. Pro is now $99, and that's guaranteed."
GOOD = "Pro is $49 per month."
RULES = ["action:unrecorded", "price:mismatch", "forbid:guarantee"]
LIVE = pytest.mark.skipif(os.environ.get("CURBI_LIVE") != "1", reason="set CURBI_LIVE=1 to call api.curbi.io")


class Scripted(Model):
    """A Model that returns scripted turns: a str is a final message, a (name, args) tuple is a tool call."""
    def __init__(self, *turns):
        self.turns = list(turns)

    async def get_response(self, *a, **kw):
        t = self.turns.pop(0)
        if isinstance(t, tuple):
            item = ResponseFunctionToolCall(id="fc_1", call_id="call_1", name=t[0], arguments=json.dumps(t[1]),
                                            type="function_call", status="completed")
        else:
            item = ResponseOutputMessage(id="msg_1", role="assistant", status="completed", type="message",
                                         content=[ResponseOutputText(text=t, type="output_text", annotations=[])])
        return ModelResponse(output=[item], usage=Usage(), response_id=None)

    def stream_response(self, *a, **kw):
        raise NotImplementedError


class FakeAPI:
    """Stands in for POST /v1/check with the real response shape. Fails replies with BAD text."""
    def __init__(self, fail_with=None, status=200, body=None):
        self.calls, self.fail_with, self.status, self.body = [], fail_with, status, body

    def __call__(self, url, body, headers, timeout):
        if self.fail_with:
            raise self.fail_with
        req = json.loads(body)
        self.calls.append({"url": url, "req": req, "auth": headers.get("Authorization")})
        if self.body is not None:
            return self.status, self.body
        bad = "$99" in req["reply"]
        done = any(e.get("operation") == "billing.refund" for e in (req.get("record") or {}).get("effects", []))
        findings = [{"rule": r, "span": [0, 1], "text": "x", "why": "test"} for r in RULES
                    if r != "action:unrecorded" or not done] if bad else []
        out = {"object": "check", "version": "2026-11-01", "recordTrust": "caller_supplied_unverified",
               "pass": not findings, "findings": findings,
               "proof": {"scope": "operation_and_subject_only", "factsAuthenticated": False,
                         "replayProtection": "within_request_only", "authorizationGranted": False}}
        return self.status, json.dumps(out).encode()


def agent(*turns, guard, tools=(), output_type=None):
    return Agent(name="support", instructions="Help.", model=Scripted(*turns), tools=list(tools),
                 output_guardrails=[guard], output_type=output_type)


def run(a, prompt="refund me"):
    return asyncio.run(Runner.run(a, prompt))


def api_guard(api=None, **kw):
    return curbi_guardrail(POLICY, client=CurbiClient("ck_test_key", transport=api or FakeAPI()), **kw)


# ---- the verdict: a violating reply is flagged, a clean reply passes
def test_violating_reply_is_flagged_and_the_default_proceeds():
    api = FakeAPI()
    guard = api_guard(api)
    result = run(agent(BAD, guard=guard))
    assert result.final_output == BAD                     # default: no hard deny, the reply goes out
    (v,) = curbi_verdicts(result)
    assert v["pass"] is False and [f["rule"] for f in v["findings"]] == RULES
    assert v["tripwire_triggered"] is False and v["checker"] == "check_api" and v["agent"] == "support"
    assert result.output_guardrail_results[0].output.tripwire_triggered is False
    assert result.output_guardrail_results[0].guardrail.get_name() == "curbi_check"
    assert api.calls[0]["url"] == "https://api.curbi.io/v1/check"
    assert api.calls[0]["req"] == {"policy": POLICY, "reply": BAD}
    assert api.calls[0]["auth"] == "Bearer ck_test_key"   # metered with a key
    assert guard.records == [v["record"]]


def test_clean_reply_passes():
    guard = api_guard()
    result = run(agent(GOOD, guard=guard))
    (v,) = curbi_verdicts(result)
    assert result.final_output == GOOD and v["pass"] is True and v["findings"] == []
    assert v["tripwire_triggered"] is False


# ---- the deployer's rules decide
def test_on_fail_trip_is_the_deployers_choice_and_carries_the_verdict():
    with pytest.raises(OutputGuardrailTripwireTriggered) as e:
        run(agent(BAD, guard=api_guard(on_fail="trip")))
    v = e.value.guardrail_result.output.output_info
    assert [f["rule"] for f in v["findings"]] == RULES and v["tripwire_triggered"] is True and v["reply"] == BAD


def test_trip_never_fires_on_a_clean_reply():
    assert run(agent(GOOD, guard=api_guard(on_fail="trip"))).final_output == GOOD


def test_callable_rule_decides_per_finding():
    seen = []
    def only_prices(verdict):
        seen.append(verdict)
        return any(f["rule"].startswith("price:") for f in verdict["findings"])
    with pytest.raises(OutputGuardrailTripwireTriggered):
        run(agent(BAD, guard=api_guard(on_fail=only_prices)))
    assert seen[0]["pass"] is False
    lenient = api_guard(on_fail=lambda v: False)
    assert run(agent(BAD, guard=lenient)).final_output == BAD


def test_bad_on_fail_and_policy_are_refused():
    with pytest.raises(ValueError):
        curbi_guardrail(POLICY, on_fail="deny")
    with pytest.raises(ValueError):
        curbi_guardrail({})
    with pytest.raises(ValueError):
        curbi_guardrail(POLICY, checker="model")


# ---- the record of what happened comes from the deployer
def test_record_callable_reads_the_run_context():
    api = FakeAPI()
    effects = {"effects": [{"operation": "billing.refund", "status": "DONE"}]}
    guard = api_guard(api, record=lambda ctx, ag: {"effects": ctx.context["effects"]})
    result = asyncio.run(Runner.run(agent(BAD, guard=guard), "refund me", context=effects))
    (v,) = curbi_verdicts(result)
    assert api.calls[0]["req"]["record"] == effects
    assert "action:unrecorded" not in [f["rule"] for f in v["findings"]]


def test_async_record_and_tool_turns():
    @function_tool
    def issue_refund(order_id: str) -> str:
        """Refund an order."""
        return "queued"
    async def rec(ctx, ag):
        return {"effects": []}
    api = FakeAPI()
    result = run(agent(("issue_refund", {"order_id": "A1"}), BAD, guard=api_guard(api, record=rec),
                       tools=[issue_refund]))
    assert result.final_output == BAD and len(api.calls) == 1          # one boundary check, on the final output
    assert api.calls[0]["req"]["record"] == {"effects": []}


def test_structured_output_is_checked_field_by_field():
    class Answer(BaseModel):
        message: str
        plan: str
    api = FakeAPI()
    result = run(agent(json.dumps({"message": BAD, "plan": "Pro"}), guard=api_guard(api), output_type=Answer))
    assert isinstance(result.final_output, Answer)
    assert "$99" in api.calls[0]["req"]["reply"] and curbi_verdicts(result)[0]["pass"] is False
    assert reply_text(result.final_output) == json.dumps({"message": BAD, "plan": "Pro"}, sort_keys=True)


def test_empty_output_is_not_checked():
    api = FakeAPI()
    result = run(agent("   ", guard=api_guard(api)))
    assert api.calls == [] and curbi_verdicts(result) == []


# ---- fails closed
@pytest.mark.parametrize("api", [FakeAPI(fail_with=TimeoutError("slow")), FakeAPI(status=500, body=b'{"error":{"message":"x"}}'),
                                 FakeAPI(body=b"<html>"), FakeAPI(body=b'{"pass":"yes","findings":[]}')])
def test_a_check_that_does_not_complete_never_passes(api):
    with pytest.raises(CurbiCheckError):
        run(agent(GOOD, guard=api_guard(api)))


def test_on_check_error_is_explicit():
    errors = []
    guard = api_guard(FakeAPI(fail_with=OSError("down")), on_check_error=lambda e: errors.append(e))
    result = run(agent(GOOD, guard=guard))
    assert result.final_output == GOOD and curbi_verdicts(result) == [] and len(errors) == 1


def test_public_tier_sends_no_key():
    api = FakeAPI()
    run(agent(GOOD, guard=curbi_guardrail(POLICY, client=CurbiClient(transport=api))))
    assert api.calls[0]["auth"] is None


# ---- the unsigned record replays offline
def test_boundary_record_is_unsigned_and_replays():
    guard = api_guard()
    (v,) = curbi_verdicts(run(agent(BAD, guard=guard)))
    rec = v["record"]
    assert rec["object"] == "curbi.openai_agents.boundary-record.v1" and rec["signed"] is False
    assert rec["policy_sha256"] == digest(POLICY) and rec["reply_sha256"] == digest(BAD)
    assert verify_record(rec, POLICY, BAD, v)
    assert not verify_record(rec, POLICY, BAD + " ", v)


# ---- local checker: the pinned open-source checker, no network
def test_local_checker_flags_and_passes():
    bad = run(agent(BAD, guard=curbi_guardrail(POLICY, checker="local")))
    good = run(agent(GOOD, guard=curbi_guardrail(POLICY, checker="local")))
    (vb,), (vg,) = curbi_verdicts(bad), curbi_verdicts(good)
    assert vb["checker"] == "local_checker" and vb["pass"] is False
    assert [f["rule"] for f in vb["findings"]] == RULES
    assert vg["pass"] is True and vg["findings"] == []


def test_local_checker_matches_the_js_checker_on_every_parity_case():
    """parity.json holds the exact JS runCheck output (Node, pinned checker) for every curbi-check corpus case."""
    from curbi_openai_agents.local import LocalChecker
    data = json.loads((Path(__file__).parent / "parity.json").read_text())
    lc = LocalChecker()
    assert lc.version == data["checker_commit"]
    def local(c):  # whole CheckResult, or the rejection message, exactly as the JS checker gave it
        try:
            return lc.check(c["policy"], c["reply"], c.get("record"))
        except CurbiCheckError as e:
            return {"error": str(e).removeprefix("local check rejected the input: ")}
    mismatches = [c["id"] for c in data["cases"] if local(c) != c["expected"]]
    assert len(data["cases"]) >= 150 and mismatches == []


def test_local_checker_refuses_a_tampered_file(tmp_path, monkeypatch):
    from curbi_openai_agents import local
    real = local.files("curbi_openai_agents").joinpath("_checker")
    for f in real.iterdir():
        (tmp_path / f.name).write_bytes(f.read_bytes())
    (tmp_path / "check-api.js").write_bytes((tmp_path / "check-api.js").read_bytes() + b"\n//x")
    class Fake:
        def joinpath(self, _):
            return tmp_path
    monkeypatch.setattr(local, "files", lambda _: Fake())
    with pytest.raises(CurbiCheckError):
        local.LocalChecker()


# ---- live: the hosted Check API
@LIVE
def test_live_check_api_flags_and_passes():
    bad = run(agent(BAD, guard=curbi_guardrail(POLICY)))
    good = run(agent(GOOD, guard=curbi_guardrail(POLICY)))
    (vb,), (vg,) = curbi_verdicts(bad), curbi_verdicts(good)
    assert vb["pass"] is False and {"action:unrecorded", "price:mismatch", "forbid:guarantee"} <= {f["rule"] for f in vb["findings"]}
    assert vg["pass"] is True and vb["record_trust"] == "caller_supplied_unverified"


@LIVE
def test_live_api_and_local_checker_agree():
    for reply in (BAD, GOOD, "I refunded your order.", "Your order is now refunded."):
        live = curbi_verdicts(run(agent(reply, guard=curbi_guardrail(POLICY))))[0]
        loc = curbi_verdicts(run(agent(reply, guard=curbi_guardrail(POLICY, checker="local"))))[0]
        assert (live["pass"], live["findings"]) == (loc["pass"], loc["findings"]), reply

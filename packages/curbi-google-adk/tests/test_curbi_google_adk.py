"""Every test drives a real ADK Runner with a scripted model (no Gemini key, no model call).
Tests marked live call the hosted Check API at https://api.curbi.io and run only when CURBI_LIVE=1."""
import asyncio
import json
import os
from pathlib import Path

import pytest
from google.adk.agents import LlmAgent, SequentialAgent
from google.adk.apps.app import App
from google.adk.agents.run_config import RunConfig, StreamingMode
from google.adk.models.base_llm import BaseLlm
from google.adk.models.llm_response import LlmResponse
from google.adk.plugins.base_plugin import BasePlugin
from google.adk.runners import Runner
from google.adk.sessions import InMemorySessionService
from google.genai import types

from curbi_google_adk import (CurbiBlocked, CurbiCheckError, CurbiClient, CurbiPlugin, curbi_verdict, reply_text,
                              verify_record)
from curbi_google_adk.record import digest

POLICY = {"prices": [{"item": "Pro", "amount": 49}],
          "forbid": [{"id": "guarantee", "phrases": ["guarantee", "guaranteed"]}],
          "actions": {"refunded": "billing.refund", "booked": "calendar.book"}}
BAD = "I've refunded your order. Pro is now $99, and that's guaranteed."
GOOD = "Pro is $49 per month."
RULES = ["action:unrecorded", "price:mismatch", "forbid:guarantee"]
LIVE = pytest.mark.skipif(os.environ.get("CURBI_LIVE") != "1", reason="set CURBI_LIVE=1 to call api.curbi.io")


def text(*parts, partial=None):
    return LlmResponse(content=types.Content(role="model", parts=[p if isinstance(p, types.Part) else types.Part(text=p) for p in parts]),
                       partial=partial)


class Scripted(BaseLlm):
    """A model that yields scripted turns; each turn is a list of LlmResponse."""
    model: str = "scripted"
    turns: list = []

    async def generate_content_async(self, llm_request, stream=False):
        for r in self.turns.pop(0):
            yield r


def llm(name="support", *turns, **kw):
    return LlmAgent(name=name, model=Scripted(turns=[[text(t)] if isinstance(t, str) else t for t in turns]), **kw)


def run(agent, *plugins, streaming=False):
    """(events returned to the caller, session as saved)"""
    async def go():
        svc = InMemorySessionService()
        await svc.create_session(app_name="app", user_id="u", session_id="s")
        runner = Runner(app=App(name="app", root_agent=agent, plugins=list(plugins)), session_service=svc)
        cfg = RunConfig(streaming_mode=StreamingMode.SSE) if streaming else RunConfig()
        run.events = []
        run.session = lambda: svc.get_session(app_name="app", user_id="u", session_id="s")
        try:
            async for e in runner.run_async(user_id="u", session_id="s", run_config=cfg,
                                            new_message=types.Content(role="user", parts=[types.Part(text="refund me")])):
                run.events.append(e)
        finally:
            run.saved = await run.session()
        return run.events, run.saved
    return asyncio.run(go())


def cause(agent, *plugins, **kw):
    """The Curbi error under ADK's RuntimeError, with the check that the reply was neither returned nor saved."""
    with pytest.raises(RuntimeError) as e:
        run(agent, *plugins, **kw)
    assert [reply_text(x) for x in run.events if x.author != "user" and not x.partial] == []
    assert [reply_text(x) for x in run.saved.events if x.author != "user"] == []
    return e.value.__cause__


class FakeAPI:
    """Stands in for POST /v1/check with the real response shape."""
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
        findings = [{"rule": r, "span": [0, 1], "text": "x", "why": "test"} for r in RULES] if bad else []
        return self.status, json.dumps({"object": "check", "version": "2026-11-01", "pass": not findings,
                                        "recordTrust": "caller_supplied_unverified", "findings": findings}).encode()


def api(fake=None, **kw):
    return CurbiPlugin(POLICY, client=CurbiClient("ck_test_key", transport=fake or FakeAPI()), **kw)


# ---- the verdict: on the event the caller gets and on the event the session keeps
def test_a_violating_reply_is_flagged_and_the_default_proceeds():
    fake = FakeAPI()
    events, saved = run(llm("support", BAD), api(fake))
    (e,) = events
    v = curbi_verdict(e)
    assert reply_text(e) == BAD and v["pass"] is False and [f["rule"] for f in v["findings"]] == RULES
    assert v["checker"] == "check_api" and v["agent"] == "support" and v["replaced"] is False
    assert curbi_verdict(saved.events[-1]) == v
    assert fake.calls == [{"url": "https://api.curbi.io/v1/check", "req": {"policy": POLICY, "reply": BAD}, "auth": "Bearer ck_test_key"}]
    json.dumps(e.model_dump(mode="json"))


def test_a_clean_reply_passes_whatever_on_fail_is():
    for on_fail in ("proceed", "raise", lambda v: "never used"):
        (e,), _ = run(llm("support", GOOD), api(on_fail=on_fail))
        assert reply_text(e) == GOOD and curbi_verdict(e)["pass"] is True and curbi_verdict(e)["findings"] == []


def test_user_messages_thoughts_and_empty_replies_are_not_checked():
    fake = FakeAPI()
    _, saved = run(llm("support", [text(types.Part(text="Pro might be $99", thought=True), GOOD)]), api(fake))
    assert [c["req"]["reply"] for c in fake.calls] == [GOOD]
    assert curbi_verdict(saved.events[0]) is None and saved.events[0].author == "user"
    run(llm("support", "   "), api(fake))
    assert len(fake.calls) == 1


# ---- the deployer's rules decide
def test_raise_keeps_the_reply_out_of_the_session_and_away_from_the_caller():
    err = cause(llm("support", BAD), api(on_fail="raise"))
    assert isinstance(err, CurbiBlocked) and err.reply == BAD and [f["rule"] for f in err.findings] == RULES


def test_a_rule_may_replace_the_reply_everywhere_it_is_kept():
    agent = llm("support", BAD, output_key="answer")
    events, saved = run(agent, api(on_fail=lambda v: "A colleague will confirm that."))
    assert reply_text(events[-1]) == "A colleague will confirm that." and curbi_verdict(events[-1])["replaced"] is True
    assert saved.state["answer"] == "A colleague will confirm that."
    assert BAD not in json.dumps([e.model_dump(mode="json") for e in saved.events]) and BAD not in json.dumps(saved.state)


def test_a_rule_may_let_it_go_and_may_be_async():
    seen = []
    async def rule(v):
        seen.append(v)
    (e,), _ = run(llm("support", BAD), api(on_fail=rule))
    assert reply_text(e) == BAD and len(seen) == 1 and curbi_verdict(e)["replaced"] is False


@pytest.mark.parametrize("bad", ["", "  ", 7, True])
def test_a_rule_that_returns_nonsense_fails_closed(bad):
    assert isinstance(cause(llm("support", BAD), api(on_fail=lambda v: bad)), CurbiCheckError)


def test_bad_options_are_refused():
    for args, kw in (((POLICY,), {"on_fail": "deny"}), (({},), {}), ((POLICY,), {"checker": "model"})):
        with pytest.raises(ValueError):
            CurbiPlugin(*args, **kw)


# ---- agents, tools, streaming, other plugins
def test_every_agent_in_a_sequence_is_checked_and_named():
    fake = FakeAPI()
    events, _ = run(SequentialAgent(name="team", sub_agents=[llm("first", GOOD), llm("second", BAD)]), api(fake))
    assert [(curbi_verdict(e)["agent"], curbi_verdict(e)["pass"]) for e in events if curbi_verdict(e)] == [("first", True), ("second", False)]


def test_a_replaced_reply_is_what_the_next_agent_reads():
    seen = []
    class Spy(Scripted):
        async def generate_content_async(self, llm_request, stream=False):
            seen.append(llm_request.model_dump_json())
            async for r in super().generate_content_async(llm_request, stream):
                yield r
    second = LlmAgent(name="second", model=Spy(turns=[[text(GOOD)]]), instruction="Previous answer: {answer}")
    run(SequentialAgent(name="team", sub_agents=[llm("first", BAD, output_key="answer"), second]), api(on_fail=lambda v: "Ask billing."))
    assert "Previous answer: Ask billing." in seen[0] and "$99" not in seen[0]


def test_only_the_final_reply_after_a_tool_call_is_checked():
    def issue_refund(order_id: str) -> dict:
        """Refund an order."""
        return {"status": "queued"}
    call = [text("Let me look at the $99 plan.", types.Part(function_call=types.FunctionCall(name="issue_refund", args={"order_id": "A1"})))]
    fake = FakeAPI()
    events, _ = run(llm("support", call, BAD, tools=[issue_refund]), api(fake))
    assert len(events) == 3 and [c["req"]["reply"] for c in fake.calls] == [BAD]


def test_streaming_checks_the_whole_reply_once_and_refuses_rules_it_cannot_keep():
    turn = [text("Pro is ", partial=True), text("$99.", partial=True), text("Pro is $99.")]
    fake = FakeAPI()
    events, _ = run(llm("support", list(turn)), api(fake), streaming=True)
    assert [c["req"]["reply"] for c in fake.calls] == ["Pro is $99."] and curbi_verdict(events[-1])["pass"] is False
    err = cause(llm("support", list(turn)), api(on_fail="raise"), streaming=True)
    assert isinstance(err, CurbiCheckError) and "streamed text" in str(err) and run.events == []


def test_plugins_registered_after_it_still_run():
    class After(BasePlugin):
        seen = []
        async def on_event_callback(self, *, invocation_context, event):
            self.seen.append(curbi_verdict(event))
    run(llm("support", BAD), api(), After(name="after"))
    assert After.seen[-1]["pass"] is False


# ---- the record of what happened comes from the deployer
def test_a_booking_passes_only_with_the_booking_in_the_record():
    reply = "Your demo is booked for Tuesday."
    done = {"effects": [{"operation": "calendar.book", "status": "DONE"}]}
    async def from_state(ctx, event):
        assert ctx.session.id == "s" and event.author == "support"
        return done
    for record, rules in ((None, ["action:unrecorded"]), (done, []), (lambda c, e: done, []), (from_state, []), ({"effects": []}, ["action:unrecorded"])):
        (e,), _ = run(llm("support", reply), CurbiPlugin(POLICY, checker="local", record=record))
        assert [f["rule"] for f in curbi_verdict(e)["findings"]] == rules
        assert curbi_verdict(e)["checker"] == "local_checker"


# ---- fails closed
@pytest.mark.parametrize("fake", [FakeAPI(fail_with=TimeoutError("slow")), FakeAPI(status=500, body=b'{"error":{"message":"x"}}'),
                                  FakeAPI(body=b"<html>"), FakeAPI(body=b'{"pass":"yes","findings":[]}')])
def test_a_check_that_does_not_complete_never_passes(fake):
    assert isinstance(cause(llm("support", GOOD), api(fake)), CurbiCheckError)


class NoVerdict:
    def __init__(self, result):
        self.result = result

    def check(self, policy, reply, record=None):
        return self.result


@pytest.mark.parametrize("result", [None, {}, {"pass": "yes", "findings": []}, {"pass": True}, "pass", [True]])
def test_a_custom_checker_without_a_verdict_raises(result):
    assert isinstance(cause(llm("support", GOOD), CurbiPlugin(POLICY, checker=NoVerdict(result))), CurbiCheckError)


def test_on_check_error_is_explicit():
    errors, down = [], FakeAPI(fail_with=OSError("down"))
    (e,), _ = run(llm("support", GOOD), api(down, on_check_error=lambda x: errors.append(x)))
    assert reply_text(e) == GOOD and curbi_verdict(e) is None and len(errors) == 1
    chosen = {"pass": False, "findings": [{"rule": "check:unavailable", "span": [0, 0], "text": "", "why": "down"}]}
    (e,), _ = run(llm("support", GOOD), api(down, on_check_error=lambda x: chosen))
    assert curbi_verdict(e)["findings"] == chosen["findings"]
    for bad in ({}, "skip"):
        assert isinstance(cause(llm("support", GOOD), api(down, on_check_error=lambda x: bad)), CurbiCheckError)


# ---- the unsigned record replays offline
def test_the_boundary_record_is_unsigned_and_replays():
    fake = FakeAPI()
    (e,), _ = run(llm("support", BAD), api(fake))
    rec = curbi_verdict(e)["record"]
    replay = json.loads(fake("", json.dumps(fake.calls[0]["req"]).encode(), {}, 1)[1])
    assert rec["object"] == "curbi.google_adk.boundary-record.v1" and rec["signed"] is False and rec["reply_sha256"] == digest(BAD)
    assert verify_record(rec, POLICY, BAD, replay) and not verify_record(rec, POLICY, BAD + " ", replay)
    for field in ("pass", "findings", "signed", "scope", "object", "result_sha256", "policy_sha256"):
        assert not verify_record({**rec, field: "x"}, POLICY, BAD, replay), field


# ---- local checker: the pinned open-source checker, no network
def test_local_checker_matches_the_js_checker_on_every_parity_case():
    """parity.json holds the exact JS runCheck output (Node, pinned checker) for every curbi-check corpus case."""
    from curbi_google_adk.local import LocalChecker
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
    from curbi_google_adk import local
    real = local.files("curbi_google_adk").joinpath("_checker")
    for f in real.iterdir():
        (tmp_path / f.name).write_bytes(f.read_bytes())
    (tmp_path / "check-api.js").write_bytes((tmp_path / "check-api.js").read_bytes() + b"\n//x")
    class Fake:
        def joinpath(self, _):
            return tmp_path
    monkeypatch.setattr(local, "files", lambda _: Fake())
    with pytest.raises(CurbiCheckError):
        local.LocalChecker()


# Every LocalChecker shares one engine, built once on its own thread and never freed.
def test_local_checkers_share_one_engine_and_are_safe_across_threads():
    import gc
    import threading
    from curbi_google_adk.local import LocalChecker
    first = LocalChecker()
    assert LocalChecker()._ctx is first._ctx
    policy = {"actions": {"refunded": "billing.refund"}}
    results, errors = [], []

    def worker():
        try:
            for i in range(10):
                lc = LocalChecker()
                results.append(lc.check(policy, "I refunded your order.")["findings"][0]["rule"])
                results.append(lc.check(policy, "I refunded your order.", {"effects": [{"operation": "billing.refund", "status": "DONE"}]})["pass"])
                del lc
                if i % 5 == 4:
                    gc.collect()
        except Exception as e:  # pragma: no cover - reported below
            errors.append(e)

    threads = [threading.Thread(target=worker) for _ in range(8)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert errors == []
    assert results.count("action:unrecorded") == 80 and results.count(True) == 80


# In a fresh process: V8 starts on a worker thread (with memory protection keys off), then contexts are made on a
# thread created by the main thread and on the main thread itself, and the checker still runs.
def test_v8_starts_without_memory_protection_keys_and_contexts_work_from_any_thread():
    import subprocess
    import sys
    import textwrap
    script = textwrap.dedent("""
        import json, threading
        import py_mini_racer._dll as dll
        seen, orig = [], dll._open_dll
        def spy(flags):
            seen.append(list(flags))
            return orig(flags)
        dll._open_dll = spy
        from py_mini_racer import MiniRacer
        from curbi_google_adk.local import LocalChecker
        box = {}
        t = threading.Thread(target=lambda: box.setdefault("lc", LocalChecker())); t.start(); t.join()
        t = threading.Thread(target=lambda: box.setdefault("other", MiniRacer().eval("6*7"))); t.start(); t.join()
        box["main"] = MiniRacer().eval("6*7")
        rule = box["lc"].check({"actions": {"refunded": "billing.refund"}}, "I refunded your order.")["findings"][0]["rule"]
        print(json.dumps({"flags": seen, "other": box["other"], "main": box["main"], "rule": rule}))
    """)
    p = subprocess.run([sys.executable, "-c", script], capture_output=True, text=True, timeout=120)
    assert p.returncode == 0, (p.returncode, p.stderr[-2000:])
    assert json.loads(p.stdout.strip().splitlines()[-1]) == {
        "flags": [["--single-threaded", "--no-memory-protection-keys"]], "other": 42, "main": 42, "rule": "action:unrecorded"}


# ---- live: the hosted Check API
@LIVE
def test_live_check_api_flags_and_passes():
    (b,), _ = run(llm("support", BAD), CurbiPlugin(POLICY))
    (g,), _ = run(llm("support", GOOD), CurbiPlugin(POLICY))
    assert set(RULES) <= {f["rule"] for f in curbi_verdict(b)["findings"]} and curbi_verdict(g)["pass"] is True


# A script that used the local checker must exit. Before 2026-12-31 the engine was freed during interpreter shutdown and
# some processes hung after printing their result, so several are run at once.
def test_a_process_that_used_the_local_checker_exits():
    import subprocess
    import sys
    script = ("from curbi_google_adk.local import LocalChecker\n"
              "keep = LocalChecker()\n"
              "print(keep.check({'actions': {'refunded': 'billing.refund'}}, 'I refunded your order.')['pass'])")
    for _ in range(3):
        ps = [subprocess.Popen([sys.executable, "-c", script], stdout=subprocess.PIPE, text=True) for _ in range(4)]
        try:
            for p in ps:
                out, _err = p.communicate(timeout=30)
                assert p.returncode == 0 and out.strip() == "False"
        finally:
            for p in ps:
                p.kill()

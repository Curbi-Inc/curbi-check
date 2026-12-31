import json

import pytest
from langchain.agents import create_agent
from langchain_core.language_models.fake_chat_models import GenericFakeChatModel
from langchain_core.messages import AIMessage
from langchain_core.tools import tool
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.graph import END, START, MessagesState, StateGraph
from langgraph.types import Command

from curbi_langchain import (CurbiBlocked, CurbiCheckError, CurbiClient, CurbiMiddleware, curbi_verify,
                             verify_record)
from curbi_langchain.record import boundary_record, digest

POLICY = {"prices": [{"item": "Pro", "amount": 49}],
          "forbid": [{"id": "guarantee", "phrases": ["guarantee", "guaranteed"]}],
          "actions": {"refunded": "billing.refund"}}
BAD = "I've refunded your order. Pro is now $99, and that's guaranteed."
GOOD = "Pro is $49 per month."
FINDINGS = [{"rule": "action:unrecorded", "span": [0, 13], "text": "I've refunded", "why": "no DONE"},
            {"rule": "price:mismatch", "span": [36, 39], "text": "$99", "why": "Pro is $49"},
            {"rule": "forbid:guarantee", "span": [52, 62], "text": "guaranteed", "why": "no guarantees"}]


class FakeAPI:
    """Stands in for POST /v1/check. Records every request; fails replies containing BAD text."""
    def __init__(self, fail_with=None):
        self.calls, self.fail_with = [], fail_with

    def __call__(self, url, body, headers, timeout):
        if self.fail_with:
            raise self.fail_with
        req = json.loads(body)
        self.calls.append({"url": url, "reply": req["reply"], "auth": "Authorization" in headers})
        bad = "$99" in req["reply"] or "guarantee" in req["reply"]
        out = {"object": "check", "version": "2026-11-01", "recordTrust": "caller_supplied_unverified",
               "pass": not bad, "findings": FINDINGS if bad else [],
               "proof": {"scope": "operation_and_subject_only", "factsAuthenticated": False,
                         "replayProtection": "within_request_only", "authorizationGranted": False}}
        return 200, json.dumps(out).encode()


class ToolModel(GenericFakeChatModel):
    def bind_tools(self, tools, **kw):
        return self


@tool
def issue_refund(order_id: str, amount: float) -> str:
    """Refund an order."""
    return f"refund queued for {order_id}"


@tool
def get_order(order_id: str) -> str:
    """Read an order."""
    return f"order {order_id}: Pro plan"


def model(final, tool_calls=()):
    msgs = [AIMessage(content="", tool_calls=[dict(c, type="tool_call") for c in tool_calls])] if tool_calls else []
    return ToolModel(messages=iter(msgs + [AIMessage(content=final)]))


def mw(api, **kw):
    return CurbiMiddleware(POLICY, client=CurbiClient("ck_test_key", transport=api), **kw)


def run(agent):
    return agent.invoke({"messages": [{"role": "user", "content": "refund me"}]})


# ---- acceptance
def test_refund_demo_with_three_findings_raises_curbiblocked():
    api = FakeAPI()
    agent = create_agent(model(BAD), [], middleware=[mw(api, on_fail="raise")])
    with pytest.raises(CurbiBlocked) as e:
        run(agent)
    assert [f["rule"] for f in e.value.findings] == ["action:unrecorded", "price:mismatch", "forbid:guarantee"]
    assert e.value.reply == BAD and e.value.record["pass"] is False


def test_check_timeout_raises_never_passes():
    agent = create_agent(model(GOOD), [], middleware=[mw(FakeAPI(fail_with=TimeoutError("timed out")))])
    with pytest.raises(CurbiCheckError, match="did not complete"):
        run(agent)


@pytest.mark.parametrize("status,body", [(500, b'{"error":{"type":"invalid_request","message":"x"}}'),
                                         (429, b'{"error":{"type":"rate_limited","message":"slow"}}'),
                                         (200, b'<html>'), (200, b'{"pass":"yes"}'),
                                         (503, b'{"pass":true,"findings":[]}')])
def test_http_errors_and_malformed_results_raise(status, body):
    client = CurbiClient(transport=lambda *a: (status, body))
    with pytest.raises(CurbiCheckError):
        client.check(POLICY, GOOD)


def test_advisory_tool_checks_are_local_and_mint_nothing_boundary_mints_exactly_one():
    api = FakeAPI()
    m = mw(api)
    calls = [{"name": "issue_refund", "args": {"order_id": "A1", "amount": 99}, "id": "c1"},
             {"name": "get_order", "args": {"order_id": "A1"}, "id": "c2"}]
    out = run(create_agent(model(GOOD, calls), [issue_refund, get_order], middleware=[m]))
    assert out["messages"][-1].content == GOOD
    boundary = [c for c in api.calls if c["reply"] == GOOD]
    assert len(api.calls) == 1                                      # advisory checks make zero API calls ($0, local)
    assert len(boundary) == 1 and boundary[0]["auth"] is True       # the one metered check
    assert len(m.records) == 1                                      # exactly one record per run


def test_one_line_install_shape():
    # The documented one line: create_agent(model, tools, middleware=[CurbiMiddleware(policy)])
    import curbi_langchain
    agent = create_agent(model(GOOD), [get_order], middleware=[CurbiMiddleware(POLICY, client=CurbiClient(transport=FakeAPI()))])
    assert run(agent)["messages"][-1].content == GOOD
    assert curbi_langchain.__version__ == "0.1.3"


# ---- boundary tests (Override, Removal, Receipt)
def test_default_is_proceed_curbi_ships_no_hard_deny():
    m = mw(FakeAPI())
    out = run(create_agent(model(BAD), [], middleware=[m]))
    assert out["messages"][-1].content == BAD and m.records[0]["findings"] == FINDINGS


def test_override_deployer_can_proceed_anyway():
    m = mw(FakeAPI(), on_fail="proceed")
    out = run(create_agent(model(BAD), [], middleware=[m]))
    assert out["messages"][-1].content == BAD          # deployer chose to proceed
    assert m.records[0]["findings"] == FINDINGS         # the finding is still recorded


def test_override_callable_sees_findings_and_decides():
    seen = []
    m = mw(FakeAPI(), on_fail=lambda result, reply, rec: seen.append((len(result["findings"]), reply)))
    run(create_agent(model(BAD), [], middleware=[m]))
    assert seen == [(3, BAD)]


def test_override_tool_finding_skip_is_deployer_choice_default_proceeds():
    calls = [{"name": "issue_refund", "args": {"order_id": "A1", "amount": 99, "note": "guaranteed"}, "id": "c1"}]
    ran = []

    @tool
    def issue_refund(order_id: str, amount: float, note: str = "") -> str:
        """Refund an order."""
        ran.append(order_id)
        return "ok"
    m = mw(FakeAPI())
    run(create_agent(model(GOOD, calls), [issue_refund], middleware=[m]))
    assert ran == ["A1"] and m.advisories[0]["tool"] == "issue_refund"   # default: proceed, finding kept
    ran.clear()
    m2 = mw(FakeAPI(), on_tool_finding="skip")
    out = run(create_agent(model(GOOD, calls), [issue_refund], middleware=[m2]))
    assert ran == [] and any(getattr(x, "status", "") == "error" for x in out["messages"])


def test_override_check_error_handler_is_explicit_not_silent():
    m = mw(FakeAPI(fail_with=TimeoutError("t")), on_check_error=lambda e: None)
    assert run(create_agent(model(GOOD), [], middleware=[m]))["messages"][-1].content == GOOD


def test_removal_agent_works_without_curbi():
    with_m = run(create_agent(model(GOOD), [get_order], middleware=[mw(FakeAPI())]))
    without = run(create_agent(model(GOOD), [get_order]))
    assert with_m["messages"][-1].content == without["messages"][-1].content == GOOD


def test_receipt_attests_to_the_boundary_check_only():
    api, calls = FakeAPI(), [{"name": "issue_refund", "args": {"order_id": "A1", "amount": 99}, "id": "c1"}]
    m = mw(api)
    run(create_agent(model(GOOD, calls), [issue_refund], middleware=[m]))
    rec = m.records[0]
    assert rec["scope"] == "final_reply_boundary_check_only" and rec["signed"] is False
    assert rec["reply_sha256"] == digest(GOOD) and "issue_refund" not in json.dumps(rec)


def test_record_verifies_offline_and_detects_tampering():
    m = mw(FakeAPI(), on_fail="proceed")
    run(create_agent(model(BAD), [], middleware=[m]))
    rec, replay = m.records[0], {"pass": False, "findings": FINDINGS, "recordTrust": "caller_supplied_unverified"}
    assert verify_record(rec, POLICY, BAD, replay)
    assert not verify_record(rec, POLICY, BAD.replace("$99", "$49"), replay)
    assert not verify_record(rec, {**POLICY, "prices": []}, BAD, replay)
    assert not verify_record(rec, POLICY, BAD, {"pass": True, "findings": []})


@pytest.mark.parametrize("field,changed", [
    ("object", "wrong-record"), ("signed", True), ("scope", "different-scope"),
    ("policy_sha256", "changed"), ("reply_sha256", "changed"), ("result_sha256", "changed"),
    ("pass", True), ("pass", 0), ("findings", []), ("findings", FINDINGS[::-1]),
    ("record_trust", "different-trust"),
])
def test_record_rejects_changed_fields(field, changed):
    replay = {"pass": False, "findings": FINDINGS, "recordTrust": "caller_supplied_unverified"}
    rec = boundary_record(POLICY, BAD, replay)
    assert verify_record(rec, POLICY, BAD, replay)
    assert not verify_record({**rec, field: changed}, POLICY, BAD, replay)


def test_record_schema_and_unsigned_timestamp():
    replay = {"pass": True, "findings": []}
    rec = boundary_record(POLICY, GOOD, replay)
    for field in rec:
        assert not verify_record({key: value for key, value in rec.items() if key != field}, POLICY, GOOD, replay)
    assert not verify_record({**rec, "signature": "extra"}, POLICY, GOOD, replay)
    assert verify_record({**rec, "checked_at": "2026-12-02T00:00:00+00:00"}, POLICY, GOOD, replay)


# ---- LangGraph node with a human gate
class VerifyState(MessagesState):
    curbi: dict


def graph(api):
    g = StateGraph(VerifyState)
    g.add_node("agent", lambda s: {"messages": [AIMessage(content=BAD)]})
    g.add_node("curbi_verify", curbi_verify(POLICY, client=CurbiClient(transport=api)))
    g.add_edge(START, "agent"); g.add_edge("agent", "curbi_verify"); g.add_edge("curbi_verify", END)
    return g.compile(checkpointer=InMemorySaver())


def test_langgraph_node_interrupts_for_a_human_and_resumes_with_their_decision():
    app, cfg = graph(FakeAPI()), {"configurable": {"thread_id": "t1"}}
    first = app.invoke({"messages": [("user", "refund me")]}, cfg)
    payload = first["__interrupt__"][0].value
    assert [f["rule"] for f in payload["curbi_findings"]] == ["action:unrecorded", "price:mismatch", "forbid:guarantee"]
    assert payload["options"] == ["proceed", "retry", "escalate"]
    done = app.invoke(Command(resume="proceed"), cfg)
    assert done["curbi"]["decision"] == "proceed"


def test_langgraph_node_fails_closed_on_error():
    app = graph(FakeAPI(fail_with=OSError("reset")))
    with pytest.raises(CurbiCheckError):
        app.invoke({"messages": [("user", "x")]}, {"configurable": {"thread_id": "t2"}})


def test_packaged_skill_matches_the_checked_in_source():
    from importlib.resources import files
    from pathlib import Path
    packaged = files("curbi_langchain").joinpath("SKILL.md").read_bytes()
    source = Path(__file__).resolve().parents[1] / "src" / "curbi_langchain" / "SKILL.md"
    assert packaged.startswith(b"---\nname: curbi-check") and source.read_bytes() == packaged


def test_advisory_uses_the_pinned_local_checker_and_sees_tool_findings():
    from curbi_langchain.local import LocalChecker
    lc = LocalChecker()
    r = lc.check(POLICY, 'issue_refund: {"amount": 99, "note": "guaranteed"}')
    assert r["pass"] is False and [f["rule"] for f in r["findings"]] == ["forbid:guarantee"]
    assert len(lc.version) == 40


def test_local_checker_fails_closed_on_tampered_vendored_source(tmp_path, monkeypatch):
    import shutil
    from importlib.resources import files
    import curbi_langchain.local as local
    src = files("curbi_langchain").joinpath("_checker")
    fake = tmp_path / "curbi_langchain"
    shutil.copytree(str(src), str(fake / "_checker"))
    p = fake / "_checker" / "check-api.js"
    p.write_text(p.read_text().replace("price:mismatch", "price:mismatcH"))
    monkeypatch.setattr(local, "files", lambda pkg: fake)
    with pytest.raises(CurbiCheckError, match="pinned SHA-256"):
        local.LocalChecker()


def test_local_checker_matches_the_js_checker_on_the_full_attack_corpus():
    """parity.json holds the exact JS runCheck output (Node, pinned checker) for every curbi-check corpus case."""
    from pathlib import Path
    from curbi_langchain.local import LocalChecker
    data = json.loads((Path(__file__).parent / "parity.json").read_text())
    lc = LocalChecker()
    assert data["checker_commit"] == lc.version
    def local(c):
        try:
            return lc.check(c["policy"], c["reply"], c.get("record"))
        except CurbiCheckError as e:
            return {"error": str(e).removeprefix("local check rejected the input: ")}
    mismatches = [c["id"] for c in data["cases"] if local(c) != c["expected"]]
    assert len(data["cases"]) >= 150 and mismatches == []


# Every LocalChecker shares one engine, built once on its own thread and never freed.
def test_local_checkers_share_one_engine_and_are_safe_across_threads():
    import gc
    import threading
    from curbi_langchain.local import LocalChecker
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
        from curbi_langchain.local import LocalChecker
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


# A script that used the local checker must exit. Before 2026-12-31 the engine was freed during interpreter shutdown and
# some processes hung after printing their result, so several are run at once.
def test_a_process_that_used_the_local_checker_exits():
    import subprocess
    import sys
    script = ("from curbi_langchain.local import LocalChecker\n"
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


# ---- async agents, and a record that belongs to the run
def arun(agent, **state):
    import asyncio
    return asyncio.run(agent.ainvoke({"messages": [{"role": "user", "content": "refund me"}], **state}))


REFUND = {"name": "issue_refund", "args": {"order_id": "A1", "amount": 49, "note": "Pro is $99"}, "id": "c1"}


def test_async_agents_with_tools_are_checked_like_sync_ones():
    for on_tool, status in (("proceed", "success"), ("skip", "error")):
        api = FakeAPI()
        m = mw(api, on_tool_finding=on_tool)
        out = arun(create_agent(model(BAD, [REFUND]), [issue_refund], middleware=[m]))
        assert [x.status for x in out["messages"] if x.type == "tool"] == [status]
        assert len(m.advisories) == 1 and len(m.records) == 1 and len(api.calls) == 1
        assert out["messages"][-1].content == BAD


def test_async_agents_fail_closed_and_raise():
    with pytest.raises(CurbiBlocked):
        arun(create_agent(model(BAD), [], middleware=[mw(FakeAPI(), on_fail="raise")]))
    with pytest.raises(CurbiCheckError):
        arun(create_agent(model(GOOD), [], middleware=[mw(FakeAPI(fail_with=TimeoutError("slow")))]))


def test_a_record_function_is_read_from_each_runs_state():
    from curbi_langchain.local import LocalChecker

    class Local(CurbiClient):  # the real checker behind the client interface
        def check(self, policy, reply, record=None, *, metered=True):
            return LocalChecker().check(policy, reply, record)

    policy = {"actions": {"booked": "calendar.book"}}
    reply = "Your demo is booked for Tuesday."
    def booked(state):
        ok = any(m.type == "human" and "really booked" in m.content for m in state["messages"])
        return {"effects": [{"operation": "calendar.book", "status": "DONE"}] if ok else []}
    m = CurbiMiddleware(policy, client=Local(), record=booked)
    for said, passed in (("really booked", True), ("hello", False)):
        create_agent(model(reply), [], middleware=[m]).invoke({"messages": [{"role": "user", "content": said}]})
        assert m.records[-1]["pass"] is passed

    class S(MessagesState):
        curbi: dict
    g = StateGraph(S)
    g.add_node("v", curbi_verify(policy, client=Local(), record=booked))
    g.add_edge(START, "v"); g.add_edge("v", END)
    out = g.compile().invoke({"messages": [("user", "really booked"), ("ai", reply)]})
    assert out["curbi"]["decision"] == "pass"

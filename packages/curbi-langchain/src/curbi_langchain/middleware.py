"""CurbiMiddleware: one line for any LangChain agent.

    agent = create_agent(model, tools, middleware=[CurbiMiddleware(policy)])

Boundary (locked): Curbi checks, it does not enforce. Every check returns a finding; the deployer's
handlers decide what happens. Defaults are visible and changeable:

  * after_agent (boundary): checks the final reply, once, and attaches one unsigned boundary record.
    Default on_fail="proceed": the reply goes out and the finding is kept in .records. Pass on_fail="raise" to get
    CurbiBlocked (with the reply and record attached), or a callable to retry, escalate or log.
  * wrap_tool_call (advisory): before each state-changing tool call, checks the call locally with the pinned
    open-source checker (LocalChecker): no network, no key, $0. Never creates a record. Default
    on_tool_finding="proceed": the call runs, the finding is kept.
  * Errors fail closed: a timeout or failed check raises CurbiCheckError unless the deployer explicitly
    sets on_check_error.
  * record: what actually happened, as a dict or a function of the agent's state, read at each check.

Both invoke and ainvoke are supported; async runs check on a worker thread, so the event loop is never held up.
"""
from __future__ import annotations

import asyncio
import json
from typing import Any, Callable, Literal

from langchain.agents.middleware import AgentMiddleware
from langchain_core.messages import AIMessage, ToolMessage

from .client import CurbiCheckError, CurbiClient
from .record import boundary_record


class CurbiBlocked(RuntimeError):
    """Raised only when the deployer sets on_fail="raise". Carries everything needed to decide."""

    def __init__(self, result: dict, reply: str, record: dict):
        self.result, self.reply, self.record, self.findings = result, reply, record, result["findings"]
        rules = ", ".join(f["rule"] for f in self.findings)
        super().__init__(f"Curbi found {len(self.findings)} finding(s) in the final reply: {rules}")


OnFail = Literal["raise", "proceed"] | Callable[[dict, str, dict], Any]
OnToolFinding = Literal["proceed", "skip"] | Callable[[Any, dict], Any]

READ_ONLY_PREFIXES = ("get", "read", "list", "search", "fetch", "lookup", "find", "query", "describe")


def _text(message) -> str:
    content = getattr(message, "content", "")
    if isinstance(content, str):
        return content
    return "".join(p.get("text", "") if isinstance(p, dict) else str(p) for p in content or [])


class CurbiMiddleware(AgentMiddleware):
    def __init__(self, policy: dict, *, api_key: str | None = None, client: CurbiClient | None = None,
                 record: dict | Callable[[Any], dict | None] | None = None, on_fail: OnFail = "proceed", on_tool_finding: OnToolFinding = "proceed",
                 on_check_error: Callable[[Exception], Any] | None = None, check_tools: bool = True,
                 is_state_changing: Callable[[str], bool] | None = None, advisory_checker=None):
        super().__init__()
        if not isinstance(policy, dict) or not policy:
            raise ValueError("CurbiMiddleware needs a non-empty policy dict")
        self.policy = policy
        self.client = client or CurbiClient(api_key)
        self.record = record
        self.on_fail = on_fail
        self.on_tool_finding = on_tool_finding
        self.on_check_error = on_check_error
        self.check_tools = check_tools
        self.is_state_changing = is_state_changing or (lambda name: not name.lower().startswith(READ_ONLY_PREFIXES))
        self._advisory = advisory_checker
        self.advisories: list[dict] = []
        self.records: list[dict] = []

    # ---- helpers
    @property
    def advisory_checker(self):
        if self._advisory is None:
            from .local import LocalChecker
            self._advisory = LocalChecker()
        return self._advisory

    def _check(self, reply: str, state, *, metered: bool):
        record = self.record(state) if callable(self.record) else self.record
        try:
            if not metered:  # advisory: local, offline, $0
                return self.advisory_checker.check(self.policy, reply, record)
            return self.client.check(self.policy, reply, record, metered=True)
        except CurbiCheckError as e:
            if self.on_check_error is None:
                raise
            return self.on_check_error(e)

    # ---- advisory: state-changing tool calls, unmetered, no record
    def _tool_decision(self, request):
        """None to run the tool, or the ToolMessage to answer with instead."""
        call = request.tool_call
        name = call.get("name", "")
        if not self.check_tools or not self.is_state_changing(name):
            return None
        text = f"{name}: {json.dumps(call.get('args', {}), sort_keys=True)}"
        result = self._check(text, request.state, metered=False)
        if result is None or result.get("pass", True):
            return None
        advisory = {"tool": name, "tool_call_id": call.get("id"), "findings": result["findings"]}
        self.advisories.append(advisory)
        decision = self.on_tool_finding(request, advisory) if callable(self.on_tool_finding) else self.on_tool_finding
        if decision == "skip":
            rules = ", ".join(f["rule"] for f in result["findings"])
            return ToolMessage(content=f"Not run: the deployer's rules skip tool calls with Curbi findings ({rules}).",
                               tool_call_id=call.get("id", ""), name=name, status="error")
        return decision if isinstance(decision, ToolMessage) else None

    def wrap_tool_call(self, request, handler):
        answer = self._tool_decision(request)
        return handler(request) if answer is None else answer

    async def awrap_tool_call(self, request, handler):
        answer = await asyncio.to_thread(self._tool_decision, request)
        return await handler(request) if answer is None else answer

    # ---- boundary: the final reply, metered, exactly one record
    def after_agent(self, state, runtime):
        final = next((m for m in reversed(state.get("messages", [])) if isinstance(m, AIMessage)), None)
        if final is None:
            return None
        reply = _text(final)
        if not reply.strip():
            return None
        result = self._check(reply, state, metered=True)
        if result is None:
            return None
        rec = boundary_record(self.policy, reply, result)
        self.records.append(rec)
        if result["pass"]:
            return None
        if callable(self.on_fail):
            out = self.on_fail(result, reply, rec)
            return out if isinstance(out, dict) else None
        if self.on_fail == "proceed":
            return None
        raise CurbiBlocked(result, reply, rec)

    async def aafter_agent(self, state, runtime):
        return await asyncio.to_thread(self.after_agent, state, runtime)

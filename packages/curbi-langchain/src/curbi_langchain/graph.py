"""LangGraph node: curbi_verify. Checks the last AI message and, on findings, pauses the graph with
interrupt() so a human decides in LangGraph Studio. The resume value is the human's decision; Curbi
returns findings, never an instruction. record is a dict or a function of the graph state. Requires a checkpointer, as every interrupt does."""
from __future__ import annotations

from typing import Any, Callable

from langchain_core.messages import AIMessage
from langgraph.types import interrupt

from .client import CurbiClient
from .record import boundary_record
from .middleware import _text


def curbi_verify(policy: dict, *, api_key: str | None = None, client: CurbiClient | None = None,
                 record: dict | Callable[[dict], dict | None] | None = None, key: str = "curbi"):
    client = client or CurbiClient(api_key)

    def node(state: dict) -> dict[str, Any]:
        final = next((m for m in reversed(state.get("messages", [])) if isinstance(m, AIMessage)), None)
        reply = _text(final) if final else ""
        result = client.check(policy, reply, record(state) if callable(record) else record, metered=True)  # fails closed: errors raise
        rec = boundary_record(policy, reply, result)
        decision = "pass"
        if not result["pass"]:
            decision = interrupt({"curbi_findings": result["findings"], "reply": reply, "record": rec,
                                  "options": ["proceed", "retry", "escalate"]})
        return {key: {"result": result, "record": rec, "decision": decision}}

    return node

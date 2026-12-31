"""Curbi checks for Google ADK agents, as one app plugin.

    app = App(name="support", root_agent=root_agent, plugins=[CurbiPlugin(policy)])

Boundary (locked): Curbi checks, it does not enforce. ADK calls the plugin with every event before the event is saved
to the session or returned to the caller. The plugin checks each agent's final reply and puts the verdict on the event,
at event.custom_metadata["curbi"] (read it with curbi_verdict(event)). The deployer's rules decide what happens next:

  * on_fail="proceed" (default): the reply goes out unchanged, with its verdict.
  * on_fail="raise": CurbiBlocked. The reply is neither saved nor returned.
  * on_fail=callable(verdict) -> str | None: a str replaces the reply; None lets it go out.

Errors fail closed: a check that does not complete, or a checker that returns no verdict, raises CurbiCheckError unless
the deployer sets on_check_error. ADK wraps any plugin exception in RuntimeError; the Curbi one is its __cause__.
"""
from __future__ import annotations

import asyncio
import inspect
from typing import Any, Callable, Literal

from google.adk.plugins.base_plugin import BasePlugin
from google.genai import types

from .client import CurbiCheckError, CurbiClient
from .record import boundary_record

VERDICT_TYPE = "curbi.verdict.v1"
METADATA_KEY = "curbi"

OnFail = Literal["proceed", "raise"] | Callable[[dict], "str | None"]
Record = dict | Callable[[Any, Any], Any] | None


class CurbiBlocked(RuntimeError):
    """Raised only when the deployer sets on_fail="raise". Carries the reply and its verdict."""

    def __init__(self, verdict: dict, reply: str):
        self.verdict, self.reply, self.findings = verdict, reply, verdict["findings"]
        rules = ", ".join(f["rule"] for f in self.findings)
        super().__init__(f"Curbi found {len(self.findings)} finding(s) in the reply from {verdict['agent']}: {rules}")


def _is_verdict(result: Any) -> bool:
    return isinstance(result, dict) and isinstance(result.get("pass"), bool) and isinstance(result.get("findings"), list)


def reply_text(event: Any) -> str:
    """The text a person would read in an event: its text parts, without the model's thoughts."""
    parts = getattr(getattr(event, "content", None), "parts", None) or []
    return "".join(p.text for p in parts if getattr(p, "text", None) and not getattr(p, "thought", None))


def curbi_verdict(event: Any) -> dict | None:
    """The Curbi verdict on an ADK event, or None when the event was not checked."""
    v = (getattr(event, "custom_metadata", None) or {}).get(METADATA_KEY)
    return v if isinstance(v, dict) and v.get("object") == VERDICT_TYPE else None


class CurbiPlugin(BasePlugin):
    def __init__(self, policy: dict, *, api_key: str | None = None, client: CurbiClient | None = None,
                 checker: Literal["api", "local"] | Any = "api", record: Record = None, on_fail: OnFail = "proceed",
                 on_check_error: Callable[[Exception], dict | None] | None = None, name: str = "curbi_check"):
        if not isinstance(policy, dict) or not policy:
            raise ValueError("CurbiPlugin needs a non-empty policy dict")
        if on_fail not in ("proceed", "raise") and not callable(on_fail):
            raise ValueError('on_fail must be "proceed", "raise" or a callable(verdict) -> str | None')
        super().__init__(name=name)
        self.policy, self.record, self.on_fail, self.on_check_error = policy, record, on_fail, on_check_error
        if checker == "api":
            self.checker, self.source = client or CurbiClient(api_key), "check_api"
        elif checker == "local":
            from .local import LocalChecker
            self.checker, self.source = LocalChecker(), "local_checker"
        elif hasattr(checker, "check"):
            self.checker, self.source = checker, getattr(checker, "source", type(checker).__name__)
        else:
            raise ValueError('checker must be "api", "local" or an object with .check(policy, reply, record)')

    async def _record_for(self, invocation_context, event):
        rec = self.record(invocation_context, event) if callable(self.record) else self.record
        return await rec if inspect.isawaitable(rec) else rec

    async def _check(self, reply: str, record: dict | None) -> dict | None:
        try:
            # On a worker thread, so a slow check never holds up the agent's event loop.
            result = await asyncio.to_thread(self.checker.check, self.policy, reply, record)
            if not _is_verdict(result):
                raise CurbiCheckError(f"Curbi checker {self.source} returned no verdict: {type(result).__name__}")
            return result
        except CurbiCheckError as e:
            if self.on_check_error is None:
                raise
            chosen = self.on_check_error(e)  # None skips this check explicitly; anything else must be a verdict
            if chosen is not None and not _is_verdict(chosen):
                raise CurbiCheckError("on_check_error returned neither None nor a verdict") from e
            return chosen

    async def on_event_callback(self, *, invocation_context, event):
        """Changes the event in place and returns None, so plugins registered after this one still run."""
        if event.author == "user":
            return None
        reply = reply_text(event)
        if not reply.strip():
            return None
        if event.partial:
            # Streamed pieces reach the reader before the whole reply can be checked.
            if self.on_fail != "proceed":
                raise CurbiCheckError('streamed text goes out before the reply is checked; use on_fail="proceed" with '
                                      "streaming, or turn streaming off")
            return None
        if not event.is_final_response():
            return None
        result = await self._check(reply, await self._record_for(invocation_context, event))
        if result is None:  # on_check_error chose to skip; nothing was checked, so nothing is claimed
            return None
        verdict = {"object": VERDICT_TYPE, "pass": result["pass"], "findings": result["findings"],
                   "record_trust": result.get("recordTrust"), "checker": self.source, "agent": event.author,
                   "record": boundary_record(self.policy, reply, result), "replaced": False}
        if not result["pass"]:
            if self.on_fail == "raise":
                raise CurbiBlocked(verdict, reply)
            if callable(self.on_fail):
                other = self.on_fail(verdict)
                other = await other if inspect.isawaitable(other) else other
                if other is not None:
                    if not isinstance(other, str) or not other.strip():
                        raise CurbiCheckError("on_fail returned neither None nor replacement text")
                    self._replace(event, reply, other)
                    verdict["replaced"] = True
        event.custom_metadata = {**(event.custom_metadata or {}), METADATA_KEY: verdict}
        return None

    @staticmethod
    def _replace(event, reply: str, text: str) -> None:
        event.content = types.Content(role=event.content.role, parts=[types.Part(text=text)])
        # An agent with output_key also puts its reply in session state, where a later agent would read it.
        delta = event.actions.state_delta if event.actions else None
        for key, value in list((delta or {}).items()):
            if value == reply:
                delta[key] = text
        if getattr(event, "output", None) == reply:
            event.output = text

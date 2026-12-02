"""Curbi output guardrail for the OpenAI Agents SDK.

    agent = Agent(name="support", instructions=..., output_guardrails=[curbi_guardrail(policy)])

Boundary (locked): Curbi checks, it does not enforce. The guardrail checks the agent's final output against the
policy and returns a Curbi verdict in GuardrailFunctionOutput.output_info. The deployer's rules decide what happens:

  * on_fail="proceed" (default): tripwire_triggered=False. The reply goes out; the verdict is on
    result.output_guardrail_results and in the guardrail's .records. Read it with curbi_verdicts(result).
  * on_fail="trip": the deployer chooses the SDK tripwire. The SDK raises OutputGuardrailTripwireTriggered with the
    verdict in exc.guardrail_result.output.output_info.
  * on_fail=callable(verdict) -> bool: the deployer's own rule; True trips the wire, False proceeds.

checker="api" (default) uses the hosted Check API (metered with an API key, public unmetered tier without one).
checker="local" uses LocalChecker, the pinned open-source checker in embedded V8: no network, no key, $0.
Any object with .check(policy, reply, record) also works.

Errors fail closed: a check that does not complete, or a checker (built-in or custom) that returns None or a malformed
result, raises CurbiCheckError out of Runner.run, never a silent pass, unless the deployer sets on_check_error (which returns a verdict dict to use, or None to skip the check).
"""
from __future__ import annotations

import inspect
import json
from typing import Any, Callable, Literal

from agents import Agent, GuardrailFunctionOutput, OutputGuardrail, RunContextWrapper

from .client import CurbiCheckError, CurbiClient
from .record import boundary_record

VERDICT_TYPE = "curbi.verdict.v1"
GUARDRAIL_NAME = "curbi_check"

OnFail = Literal["proceed", "trip"] | Callable[[dict], bool]
Record = dict | Callable[[RunContextWrapper[Any], Agent[Any]], Any] | None


def _is_verdict(result: Any) -> bool:
    return isinstance(result, dict) and isinstance(result.get("pass"), bool) and isinstance(result.get("findings"), list)


def reply_text(output: Any) -> str:
    """The text Curbi checks: a str output as-is; a structured output (Pydantic model, dataclass, dict, list) as
    canonical JSON, so every claim in every field is checked."""
    if isinstance(output, str):
        return output
    if hasattr(output, "model_dump"):
        output = output.model_dump(mode="json")
    elif hasattr(output, "__dataclass_fields__"):
        from dataclasses import asdict
        output = asdict(output)
    return json.dumps(output, sort_keys=True, ensure_ascii=False, default=str)


class CurbiGuardrail(OutputGuardrail):
    """An OutputGuardrail whose verdict is a Curbi finding, not an instruction."""

    def __init__(self, policy: dict, *, api_key: str | None = None, client: CurbiClient | None = None,
                 checker: Literal["api", "local"] | Any = "api", record: Record = None,
                 on_fail: OnFail = "proceed", on_check_error: Callable[[Exception], dict | None] | None = None,
                 name: str = GUARDRAIL_NAME):
        if not isinstance(policy, dict) or not policy:
            raise ValueError("curbi_guardrail needs a non-empty policy dict")
        if on_fail not in ("proceed", "trip") and not callable(on_fail):
            raise ValueError('on_fail must be "proceed", "trip" or a callable(verdict) -> bool')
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
        self.records: list[dict] = []
        super().__init__(guardrail_function=self._guard, name=name)

    async def _record_for(self, ctx, agent):
        rec = self.record(ctx, agent) if callable(self.record) else self.record
        return await rec if inspect.isawaitable(rec) else rec

    def _check(self, reply: str, record: dict | None) -> dict | None:
        try:
            if isinstance(self.checker, CurbiClient):
                result = self.checker.check(self.policy, reply, record, metered=True)
            else:
                result = self.checker.check(self.policy, reply, record)
            # Every checker, built-in or custom, must return a verdict. None or a malformed result never passes.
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

    async def _guard(self, ctx: RunContextWrapper[Any], agent: Agent[Any], output: Any) -> GuardrailFunctionOutput:
        reply = reply_text(output)
        if not reply.strip():
            return GuardrailFunctionOutput(output_info=None, tripwire_triggered=False)
        record = await self._record_for(ctx, agent)
        result = self._check(reply, record)
        if result is None:  # on_check_error chose to skip; nothing was checked, so nothing is claimed
            return GuardrailFunctionOutput(output_info=None, tripwire_triggered=False)
        rec = boundary_record(self.policy, reply, result)
        self.records.append(rec)
        verdict = {"object": VERDICT_TYPE, "pass": result["pass"], "findings": result["findings"],
                   "record_trust": result.get("recordTrust"), "checker": self.source, "agent": agent.name,
                   "reply": reply, "record": rec}
        if result["pass"] or self.on_fail == "proceed":
            trip = False
        elif self.on_fail == "trip":
            trip = True
        else:
            trip = bool(self.on_fail(verdict))
        verdict["tripwire_triggered"] = trip
        return GuardrailFunctionOutput(output_info=verdict, tripwire_triggered=trip)


def curbi_guardrail(policy: dict, **kwargs) -> CurbiGuardrail:
    """Build a Curbi output guardrail. See CurbiGuardrail for the options; the default never trips."""
    return CurbiGuardrail(policy, **kwargs)


def curbi_verdicts(result_or_results: Any) -> list[dict]:
    """The Curbi verdicts from a RunResult (or a list of OutputGuardrailResult), in run order."""
    results = getattr(result_or_results, "output_guardrail_results", result_or_results) or []
    out = []
    for r in results:
        info = getattr(getattr(r, "output", None), "output_info", None)
        if isinstance(info, dict) and info.get("object") == VERDICT_TYPE:
            out.append(info)
    return out

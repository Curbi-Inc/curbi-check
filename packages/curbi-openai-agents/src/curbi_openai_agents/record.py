"""Boundary check record. UNSIGNED: production receipt signing is off, and the Check API contract has no
field that returns a signed receipt. The record binds the exact policy, reply and result by SHA-256 so anyone
can replay the deterministic check offline (`npx @curbi/cli check --policy P --reply R`) and compare."""
from __future__ import annotations

import hashlib
import json
from datetime import datetime, timezone

RECORD_TYPE = "curbi.openai_agents.boundary-record.v1"


def canonical(obj) -> bytes:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()


def digest(obj) -> str:
    data = obj.encode() if isinstance(obj, str) else canonical(obj)
    return hashlib.sha256(data).hexdigest()


def boundary_record(policy: dict, reply: str, result: dict) -> dict:
    core = {"pass": result["pass"], "findings": result["findings"]}
    return {
        "object": RECORD_TYPE,
        "signed": False,
        "scope": "final_reply_boundary_check_only",
        "policy_sha256": digest(policy),
        "reply_sha256": digest(reply),
        "result_sha256": digest(core),
        "pass": result["pass"],
        "findings": result["findings"],
        "record_trust": result.get("recordTrust"),
        "checked_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
    }


def verify_record(record: dict, policy: dict, reply: str, replayed_result: dict) -> bool:
    """Offline verification for a stranger: same policy, same reply, and a replayed check that reproduces
    the recorded pass/findings. Returns False on any mismatch."""
    return (
        record.get("object") == RECORD_TYPE
        and record.get("policy_sha256") == digest(policy)
        and record.get("reply_sha256") == digest(reply)
        and record.get("result_sha256") == digest({"pass": replayed_result["pass"], "findings": replayed_result["findings"]})
    )

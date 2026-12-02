"""Boundary check record. UNSIGNED: production receipt signing is off, and the Check API contract has no
field that returns a signed receipt. The record binds the exact policy, reply and result by SHA-256 so anyone
can replay the deterministic check offline (`npx @curbi/cli check --policy P --reply R`) and compare."""
from __future__ import annotations

import hashlib
import json
from datetime import datetime, timezone

RECORD_TYPE = "curbi.langchain.boundary-record.v1"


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


RECORD_FIELDS = frozenset({"object", "signed", "scope", "policy_sha256", "reply_sha256", "result_sha256", "pass",
                           "findings", "record_trust", "checked_at"})


def verify_record(record: dict, policy: dict, reply: str, replayed_result: dict) -> bool:
    """Offline verification for a stranger: replay the same check (same policy, same reply), then pass the replayed
    CheckResult here. True only when the record is exactly an unsigned boundary record (no field added or missing,
    fixed object, signed False, fixed scope), its hashes bind this policy and reply, and its STORED verdict (pass,
    findings, record_trust, result_sha256) equals the replayed one. The unsigned checked_at value is outside replay verification."""
    try:
        if not isinstance(record, dict) or set(record) != RECORD_FIELDS:
            return False
        replay = {"pass": replayed_result["pass"], "findings": replayed_result["findings"]}
        if not isinstance(replay["pass"], bool) or not isinstance(replay["findings"], list):
            return False
        return (
            record["object"] == RECORD_TYPE
            and record["signed"] is False
            and record["scope"] == "final_reply_boundary_check_only"
            and record["policy_sha256"] == digest(policy)
            and record["reply_sha256"] == digest(reply)
            and canonical({"pass": record["pass"], "findings": record["findings"]}) == canonical(replay)
            and record["result_sha256"] == digest(replay)
            and record["record_trust"] == replayed_result.get("recordTrust")
        )
    except (KeyError, TypeError, AttributeError):
        return False

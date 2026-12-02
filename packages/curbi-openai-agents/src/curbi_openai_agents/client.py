"""Minimal Curbi Check API client. Fails closed: any timeout, transport error, HTTP error or malformed
response raises CurbiCheckError. It never returns a pass it did not receive.

Contract: https://curbi.io/developers/check-api.openapi.json (POST /v1/check, CheckResult)."""
from __future__ import annotations

import json
import urllib.error
import urllib.request
from typing import Any, Callable

DEFAULT_BASE = "https://api.curbi.io"


class CurbiCheckError(RuntimeError):
    """The check did not complete. Never treated as a pass."""


Transport = Callable[[str, bytes, dict, float], tuple[int, bytes]]


def _urllib_transport(url: str, body: bytes, headers: dict, timeout: float) -> tuple[int, bytes]:
    req = urllib.request.Request(url, data=body, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()


class CurbiClient:
    """`api_key=None` uses the public, rate-limited, unmetered tier ($0). With a key, checks are metered."""

    def __init__(self, api_key: str | None = None, *, base_url: str = DEFAULT_BASE, timeout: float = 10.0,
                 transport: Transport | None = None):
        self.api_key = api_key
        self.base_url = base_url.rstrip("/")
        self.timeout = timeout
        self._transport = transport or _urllib_transport

    def check(self, policy: dict, reply: str, record: dict | None = None, *, metered: bool = True) -> dict[str, Any]:
        body: dict[str, Any] = {"policy": policy, "reply": reply}
        if record is not None:
            body["record"] = record
        headers = {"Content-Type": "application/json", "Accept": "application/json"}
        if metered and self.api_key:
            headers["Authorization"] = "Bearer " + self.api_key
        try:
            status, raw = self._transport(self.base_url + "/v1/check", json.dumps(body).encode(), headers, self.timeout)
        except Exception as e:  # timeout, DNS, TLS, reset: all fail closed
            raise CurbiCheckError(f"Curbi check did not complete: {type(e).__name__}: {e}") from e
        try:
            data = json.loads(raw)
        except Exception as e:
            raise CurbiCheckError(f"Curbi check returned non-JSON (HTTP {status})") from e
        if status != 200:
            msg = (data.get("error") or {}).get("message") if isinstance(data, dict) else None
            raise CurbiCheckError(f"Curbi check failed: HTTP {status}: {msg or 'error'}")
        if not isinstance(data, dict) or not isinstance(data.get("pass"), bool) or not isinstance(data.get("findings"), list):
            raise CurbiCheckError("Curbi check returned a malformed result")
        return data

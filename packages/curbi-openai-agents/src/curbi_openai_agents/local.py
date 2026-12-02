"""LocalChecker: the pinned open-source Curbi checker (curbi-check checker/check-api.js, MIT) run in an embedded
V8 engine. Same code, same regex engine as the hosted Check API, so verdicts match by construction. No network,
no API key, $0. Used for advisory checks; the boundary check stays on the hosted API."""
from __future__ import annotations

import hashlib
import json
import threading
from importlib.resources import files

from .client import CurbiCheckError

_BOOT = """
var __mods={};
function __define(n,s){__mods[n]=s;}
function require(n){var k=n.replace('./','');if(!(k in __mods))throw new Error('module not vendored: '+n);
 var m={exports:{}};(new Function('module','exports','require',__mods[k]))(m,m.exports,require);return m.exports;}
if(typeof TextEncoder==='undefined'){globalThis.TextEncoder=function(){};TextEncoder.prototype.encode=function(s){
 var u=unescape(encodeURIComponent(s)),a=new Uint8Array(u.length);for(var i=0;i<u.length;i++)a[i]=u.charCodeAt(i);return a;};}
if(typeof TextDecoder==='undefined'){globalThis.TextDecoder=function(){};TextDecoder.prototype.decode=function(a){
 var s='';for(var i=0;i<a.length;i++)s+=String.fromCharCode(a[i]);return decodeURIComponent(escape(s));};}
"""


def _vendored() -> tuple[dict, dict[str, str]]:
    base = files("curbi_openai_agents").joinpath("_checker")
    pin = json.loads(base.joinpath("PIN.json").read_text())
    srcs = {}
    for name, entry in pin["files"].items():
        data = base.joinpath(name).read_bytes()
        if not isinstance(entry, dict) or hashlib.sha256(data).hexdigest() != entry.get("sha256"):
            raise CurbiCheckError(f"vendored checker {name} does not match its pinned SHA-256")
        srcs[name] = data.decode("utf-8")
    return pin, srcs


class LocalChecker:
    """`check(policy, reply, record)` returns the same CheckResult the hosted API returns for that input."""

    def __init__(self):
        try:
            from py_mini_racer import MiniRacer
        except ImportError as e:
            raise CurbiCheckError("LocalChecker needs the 'mini-racer' package") from e
        self.pin, srcs = _vendored()
        self._ctx = MiniRacer()
        self._lock = threading.Lock()
        self._ctx.eval(_BOOT)
        for name, src in srcs.items():
            self._ctx.eval(f"__define({json.dumps(name)},{json.dumps(src)})")
        self._ctx.eval("var __api=require('./check-api.js');"
                       "function __run(b){try{return JSON.stringify({ok:__api.runCheck(JSON.parse(b))})}"
                       "catch(e){return JSON.stringify({error:String(e&&e.message||e)})}}")

    @property
    def version(self) -> str:
        return self.pin["commit"]

    def check(self, policy: dict, reply: str, record: dict | None = None, *, metered: bool = False) -> dict:
        body = {"policy": policy, "reply": reply, **({"record": record} if record is not None else {})}
        try:
            with self._lock:
                out = json.loads(self._ctx.call("__run", json.dumps(body)))
        except Exception as e:  # engine failure fails closed
            raise CurbiCheckError(f"local check did not complete: {type(e).__name__}: {e}") from e
        if "error" in out:
            raise CurbiCheckError(f"local check rejected the input: {out['error']}")
        result = out["ok"]
        if not isinstance(result.get("pass"), bool) or not isinstance(result.get("findings"), list):
            raise CurbiCheckError("local check returned a malformed result")
        return result

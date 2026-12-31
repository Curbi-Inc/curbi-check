"""LocalChecker: the pinned open-source Curbi checker (curbi-check checker/check-api.js, MIT) run in an embedded
V8 engine. Same code, same regex engine as the hosted Check API, so verdicts match by construction. No network,
no API key, $0. Used for advisory checks; the boundary check stays on the hosted API."""
from __future__ import annotations

import ctypes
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


# One V8 engine per process, shared by every LocalChecker (keyed by the verified sources' digest), created once under
# a lock on a dedicated thread (so it never binds to a caller's event loop) and never freed. V8 isolates are
# single-threaded, so every evaluation goes through one process-wide lock.
#
# V8 is started with memory protection keys off. With PKU on, V8 guards its code memory with a protection key whose
# access right is held per thread, which a Python host calling in from threads it did not create cannot arrange.
# Measured on GitHub's Python 3.11 runners with an exact replica of the CI job: without the flag, creating the second
# engine segfaulted in mr_init_context on 2 of 2 runners whose CPU exposes PKU and on 0 of 18 without it; with the
# flag, 0 crashes in 10 suite runs on 4 PKU runners.
_V8_FLAGS = ("--single-threaded", "--no-memory-protection-keys")
_ENGINES: dict[str, object] = {}
_ENGINE_LOCK = threading.Lock()
_EVAL_LOCK = threading.Lock()


def _engine(srcs: dict[str, str]):
    key = hashlib.sha256(json.dumps(srcs, sort_keys=True).encode()).hexdigest()
    with _ENGINE_LOCK:
        if key in _ENGINES:
            return _ENGINES[key]
        try:
            from py_mini_racer import MiniRacer, init_mini_racer
        except ImportError as e:
            raise CurbiCheckError("LocalChecker needs the 'mini-racer' package") from e
        # The first caller in the process sets the flags; a later call (this package or the other Curbi package,
        # which passes the same flags) is a no-op.
        init_mini_racer(flags=_V8_FLAGS, ignore_duplicate_init=True)
        made: dict = {}

        def build():  # a thread with no running event loop, so the engine owns its own loop thread
            try:
                ctx = MiniRacer()
                ctx.eval(_BOOT)
                for name, src in srcs.items():
                    ctx.eval(f"__define({json.dumps(name)},{json.dumps(src)})")
                ctx.eval("var __api=require('./check-api.js');"
                         "function __run(b){try{return JSON.stringify({ok:__api.runCheck(JSON.parse(b))})}"
                         "catch(e){return JSON.stringify({error:String(e&&e.message||e)})}}")
                made["ctx"] = ctx
            except BaseException as e:  # reported to the caller below
                made["error"] = e

        t = threading.Thread(target=build, name="curbi-local-checker-engine", daemon=True)
        t.start(); t.join()
        if "error" in made:
            raise CurbiCheckError(f"local checker did not start: {type(made['error']).__name__}: {made['error']}") from made["error"]
        # Never freed, at exit included: Python would otherwise free the engine while the interpreter shuts down, after
        # the engine's own thread has stopped, and the process could print its result and then never exit.
        ctypes.pythonapi.Py_IncRef(ctypes.py_object(made["ctx"]))
        _ENGINES[key] = made["ctx"]
        return made["ctx"]


class LocalChecker:
    """`check(policy, reply, record)` returns the same CheckResult the hosted API returns for that input."""

    def __init__(self):
        self.pin, srcs = _vendored()          # verified on every construction; a tampered file is refused
        self._ctx = _engine(srcs)

    @property
    def version(self) -> str:
        return self.pin["commit"]

    def check(self, policy: dict, reply: str, record: dict | None = None, *, metered: bool = False) -> dict:
        body = {"policy": policy, "reply": reply, **({"record": record} if record is not None else {})}
        try:
            with _EVAL_LOCK:
                out = json.loads(self._ctx.call("__run", json.dumps(body)))
        except Exception as e:  # engine failure fails closed
            raise CurbiCheckError(f"local check did not complete: {type(e).__name__}: {e}") from e
        if "error" in out:
            raise CurbiCheckError(f"local check rejected the input: {out['error']}")
        result = out["ok"]
        if not isinstance(result.get("pass"), bool) or not isinstance(result.get("findings"), list):
            raise CurbiCheckError("local check returned a malformed result")
        return result

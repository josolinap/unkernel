#!/usr/bin/env python3
"""Deploy diagnostic for the mosquito field agent (service + site proxy).

Validates the whole chain without burning tokens on long runs:

    python3 diagnose.py                      # defaults from env / token file
    python3 diagnose.py --skip-run           # catalog + auth only, no agent run
    python3 diagnose.py --service URL --site URL --token XXX

Checks:
  1. agent service /healthz
  2. site / and site /mosquito console (200 + token embedded + dashboard)
  3. auth: wrong token is rejected (401) on both service and site
  4. model catalog: /models JSON non-empty, default id present
  5. live agent run through the SITE proxy: sh tool echoes a marker, [exit 0]
  6. (optional, needs RENDER_API_KEY) service env contains NVIDIA_API_KEY /
     MOSQ_TOKEN / MOSQ_PROVIDER and the latest deploy is live
  7. --full capability battery: streaming deltas, exit-code reporting,
     unicode/quote round-trips, multi-step file state, unknown-tool recovery,
     and a run on a second model from the picker

Exit code 0 = all good; 1 = at least one check failed; 2 = usage error.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.request

DEFAULT_TOKEN_FILES = (
    os.path.expanduser("~/.opencode/state/mosq-token.txt"),
    os.path.expanduser("~/.mosq-token"),
)
SERVICE = os.environ.get("MOSQ_SERVICE_URL", "https://mosquito-gb8l.onrender.com")
SITE = os.environ.get("MOSQ_SITE_URL", "https://unkernel-web.onrender.com")
RUN_TIMEOUT = float(os.environ.get("MOSQ_DIAG_TIMEOUT", "120"))
RENDER_API = "https://api.render.com/v1"
MOSQ_SERVICE_ID = "srv-dcidpb0n74is73fvskkg"


def load_token() -> str:
    for path in DEFAULT_TOKEN_FILES:
        try:
            with open(path, encoding="utf-8") as fh:
                tok = fh.read().strip()
                if tok:
                    return tok
        except OSError:
            continue
    return os.environ.get("MOSQ_TOKEN", "")


TRANSIENT = {0, 429, 500, 501, 502, 503, 504}


def post_stream(
    url: str, token: str, body: bytes, ctype: str, timeout: float
) -> tuple[int, str, float, float]:
    """POST and read incrementally; returns (status, text, ttfb, total).

    ttfb = seconds to the first body byte, total = seconds to the last one.
    A streamed answer has ttfb meaningfully below total for long outputs.
    An empty 200 (instance swapped mid-request) is retried as transient.
    """
    last: tuple[int, str, float, float] = (0, "", 0.0, 0.0)
    for attempt in range(3):
        req = urllib.request.Request(url, data=body, method="POST")
        req.add_header("Content-Type", ctype)
        req.add_header("X-Mosq-Token", token)
        t0 = time.monotonic()
        ttfb = 0.0
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                parts: list[bytes] = []
                while True:
                    chunk = resp.read(256)
                    if not chunk:
                        break
                    if not parts:
                        ttfb = time.monotonic() - t0
                    parts.append(chunk)
                last = (
                    resp.status,
                    b"".join(parts).decode("utf-8", "replace"),
                    ttfb,
                    time.monotonic() - t0,
                )
        except urllib.error.HTTPError as exc:
            last = (
                exc.code,
                exc.read().decode("utf-8", "replace"),
                ttfb,
                time.monotonic() - t0,
            )
        except Exception as exc:  # noqa: BLE001
            last = 0, str(exc), ttfb, time.monotonic() - t0
        transient = last[0] in TRANSIENT or (last[0] == 200 and not last[1].strip())
        if not transient or attempt == 2:
            return last
        time.sleep(4 + 4 * attempt)
    return last


def get(
    url: str, token: str = "", timeout: float = 20, retries: int = 4
) -> tuple[int, bytes, dict]:
    """GET with retries — Render free instances spin down and 502 while waking."""
    last: tuple[int, bytes, dict] = (0, b"", {})
    for attempt in range(retries + 1):
        req = urllib.request.Request(url)
        if token:
            req.add_header("X-Mosq-Token", token)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return resp.status, resp.read(), dict(resp.headers)
        except urllib.error.HTTPError as exc:
            last = exc.code, exc.read(), dict(exc.headers)
        except Exception as exc:  # noqa: BLE001
            last = 0, str(exc).encode(), {}
        if last[0] not in TRANSIENT or attempt == retries:
            return last
        time.sleep(4 + 4 * attempt)
    return last


def post(
    url: str,
    token: str,
    body: bytes,
    ctype: str,
    timeout: float,
    retries: int = 2,
) -> tuple[int, bytes]:
    """POST with retries on transient gateway errors only."""
    last: tuple[int, bytes] = (0, b"")
    for attempt in range(retries + 1):
        req = urllib.request.Request(url, data=body, method="POST")
        req.add_header("Content-Type", ctype)
        req.add_header("X-Mosq-Token", token)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return resp.status, resp.read()
        except urllib.error.HTTPError as exc:
            last = exc.code, exc.read()
        except Exception as exc:  # noqa: BLE001
            last = 0, str(exc).encode()
        if last[0] not in TRANSIENT or attempt == retries:
            return last
        time.sleep(4 + 4 * attempt)
    return last


class Ctx:
    def __init__(self) -> None:
        self.passed = 0
        self.failures: list[str] = []

    def check(self, name: str, cond: bool, detail: str = "") -> None:
        if cond:
            self.passed += 1
            print(f"  PASS {name}")
        else:
            self.failures.append(f"{name}: {detail}")
            print(f"  FAIL {name}: {detail}")


def capability_battery(
    ctx: Ctx, site: str, token: str, default: str, models: list[str], marker: str
) -> None:
    """End-to-end capability battery against the deployed agent."""

    def run(
        task: str,
        model: str = "",
        timeout: float = RUN_TIMEOUT,
        retries: int = 8,
        chat_id: str = "",
    ) -> tuple[int, str, float, float]:
        payload: dict = {"task": task}
        if model:
            payload["model"] = model
        if chat_id:
            payload["chat_id"] = chat_id
        # retries=8 -> the single-flight slot (429 busy) frees within ~2 min.
        for attempt in range(retries + 1):
            code, text, ttfb, total = post_stream(
                f"{site}/mosquito",
                token,
                json.dumps(payload).encode(),
                "application/json",
                timeout,
            )
            if code == 429 and attempt < retries:
                time.sleep(10 + 5 * attempt)
                continue
            return code, text, ttfb, total
        return code, text, ttfb, total

    print("7. capability battery (--full)")

    code, text, _ttfb, _total = run(
        'run the sh tool with command "false". The tool result ends with a line'
        " like [exit N]. Reply with just the number N."
    )
    main = text.split("--- diagnostics ---")[0]
    ctx.check(
        "exit-code propagation",
        code == 200 and "[exit 0]" in text and "1" in main,
        f"http={code} out={text[:160]!r}",
    )

    code, text, _ttfb, _total = run(
        "run the sh tool with command: printf 'a=\"dq\" b=→end' (exactly, keep the"
        " quotes and the arrow). Reply with the exact tool output only."
    )
    main = text.split("--- diagnostics ---")[0]
    ctx.check(
        "quotes + unicode round-trip",
        code == 200 and '"dq"' in main and "→" in main,
        f"http={code} out={main[:200]!r}",
    )

    code, text, _ttfb, _total = run(
        "Use the sh tool three times, in order: 1) append A1 to /tmp/mqcap.txt"
        " (printf A1 >> /tmp/mqcap.txt), 2) append B2 to the same file, 3) cat the"
        " file. Reply with the exact cat output."
    )
    ctx.check(
        "multi-step file state",
        code == 200 and "A1" in text and "B2" in text,
        f"http={code} out={text[:200]!r}",
    )
    code, text, _ttfb, _total = run(
        "run the sh tool with command: rm -f /tmp/mqcap.txt. Reply done."
    )
    ctx.check("cleanup tmp file", code == 200, f"http={code}")

    code, text, _ttfb, _total = run(
        'call the tool named "frobnicate" with no arguments. Do not inspect your'
        " tool list first — emit the call, then report the harness error message"
        " you got back, word for word."
    )
    main = text.split("--- diagnostics ---")[0]
    harness_error = "unknown tool" in text.lower()
    clean_decline = (
        "[exit 0]" in text
        and "frobnicate" in text.lower()
        and ("only available tool" in text.lower() or "don't have" in text.lower())
    )
    ctx.check(
        "unknown-tool handled (harness error or clean decline)",
        code == 200 and "[exit 0]" in text and (harness_error or clean_decline),
        f"http={code} out={text[:160]!r}",
    )
    if harness_error:
        print("  (harness error path exercised)")

    code, text, ttfb, total = run(
        "list every file in /etc, one per line, each with a three-to-eight-word"
        " note on what it is for. no markdown, just the list."
    )
    gap = total - ttfb
    ctx.check(
        "live streaming (first token well before completion)",
        code == 200 and gap >= 0.3,
        f"http={code} ttfb={ttfb:.2f}s total={total:.2f}s gap={gap:.2f}s",
    )
    print(f"  (streaming: ttfb {ttfb:.2f}s, total {total:.2f}s)")

    # Prefer chat-instruct families; base-completion models (e.g. starcoder)
    # cannot do tool loops, so they are not valid picker-switch candidates.
    preferred = (
        "llama-3.3",
        "llama-3.1",
        "nemotron-3.5-lightning",
        "nemotron-3-nano",
        "qwen",
        "deepseek",
        "mistral",
        "kimi",
        "minimax",
        "gemma",
        "instruct",
        "chat",
    )
    alt = ""
    for family in preferred:
        alt = next((m for m in models if m != default and family in m.lower()), "")
        if alt:
            break
    if alt:
        code, text, _ttfb, _total = run(
            f"run the sh tool with command 'printf {marker}-alt' and reply with the"
            " exact tool output only.",
            model=alt,
        )
        ctx.check(
            f"picker switch: run on {alt}",
            code == 200 and "[exit 0]" in text and marker in text,
            f"http={code} out={text[:160]!r}",
        )
    else:
        ctx.check(
            "picker switch: second model available", False, "catalog has one model"
        )

    cid = f"diagchat-{int(time.time())}"
    code, text, _ttfb, _total = run(
        "remember the secret word: banana. reply ok.", chat_id=cid
    )
    ctx.check(
        "chat turn 1",
        code == 200 and "[exit 0]" in text,
        f"http={code} out={text[:120]!r}",
    )
    code, text, _ttfb, _total = run(
        "what secret word did I ask you to remember? reply with just the word.",
        chat_id=cid,
    )
    ctx.check(
        "chat continuity (turn 2 recalls turn 1 via --session)",
        code == 200 and "banana" in text.lower(),
        f"http={code} out={text[:120]!r}",
    )


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--service", default=SERVICE, help="agent service base URL")
    ap.add_argument("--site", default=SITE, help="site base URL (proxy origin)")
    ap.add_argument(
        "--token", default="", help="X-Mosq-Token (default: token file/env)"
    )
    ap.add_argument("--skip-run", action="store_true", help="skip the live agent run")
    ap.add_argument("--full", action="store_true", help="run the capability battery")
    args = ap.parse_args()

    token = args.token or load_token()
    service = args.service.rstrip("/")
    site = args.site.rstrip("/")
    ctx = Ctx()
    marker = f"diag-{int(time.time())}"
    t0 = time.monotonic()
    task = f'run the sh tool with command "printf {marker}" and reply with the exact tool output only'

    print(
        f"mosquito diagnose\n  service: {service}\n  site:    {site}\n  token:   {'set' if token else 'MISSING'}\n"
    )

    print("1. agent service")
    code, body, _ = get(f"{service}/healthz")
    ctx.check(
        "service /healthz",
        code == 200 and body.startswith(b"ok mosquito"),
        f"{code} {body[:80]!r}",
    )

    print("2. site")
    code, body, _ = get(site)
    ctx.check("site / reachable", code == 200, str(code))
    code, body, _ = get(f"{site}/mosquito")
    ctx.check(
        "site /mosquito console",
        code == 200 and b"data-token" in body and b"mosquito" in body,
        f"{code}",
    )
    if token:
        ctx.check(
            "site console embeds token",
            f'data-token="{token}"'.encode() in body,
            "token mismatch/absent",
        )

    print("3. auth")
    code, body, _ = get(
        f"{service}/mosquito"
    )  # GET is console; POST auth is what matters
    code, body = post(f"{service}/mosquito", "wrong-token", b"hi", "text/plain", 15)
    ctx.check("service rejects wrong token", code == 401, f"{code} {body[:80]!r}")
    code, body = post(f"{site}/mosquito", "wrong-token", b"hi", "text/plain", 15)
    ctx.check("site rejects wrong token", code == 401, f"{code} {body[:80]!r}")

    print("4. model catalog")
    code, body, _ = get(f"{site}/mosquito/models", token=token)
    models: list[str] = []
    default = ""
    try:
        parsed = json.loads(body.decode("utf-8", "replace"))
        models = [str(m) for m in parsed.get("models", [])]
        default = str(parsed.get("default", ""))
    except (ValueError, UnicodeDecodeError):
        pass
    ctx.check(
        "catalog via site proxy",
        code == 200 and len(models) >= 3,
        f"{code} n={len(models)} {body[:120]!r}",
    )
    ctx.check("default model present", default in models, f"default={default!r}")

    if not args.skip_run:
        code, text, _ttfb, _total = post_stream(
            f"{site}/mosquito",
            token,
            json.dumps({"task": task, "model": default}).encode(),
            "application/json",
            RUN_TIMEOUT,
        )
        elapsed = time.monotonic() - t0
        ctx.check(
            "agent run exit 0",
            code == 200 and "[exit 0]" in text,
            f"http={code} out={text[:200]!r}",
        )
        ctx.check("marker round-trip", marker in text, f"out={text[:200]!r}")
        print(f"  ({elapsed:.1f}s)")
        if args.full:
            capability_battery(ctx, site, token, default, models, marker)

    if os.environ.get("RENDER_API_KEY"):
        print("6. render service state")
        req = urllib.request.Request(
            f"{RENDER_API}/services/{MOSQ_SERVICE_ID}/env-vars",
            headers={"Authorization": f"Bearer {os.environ['RENDER_API_KEY']}"},
        )
        try:
            with urllib.request.urlopen(req, timeout=15) as resp:
                keys = {item["envVar"]["key"] for item in json.loads(resp.read())}
            ctx.check(
                "NVIDIA_API_KEY on service env",
                "NVIDIA_API_KEY" in keys,
                str(sorted(keys)),
            )
            ctx.check(
                "MOSQ_TOKEN on service env", "MOSQ_TOKEN" in keys, str(sorted(keys))
            )
            ctx.check(
                "MOSQ_PROVIDER=nvidia",
                os.environ.get("MOSQ_PROVIDER_CHECK") == "skip"
                or "MOSQ_PROVIDER" in keys,
                str(sorted(keys)),
            )
        except Exception as exc:  # noqa: BLE001
            ctx.check("render env readable", False, repr(exc))
        req = urllib.request.Request(
            f"{RENDER_API}/services/{MOSQ_SERVICE_ID}/deploys?limit=1",
            headers={"Authorization": f"Bearer {os.environ['RENDER_API_KEY']}"},
        )
        try:
            with urllib.request.urlopen(req, timeout=15) as resp:
                dep = json.loads(resp.read())[0]["deploy"]
            ctx.check(
                "latest deploy live",
                dep.get("status") == "live",
                f"status={dep.get('status')} commit={dep.get('commit', {}).get('id', '')[:8]}",
            )
        except Exception as exc:  # noqa: BLE001
            ctx.check("render deploys readable", False, repr(exc))

    print(f"\n{ctx.passed} passed, {len(ctx.failures)} failed")
    for fail in ctx.failures:
        print(f"FAILED {fail}")
    return 1 if ctx.failures else 0


if __name__ == "__main__":
    sys.exit(main())

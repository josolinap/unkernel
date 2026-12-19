#!/usr/bin/env python3
"""A tiny HTTP face for mosquito (the no-libc field agent binary).

Routes:
    GET  /healthz    liveness: "ok mosquito <version>"
    GET  /models     JSON {"models": [...], "default": ...} from the NIM API
    GET  /           the console page (streams the run into a <pre>)
    POST /mosquito   body = task text (or JSON {"task": ..., "model": ...,
                     "chat_id": ...}); a chat_id keeps the conversation in a
                     per-chat --session file so turns remember each other;
                     the response is a chunked text stream of the agent's
                     live output (the binary runs with --stream, so the final
                     answer arrives as it is generated), ending with a line
                     "[exit N]".

Auth: when MOSQ_TOKEN is set, every POST must carry a matching
X-Mosq-Token header. The console page embeds the token (this is the owner's
page — anyone with the URL may run the agent), so the picker works out of the
box.

The agent executes shell commands as the user running this wrapper. On the
Render demo that user lives inside the service container, so the container is
the boundary. On a host install (host/install.sh) the wrapper runs as root on
the machine itself: the model sees the host's processes, interfaces,
filesystems, services and containers — that is the point of the field agent.
Keep MOSQ_TOKEN secret either way. The NIM key lives only in the service
environment (NVIDIA_API_KEY); it is never sent to the browser.
"""

from __future__ import annotations

import json
import os
import subprocess
import threading
import time
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

BIN = os.environ.get("MOSQ_BIN", "/usr/local/bin/mosquito")
TOKEN = os.environ.get("MOSQ_TOKEN", "")
PROVIDER = os.environ.get("MOSQ_PROVIDER", "nvidia")
MODEL = os.environ.get("MOSQ_MODEL", "")
NIM_BASE = os.environ.get("MOSQ_NIM_BASE", "https://integrate.api.nvidia.com/v1")
TASK_MAX = 8 * 1024
MODEL_RE = set("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789/._:-")

BUSY = threading.Semaphore(1)
MODELS_CACHE: tuple[float, list[str]] | None = None
MODELS_TTL = 600.0

# Fallback picker contents when the NIM catalog cannot be fetched.
FALLBACK_MODELS = [
    "nvidia/nemotron-3-ultra-550b-a55b",
    "meta/llama-3.3-70b-instruct",
    "qwen/qwen2.5-coder-32b-instruct",
    "deepseek-ai/deepseek-r1",
]

# The console UI is modular: page.html + chat.css + chat.js in ui/ (the same
# files web/server/mosquito.ts is generated from). The models URL differs per
# deployment: "/models" here, "/mosquito/models" on the site.
UI_DIR = Path(__file__).resolve().parent / "ui"


def _ui(name: str) -> str:
    try:
        return (UI_DIR / name).read_text(encoding="utf-8")
    except OSError:
        return ""


PAGE = (
    _ui("page.html")
    .replace("/*__CSS__*/", _ui("chat.css"))
    .replace("//__JS__", _ui("chat.js"))
    .replace("__MODELS_URL__", "/models")
)
CHAT_DIR = "/tmp/mosquito-chats"
CHAT_KEEP = 800 * 1024  # stay well below mosquito's 1 MiB history cap


def chat_session_path(chat_id: str) -> str:
    """A per-conversation session file for mosquito --session (id sanitized)."""
    safe = "".join(c for c in chat_id if c in MODEL_RE)[:64]
    path = f"{CHAT_DIR}/{safe}.json"
    try:
        if os.path.getsize(path) > CHAT_KEEP:
            os.unlink(path)  # start fresh rather than overflow the history cap
    except OSError:
        pass
    return path


def agent_cmd(model: str = "", chat_id: str = "") -> list[str]:
    cmd = [BIN, "--provider", PROVIDER, "--stream"]
    chosen = model or MODEL
    if chosen:
        cmd += ["--model", chosen]
    if chat_id:
        try:
            os.makedirs(CHAT_DIR, exist_ok=True)
        except OSError:
            pass
        cmd += ["--session", chat_session_path(chat_id)]
    return cmd


def nim_models() -> list[str]:
    """Chat-capable model ids from the NIM catalog (cached), with fallback."""
    global MODELS_CACHE
    now = time.monotonic()
    if MODELS_CACHE and now - MODELS_CACHE[0] < MODELS_TTL:
        return MODELS_CACHE[1]
    models: list[str] = []
    try:
        req = urllib.request.Request(
            f"{NIM_BASE}/models",
            headers={"Authorization": f"Bearer {os.environ.get('NVIDIA_API_KEY', '')}"},
        )
        with urllib.request.urlopen(req, timeout=10) as resp:
            data = json.loads(resp.read().decode("utf-8", "replace"))
        skip = (
            "embed",
            "rerank",
            "guard",
            "clip",
            "ocr",
            "speech",
            "audio",
            "diffusion",
            "stable-",
            "yolo",
            "vit",
            "nemoretriever",
            "paddle",
            "deplot",
            "neva",
            "vila",
            "sdxl",
            "tts",
            "asr",
            "moderation",
            "pii",
            "video",
            "image",
            "vision",
            "safety",
            "retina",
            "depth",
            "segformer",
            "detr",
            "instella",
            "flux",
            "whisper",
        )
        for item in data.get("data", []):
            mid = str(item.get("id", ""))
            if not mid or any(s in mid.lower() for s in skip):
                continue
            models.append(mid)
        models.sort()
    except Exception:
        models = []
    if not models:
        models = list(FALLBACK_MODELS)
    default = MODEL or FALLBACK_MODELS[0]
    if default not in models:
        models.insert(0, default)
    MODELS_CACHE = (now, models)
    return models


def run_agent(task: bytes, model: str, sink, chat_id: str = "") -> None:
    """Run the binary once, streaming its stdout through sink(bytes).

    stderr (diagnostics: retries, HTTP errors) is captured and appended after
    stdout so failures are visible in the stream too.
    """
    try:
        p = subprocess.Popen(
            agent_cmd(model, chat_id) + [task.decode("utf-8", "replace")],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
    except OSError as exc:
        sink(f"mosquito: cannot spawn {BIN}: {exc}\n[exit 127]\n".encode())
        return
    assert p.stdout is not None and p.stderr is not None
    errbuf = bytearray()

    def drain_err() -> None:
        try:
            while True:
                chunk = os.read(p.stderr.fileno(), 4096)
                if not chunk:
                    break
                errbuf.extend(chunk[-4096:])
        except OSError:
            pass

    threading.Thread(target=drain_err, daemon=True).start()
    fd = p.stdout.fileno()
    try:
        while True:
            chunk = os.read(fd, 4096)
            if not chunk:
                break
            sink(chunk)  # raises OSError when the client is gone (Stop/abort)
        code = p.wait()
    except OSError:
        # Client disconnected: kill the agent so the slot frees immediately.
        p.kill()
        p.wait()
        return
    except BaseException:
        p.kill()
        code = 124
        sink(b"\n[timeout]\n")
    if errbuf:
        sink(b"\n--- diagnostics ---\n")
        sink(bytes(errbuf[-4096:]))
    sink(f"\n[exit {code}]\n".encode())


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):  # silence the access log
        pass

    def _send(
        self, status: int, body: bytes, ctype: str = "text/plain; charset=utf-8"
    ) -> None:
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _authorized(self) -> bool:
        return not TOKEN or self.headers.get("X-Mosq-Token") == TOKEN

    def do_GET(self):
        parts = self.path.split("?", 1)
        path = parts[0]
        if path == "/healthz":
            self._send(200, b"ok mosquito\n")
        elif path == "/models":
            body = json.dumps(
                {"models": nim_models(), "default": MODEL or FALLBACK_MODELS[0]}
            ).encode()
            self._send(200, body, "application/json")
        elif path == "/":
            tok = (
                TOKEN.replace("&", "&amp;").replace('"', "&quot;").replace("<", "&lt;")
            )
            page = PAGE.replace(
                '<html lang="en">',
                '<html lang="en" data-token="' + tok + '">',
                1,
            )
            self._send(200, page.encode("utf-8"), "text/html; charset=utf-8")
        else:
            self._send(404, b"not found\n")

    def do_POST(self):
        parts = self.path.split("?", 1)
        path = parts[0]
        if path not in ("/mosquito", "/run"):
            self._send(404, b"not found\n")
            return
        if not self._authorized():
            self._send(401, b"mosquito: bad or missing X-Mosq-Token\n")
            return
        model = ""
        chat_id = ""
        if len(parts) > 1:
            for kv in parts[1].split("&"):
                if kv.startswith("model="):
                    model = urllib.parse.unquote(kv[6:])
                elif kv.startswith("chat_id="):
                    chat_id = urllib.parse.unquote(kv[8:])
        try:
            n = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            n = 0
        raw = self.rfile.read(n) if n > 0 else b""
        if "json" in (self.headers.get("Content-Type") or ""):
            try:
                parsed = json.loads(raw.decode("utf-8", "replace"))
                if isinstance(parsed, dict):
                    raw = str(parsed.get("task", "")).encode()
                    model = str(parsed.get("model", "") or model)
                    chat_id = str(parsed.get("chat_id", "") or chat_id)
            except (ValueError, UnicodeDecodeError):
                pass
        task = raw.strip()
        model = "".join(c for c in model if c in MODEL_RE)[:128]
        chat_id = "".join(c for c in chat_id if c in MODEL_RE)[:64]
        if not task:
            self._send(400, b"mosquito: empty task\n")
            return
        if len(task) > TASK_MAX:
            self._send(413, b"mosquito: task too long\n")
            return
        if not BUSY.acquire(blocking=False):
            self._send(429, b"mosquito: busy, retry in a moment\n")
            return
        try:
            self.send_response(200)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Transfer-Encoding", "chunked")
            self.end_headers()

            def sink(chunk: bytes) -> None:
                try:
                    self.wfile.write(b"%x\r\n" % len(chunk) + chunk + b"\r\n")
                    self.wfile.flush()
                except OSError:
                    pass

            run_agent(task, model, sink, chat_id)
            self.wfile.write(b"0\r\n\r\n")
        finally:
            BUSY.release()


def main() -> None:
    port = int(os.environ.get("PORT", "10000"))
    bind = os.environ.get("MOSQ_BIND", "0.0.0.0")
    srv = ThreadingHTTPServer((bind, port), Handler)
    print(
        f"mosquito wrapper listening on {bind}:{port} (provider={PROVIDER})", flush=True
    )
    srv.serve_forever()


if __name__ == "__main__":
    main()

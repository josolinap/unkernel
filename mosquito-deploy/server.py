#!/usr/bin/env python3
"""A tiny HTTP face for mosquito (the no-libc field agent binary).

Routes:
    GET  /healthz    liveness: "ok mosquito <version>"
    GET  /models     JSON {"models": [...], "default": ...} from the NIM API
    GET  /           the console page (streams the run into a <pre>)
    POST /mosquito   body = task text (or JSON {"task": ..., "model": ...});
                     the response is a chunked text stream of the agent's
                     live output (the binary runs with --stream, so the final
                     answer arrives as it is generated), ending with a line
                     "[exit N]".

Auth: when MOSQ_TOKEN is set, every POST must carry a matching
X-Mosq-Token header. The console page embeds the token (this is the owner's
page — anyone with the URL may run the agent), so the picker works out of the
box.

The agent executes shell commands inside this container — keep MOSQ_TOKEN
secret and treat the container as the sandbox. The NIM key lives only in this
container's environment (NVIDIA_API_KEY); it is never sent to the browser.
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

PAGE = b"""<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>mosquito</title><style>
:root{color-scheme:dark}
body{margin:0;background:#0b0e14;color:#dbe2ef;font:14px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;display:flex;flex-direction:column;height:100vh}
header{padding:12px 16px;border-bottom:1px solid #1d2534;display:flex;gap:12px;align-items:baseline;flex-wrap:wrap}
h1{font-size:15px;margin:0;letter-spacing:.4px}h1 b{color:#7ee787}
header small{color:#5b6b85}
main{flex:1;display:flex;flex-direction:column;min-height:0;padding:12px 16px;gap:8px}
textarea{background:#101623;color:#dbe2ef;border:1px solid #1d2534;border-radius:8px;padding:10px;min-height:88px;resize:vertical;font:inherit}
.row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
input,select{background:#101623;color:#dbe2ef;border:1px solid #1d2534;border-radius:8px;padding:8px 10px;font:inherit;max-width:340px}
button{background:#175838;border:1px solid #2ea367;color:#d8ffe8;border-radius:8px;padding:8px 18px;font:inherit;cursor:pointer}
button:disabled{opacity:.5;cursor:default}
pre{flex:1;margin:0;background:#0d121c;border:1px solid #1d2534;border-radius:8px;padding:12px;overflow:auto;white-space:pre-wrap;word-break:break-word}
label{color:#5b6b85;font-size:12px}
</style></head><body>
<header><h1>mos<b>quito</b></h1><small>remote-brain field agent &middot; NVIDIA NIM &middot; one static no-libc binary</small></header>
<main>
<textarea id="task" placeholder="task for the agent, e.g. check disk usage under /var and summarise"></textarea>
<div class="row"><button id="go">Run</button><span id="st" style="color:#5b6b85"></span>
<span style="flex:1"></span><label>model</label><select id="model"><option>loading...</option></select>
<label>token</label><input id="tok" type="password" placeholder="X-Mosq-Token"></div>
<pre id="out">output</pre></main>
<script>
const $=id=>document.getElementById(id);
let TOKEN="";
try{TOKEN=document.documentElement.dataset.token||""}catch(e){}
$("tok").value=TOKEN||localStorage.getItem("mosq-token")||"";
$("tok").oninput=()=>localStorage.setItem("mosq-token",$("tok").value);
fetch("/models").then(r=>r.json()).then(j=>{
  const sel=$("model"); sel.innerHTML="";
  for(const m of j.models||[]){const o=document.createElement("option");o.value=m;o.textContent=m;sel.appendChild(o);}
  if(j.default)sel.value=j.default;
}).catch(()=>{$("model").innerHTML="<option>default</option>";});
$("go").onclick=run;
$("task").addEventListener("keydown",e=>{if((e.metaKey||e.ctrlKey)&&e.key==="Enter")run()});
async function run(){
  const task=$("task").value.trim(); if(!task)return;
  $("go").disabled=true;$("st").textContent="running...";$("out").textContent="";
  try{
    const res=await fetch("/mosquito",{method:"POST",headers:{"content-type":"application/json","x-mosq-token":$("tok").value},
      body:JSON.stringify({task,model:$("model").value})});
    if(!res.ok){$("out").textContent=await res.text();$("st").textContent="HTTP "+res.status;return;}
    const rd=res.body.getReader(),dec=new TextDecoder();let s="";
    for(;;){const{done,value}=await rd.read();if(done)break;s+=dec.decode(value,{stream:true});$("out").textContent=s;$("out").scrollTop=$("out").scrollHeight;}
    const m=s.match(/\\[exit (\\d+)\\]\\s*$/);$("st").textContent=m?("exit "+m[1]):"done";
  }catch(e){$("out").textContent=String(e);$("st").textContent="error";}
  finally{$("go").disabled=false;}
}
</script></body></html>
"""


def agent_cmd(model: str = "") -> list[str]:
    cmd = [BIN, "--provider", PROVIDER, "--stream"]
    chosen = model or MODEL
    if chosen:
        cmd += ["--model", chosen]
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


def run_agent(task: bytes, model: str, sink) -> None:
    """Run the binary once, streaming its stdout through sink(bytes).

    stderr (diagnostics: retries, HTTP errors) is captured and appended after
    stdout so failures are visible in the stream too.
    """
    try:
        p = subprocess.Popen(
            agent_cmd(model) + [task.decode("utf-8", "replace")],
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
            sink(chunk)
        code = p.wait()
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
                b'<html lang="en">',
                b'<html lang="en" data-token="' + tok.encode() + b'">',
                1,
            )
            self._send(200, page, "text/html; charset=utf-8")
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
        if len(parts) > 1:
            for kv in parts[1].split("&"):
                if kv.startswith("model="):
                    model = urllib.parse.unquote(kv[6:])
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
            except (ValueError, UnicodeDecodeError):
                pass
        task = raw.strip()
        model = "".join(c for c in model if c in MODEL_RE)[:128]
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

            run_agent(task, model, sink)
            self.wfile.write(b"0\r\n\r\n")
        finally:
            BUSY.release()


def main() -> None:
    port = int(os.environ.get("PORT", "10000"))
    srv = ThreadingHTTPServer(("0.0.0.0", port), Handler)
    print(f"mosquito wrapper listening on :{port} (provider={PROVIDER})", flush=True)
    srv.serve_forever()


if __name__ == "__main__":
    main()

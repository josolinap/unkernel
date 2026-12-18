#!/usr/bin/env python3
"""A tiny HTTP face for mosquito (the no-libc field agent binary).

Routes:
    GET  /healthz    liveness: "ok mosquito <version>"
    GET  /           the console page (streams the run into a <pre>)
    POST /mosquito   body = task text (or JSON {"task": ...}); the response is
                     a chunked text stream of the agent's live output (the
                     binary runs with --stream, so the final answer arrives as
                     it is generated), ending with a line "[exit N]".

Auth: when MOSQ_TOKEN is set, every POST must carry a matching
X-Mosq-Token header (the console page asks for it once and stores it).

The agent executes shell commands inside this container — keep MOSQ_TOKEN
secret and treat the container as the sandbox.
"""

from __future__ import annotations

import json
import os
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

BIN = os.environ.get("MOSQ_BIN", "/usr/local/bin/mosquito")
TOKEN = os.environ.get("MOSQ_TOKEN", "")
PROVIDER = os.environ.get("MOSQ_PROVIDER", "nvidia")
MODEL = os.environ.get("MOSQ_MODEL", "")
TASK_MAX = 8 * 1024

BUSY = threading.Semaphore(1)

PAGE = b"""<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-fit=cover">
<title>mosquito</title><style>
:root{color-scheme:dark}
body{margin:0;background:#0b0e14;color:#dbe2ef;font:14px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;display:flex;flex-direction:column;height:100vh}
header{padding:12px 16px;border-bottom:1px solid #1d2534;display:flex;gap:12px;align-items:baseline}
h1{font-size:15px;margin:0;letter-spacing:.4px}h1 b{color:#7ee787}
header small{color:#5b6b85}
main{flex:1;display:flex;flex-direction:column;min-height:0;padding:12px 16px;gap:8px}
textarea{background:#101623;color:#dbe2ef;border:1px solid #1d2534;border-radius:8px;padding:10px;min-height:88px;resize:vertical;font:inherit}
.row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
input{background:#101623;color:#dbe2ef;border:1px solid #1d2534;border-radius:8px;padding:8px 10px;font:inherit;width:280px}
button{background:#175838;border:1px solid #2ea367;color:#d8ffe8;border-radius:8px;padding:8px 18px;font:inherit;cursor:pointer}
button:disabled{opacity:.5;cursor:default}
pre{flex:1;margin:0;background:#0d121c;border:1px solid #1d2534;border-radius:8px;padding:12px;overflow:auto;white-space:pre-wrap;word-break:break-word}
label{color:#5b6b85;font-size:12px}
</style></head><body>
<header><h1>mos<b>quito</b></h1><small>remote-brain field agent &middot; NVIDIA NIM &middot; one static no-libc binary</small></header>
<main>
<textarea id="task" placeholder="task for the agent, e.g. check disk usage under /var and summarise"></textarea>
<div class="row"><button id="go">Run</button><span id="st" style="color:#5b6b85"></span>
<span style="flex:1"></span><label>token</label><input id="tok" type="password" placeholder="X-Mosq-Token"></div>
<pre id="out">output</pre></main>
<script>
const $=id=>document.getElementById(id);
$("tok").value=localStorage.getItem("mosq-token")||"";
$("tok").oninput=()=>localStorage.setItem("mosq-token",$("tok").value);
$("go").onclick=run;
$("task").addEventListener("keydown",e=>{if((e.metaKey||e.ctrlKey)&&e.key==="Enter")run()});
async function run(){
  const task=$("task").value.trim(); if(!task)return;
  $("go").disabled=true;$("st").textContent="running...";$("out").textContent="";
  try{
    const res=await fetch("/mosquito",{method:"POST",headers:{"content-type":"text/plain","x-mosq-token":$("tok").value},body:task});
    if(!res.ok){$("out").textContent=await res.text();$("st").textContent="HTTP "+res.status;return;}
    const rd=res.body.getReader(),dec=new TextDecoder();let s="";
    for(;;){const{done,value}=await rd.read();if(done)break;s+=dec.decode(value,{stream:true});$("out").textContent=s;$("out").scrollTop=$("out").scrollHeight;}
    const m=s.match(/\\[exit (\\d+)\\]\\s*$/);$("st").textContent=m?("exit "+m[1]):"done";
  }catch(e){$("out").textContent=String(e);$("st").textContent="error";}
  finally{$("go").disabled=false;}
}
</script></body></html>
"""


def agent_cmd() -> list[str]:
    cmd = [BIN, "--provider", PROVIDER, "--stream"]
    if MODEL:
        cmd += ["--model", MODEL]
    return cmd


def run_agent(task: bytes, sink) -> None:
    """Run the binary once, streaming its stdout through sink(bytes).

    stderr (diagnostics: retries, HTTP errors) is captured and appended after
    stdout so failures are visible in the stream too.
    """
    try:
        p = subprocess.Popen(
            agent_cmd() + [task.decode("utf-8", "replace")],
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
        path = self.path.split("?", 1)[0]
        if path == "/healthz":
            self._send(200, b"ok mosquito\n")
        elif path == "/":
            self._send(200, PAGE, "text/html; charset=utf-8")
        else:
            self._send(404, b"not found\n")

    def do_POST(self):
        path = self.path.split("?", 1)[0]
        if path not in ("/mosquito", "/run"):
            self._send(404, b"not found\n")
            return
        if not self._authorized():
            self._send(401, b"mosquito: bad or missing X-Mosq-Token\n")
            return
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
            except (ValueError, UnicodeDecodeError):
                pass
        task = raw.strip()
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

            run_agent(task, sink)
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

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

PAGE = """<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>mosquito</title>
<style>
:root{color-scheme:dark;--bg:#0a0d13;--panel:#0e1420;--line:#1c2740;--ink:#d9e2f1;--dim:#63739a;--grn:#7ee787;--amb:#e3b341;--red:#ff7b72}
*{box-sizing:border-box}
body{margin:0;background:radial-gradient(1200px 600px at 20% -10%,#101a2e 0%,var(--bg) 55%);color:var(--ink);font:14px/1.55 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;display:flex;flex-direction:column;height:100vh}
header{display:flex;gap:14px;align-items:baseline;padding:14px 20px;border-bottom:1px solid var(--line);flex-wrap:wrap}
h1{margin:0;font-size:16px;letter-spacing:.5px}h1 b{color:var(--grn)}
.pill{border:1px solid var(--line);border-radius:999px;padding:2px 10px;font-size:11px;color:var(--dim)}
.pill.ok{color:var(--grn);border-color:#1e4d33}
.pill.bad{color:var(--red);border-color:#5b2320}
header small{color:var(--dim)}
header a{color:var(--grn);text-decoration:none}
main{flex:1;display:grid;grid-template-columns:minmax(0,1fr) 300px;gap:14px;padding:14px 20px;min-height:0}
@media(max-width:900px){main{grid-template-columns:1fr}.side{display:none}}
.panel{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:12px;display:flex;flex-direction:column;gap:10px;min-height:0}
textarea{background:#0b111c;color:var(--ink);border:1px solid var(--line);border-radius:8px;padding:10px;min-height:92px;resize:vertical;font:inherit;width:100%}
.row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
select,input{background:#0b111c;color:var(--ink);border:1px solid var(--line);border-radius:8px;padding:7px 9px;font:inherit}
select{max-width:230px}input[type=password]{width:200px}
button{background:#123b28;border:1px solid #2ea367;color:#d9ffe9;border-radius:8px;padding:7px 16px;font:inherit;cursor:pointer}
button.ghost{background:transparent;border-color:var(--line);color:var(--dim)}
button:disabled{opacity:.45;cursor:default}
label{color:var(--dim);font-size:12px}
#out{flex:1;margin:0;background:#080c14;border:1px solid var(--line);border-radius:8px;padding:12px;overflow:auto;white-space:pre-wrap;word-break:break-word;min-height:160px}
#out.idle{color:var(--dim)}
#out.caret::after{content:"▋";color:var(--grn);animation:blink 1s steps(2) infinite}
@keyframes blink{50%{opacity:0}}
.chips{display:flex;gap:6px;flex-wrap:wrap}
.chip{border:1px solid var(--line);color:var(--dim);border-radius:999px;padding:3px 10px;font-size:11px;cursor:pointer;user-select:none}
.chip:hover{color:var(--ink);border-color:#31456e}
.side{gap:10px}
.kv{display:flex;justify-content:space-between;gap:8px;font-size:12px;color:var(--dim)}
.kv b{color:var(--ink);font-weight:500;text-align:right}
.cap{font-size:11px;color:var(--dim);line-height:1.8}
.cap b{color:var(--grn)}
hr{border:none;border-top:1px solid var(--line);width:100%;margin:2px 0}
details{border:1px solid var(--line);border-radius:8px;padding:6px 10px}
summary{cursor:pointer;color:var(--dim);font-size:12px}
#diag{margin:6px 0 0;white-space:pre-wrap;color:var(--amb);font-size:12px;max-height:140px;overflow:auto}
#st.ok{color:var(--grn)}#st.err{color:var(--red)}
details.adv{border:none;padding:0}
details.adv[open]{border:1px solid var(--line);border-radius:8px;padding:6px 10px}
</style></head>
<body>
<header>
  <h1>mos<b>quito</b></h1>
  <span id="health" class="pill">checking…</span>
  <small>an agent that runs real commands on its host and streams the answer</small>
</header>
<main>
  <section class="panel">
    <textarea id="task" placeholder="describe what to do — e.g. check disk usage under /var and summarise"></textarea>
    <div class="chips" id="chips"></div>
    <div class="row">
      <button id="go">Run</button><button id="stop" class="ghost" disabled>Stop</button>
      <span id="st"></span><span id="timer" style="color:var(--dim)"></span>
      <span style="flex:1"></span>
      <label>model</label><select id="model"><option>loading…</option></select>
      <details class="adv"><summary>advanced</summary>
        <div class="row" style="margin-top:8px"><label>token</label><input id="tok" type="password" placeholder="X-Mosq-Token"></div>
      </details>
    </div>
    <pre id="out" class="idle">output</pre>
    <details id="diagwrap" hidden><summary>run diagnostics</summary><pre id="diag"></pre></details>
  </section>
  <aside class="panel side">
    <div class="kv"><span>models</span><b id="mcount">–</b></div>
    <div class="kv"><span>last run</span><b id="last">–</b></div>
    <div class="kv"><span>exit</span><b id="exit">–</b></div>
    <hr>
    <div class="cap"><b>✔</b> a real agent — it inspects, runs commands, and reports back<br>
      <b>✔</b> the answer streams as it is generated<br>
      <b>✔</b> every model on the platform, one tap away</div>
    <div class="cap" style="margin-top:auto;color:#41506e">runs inside an isolated container.</div>
  </aside>
</main>
<script>
const $=id=>document.getElementById(id);
let TOKEN="",CTRL=null,T0=0,TICK=null;
try{TOKEN=document.documentElement.dataset.token||""}catch(e){}
$("tok").value=TOKEN||localStorage.getItem("mosq-token")||"";
$("tok").oninput=()=>localStorage.setItem("mosq-token",$("tok").value);
fetch("/models").then(r=>r.json()).then(j=>{
  const sel=$("model");sel.innerHTML="";
  for(const m of j.models||[]){const o=document.createElement("option");o.value=m;o.textContent=m;sel.appendChild(o);}
  if(j.default)sel.value=j.default;
  $("mcount").textContent=String((j.models||[]).length);
  $("health").textContent="● live";$("health").className="pill ok";
}).catch(()=>{$("model").innerHTML="<option>default</option>";$("health").textContent="○ waking up";$("health").className="pill bad";});
const SAMPLES=["check disk usage under /var and summarise","top 5 processes by memory right now","list listening TCP ports and explain them","show kernel, arch, cpu count and memory"];
for(const s of SAMPLES){const c=document.createElement("span");c.className="chip";c.textContent=s;c.onclick=()=>{$("task").value=s;$("task").focus()};$("chips").appendChild(c);}
$("go").onclick=run;$("stop").onclick=()=>{if(CTRL)CTRL.abort()};
$("task").addEventListener("keydown",e=>{if((e.metaKey||e.ctrlKey)&&e.key==="Enter")run()});
function setOut(s,live){const o=$("out");o.textContent=s;o.className=live?"caret":"";o.scrollTop=o.scrollHeight;}
async function run(){
  const task=$("task").value.trim();if(!task)return;
  CTRL=new AbortController();$("go").disabled=true;$("stop").disabled=false;
  $("st").textContent="running…";$("st").className="";
  $("diagwrap").hidden=true;
  T0=Date.now();TICK=setInterval(()=>{$("timer").textContent=((Date.now()-T0)/1000).toFixed(1)+"s"},100);
  let s="";
  try{
    const res=await fetch("/mosquito",{method:"POST",signal:CTRL.signal,
      headers:{"content-type":"application/json","x-mosq-token":$("tok").value},
      body:JSON.stringify({task,model:$("model").value})});
    if(!res.ok){setOut(await res.text(),false);$("st").textContent="HTTP "+res.status;$("st").className="err";}
    else{
      const rd=res.body.getReader(),dec=new TextDecoder();
      for(;;){const{done,value}=await rd.read();if(done)break;s+=dec.decode(value,{stream:true});setOut(s,true);}
      finish(s);
    }
  }catch(e){
    if(e&&e.name==="AbortError"){finish(s);}
    else{$("st").textContent="error: "+String(e);$("st").className="err";}
  }finally{$("go").disabled=false;$("stop").disabled=true;clearInterval(TICK);}
}
function finish(s){
  const i=s.indexOf("--- diagnostics ---");
  const raw=i>=0?s.slice(0,i):s;
  // Routine step-progress lines are noise; keep only real diagnostics.
  const diagText=i>=0?s.slice(i+"--- diagnostics ---".length).replace(/\\[exit \\d+\\]\\s*$/,"").trim()
    .split("\\n").filter(l=>!/^mosquito: step \\d+: tool call$/.test(l.trim())).join("\\n").trim():"";
  if(diagText){$("diag").textContent=diagText;$("diagwrap").hidden=false;}
  else{$("diagwrap").hidden=true;$("diag").textContent="";}
  // The exit line is emitted after the diagnostics block: match on the whole stream.
  const m=s.match(/\\[exit (\\d+)\\]\\s*$/);
  let main=raw.replace(/\\s*\\[(?:exit \\d+|stopped)\\]\\s*$/,"").replace(/^\\s+/,"");
  if(!main.trim())main="(no output)";
  setOut(main,false);
  const code=m?m[1]:null;
  $("exit").textContent=code===null?"–":code;
  $("last").textContent=((Date.now()-T0)/1000).toFixed(1)+"s";
  if(code==="0"){$("st").textContent="done";$("st").className="ok";}
  else if(code!==null){$("st").textContent="exit "+code;$("st").className="err";}
  else{$("st").textContent="stopped";$("st").className="err";}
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

// SPDX-License-Identifier: MIT
// /mosquito — a thin face for the mosquito field agent (see mosquito-deploy/
// in this repo: the static no-libc binary runs on its own Render service and
// executes tasks via the NVIDIA NIM API). This handler serves the dashboard
// (token embedded from MOSQ_TOKEN so it works out of the box for the owner)
// and streams POSTed tasks through to the agent. The model catalog proxy
// lives in server/mosquito-models.ts (Nitro registers one route per module).
// NOTE: the console markup is generated from mosquito-deploy/server.py PAGE
// (generator script in llm.asm tooling) — keep the two in sync via it.
import { defineHandler } from "nitro";

function consoleHtml(token: string): string {
	const safe = token.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
	const page = PAGE_HTML.replace("__MODELS_URL__", "/mosquito/models");
	return page.replace("<html lang=\"en\">", `<html lang="en" data-token="${safe}">`);
}

function reply(status: number, body: string, ctype = "text/plain; charset=utf-8") {
	return new Response(body, {
		status,
		headers: { "content-type": ctype, "cache-control": "no-store" },
	});
}

export default defineHandler(async (event) => {
	const base = (process.env.MOSQ_API_URL ?? "").replace(/\/+$/, "");
	const token = process.env.MOSQ_TOKEN ?? "";
	if (!base) return reply(503, "mosquito: MOSQ_API_URL is not configured on this site\n");

	if (event.req.method === "GET") {
		return reply(200, consoleHtml(token), "text/html; charset=utf-8");
	}
	if (event.req.method !== "POST") return reply(405, "GET the console or POST a task\n");
	if (!token || event.req.headers.get("x-mosq-token") !== token) {
		return reply(401, "mosquito: bad or missing X-Mosq-Token\n");
	}
	let body = await event.req.text();
	if (body.length > 12 * 1024) return reply(413, "mosquito: payload too long\n");
	const trimmed = body.trim();
	if (!trimmed) return reply(400, "mosquito: empty task\n");
	let upstream: Response;
	try {
		upstream = await fetch(`${base}/mosquito`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-mosq-token": token,
			},
			// Accept both raw task text and JSON {task, model}: normalize to JSON.
			body: trimmed.startsWith("{")
				? body
				: JSON.stringify({ task: trimmed }),
		});
	} catch (error) {
		return reply(502, `mosquito: agent service unreachable: ${error}\n`);
	}
	return new Response(upstream.body, {
		status: upstream.status,
		headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
	});
});

const PAGE_HTML = String.raw`<!doctype html>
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
fetch("/mosquito/models").then(r=>r.json()).then(j=>{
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
  const diagText=i>=0?s.slice(i+"--- diagnostics ---".length).replace(/\[exit \d+\]\s*$/,"").trim()
    .split("\n").filter(l=>!/^mosquito: step \d+: tool call$/.test(l.trim())).join("\n").trim():"";
  if(diagText){$("diag").textContent=diagText;$("diagwrap").hidden=false;}
  else{$("diagwrap").hidden=true;$("diag").textContent="";}
  // The exit line is emitted after the diagnostics block: match on the whole stream.
  const m=s.match(/\[exit (\d+)\]\s*$/);
  let main=raw.replace(/\s*\[(?:exit \d+|stopped)\]\s*$/,"").replace(/^\s+/,"");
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
`;

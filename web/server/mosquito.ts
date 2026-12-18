// SPDX-License-Identifier: MIT
// /mosquito — a thin face for the mosquito field agent (see mosquito-deploy/
// in this repo: the static no-libc binary runs on its own Render service and
// executes tasks via the NVIDIA NIM API). This handler serves the console page
// (with the shared token embedded, so it works out of the box for the owner),
// proxies GET /mosquito/models to the agent's model catalog, and streams
// POSTed tasks through to the agent. MOSQ_API_URL (agent base URL) and
// MOSQ_TOKEN (shared secret) come from this server's environment; the NIM key
// itself lives only in the agent container.
import { defineHandler } from "nitro";

function consoleHtml(token: string): string {
  const safe = token
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;");
  return `<!doctype html>
<html lang="en" data-token="${safe}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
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
a{color:#7ee787;text-decoration:none}
</style></head><body>
<header><h1>mos<b>quito</b></h1><small>remote-brain field agent &middot; NVIDIA NIM &middot; <a href="https://github.com/alesha-pro/llm.asm" target="_blank" rel="noopener">llm.asm</a> &middot; one static no-libc binary</small></header>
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
fetch("/mosquito/models").then(r=>r.json()).then(j=>{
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
`;
}

function reply(
  status: number,
  body: string,
  ctype = "text/plain; charset=utf-8",
) {
  return new Response(body, {
    status,
    headers: { "content-type": ctype, "cache-control": "no-store" },
  });
}

export default defineHandler(async (event) => {
  const base = (process.env.MOSQ_API_URL ?? "").replace(/\/+$/, "");
  const token = process.env.MOSQ_TOKEN ?? "";
  if (!base)
    return reply(
      503,
      "mosquito: MOSQ_API_URL is not configured on this site\n",
    );

  if (event.req.method === "GET") {
    if (event.url.pathname === "/mosquito/models") {
      try {
        const upstream = await fetch(`${base}/models`, {
          headers: { "x-mosq-token": token },
        });
        return new Response(upstream.body, {
          status: upstream.status,
          headers: {
            "content-type":
              upstream.headers.get("content-type") ?? "application/json",
            "cache-control": "no-store",
          },
        });
      } catch (error) {
        return reply(502, `mosquito: agent service unreachable: ${error}\n`);
      }
    }
    return reply(200, consoleHtml(token), "text/html; charset=utf-8");
  }
  if (event.req.method !== "POST")
    return reply(405, "GET the console or POST a task\n");
  if (!token || event.req.headers.get("x-mosq-token") !== token) {
    return reply(401, "mosquito: bad or missing X-Mosq-Token\n");
  }
  let body = await event.req.text();
  if (body.length > 12 * 1024)
    return reply(413, "mosquito: payload too long\n");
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
      body: trimmed.startsWith("{") ? body : JSON.stringify({ task: trimmed }),
    });
  } catch (error) {
    return reply(502, `mosquito: agent service unreachable: ${error}\n`);
  }
  return new Response(upstream.body, {
    status: upstream.status,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
    },
  });
});

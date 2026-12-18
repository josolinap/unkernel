/* mosquito chat console.
 *
 * Patterns lifted while reverse-engineering starred agent UIs:
 *  - ItzCrazyKns/Vane (src/lib/hooks/useChat.tsx, MessageBox.tsx): a flat
 *    messages[] transcript + one chatId, streaming deltas appended to the
 *    last assistant message, auto-scroll pinned to the bottom.
 *  - CopilotKit/OpenIntelligentUI (chat/answer-markdown.tsx): render model
 *    answers as markdown-lite once complete, plain text while streaming.
 * Kept vanilla (no framework) so the page stays one small asset.
 */
(() => {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const STORE = "mosq-chat-v2";
  const SAMPLES = [
    "check disk usage under /var and summarise",
    "top 5 processes by memory right now",
    "list listening TCP ports and explain them",
    "show kernel, arch, cpu count and memory",
  ];

  /* ---------- state ---------- */
  let chat = load();
  let ctrl = null;
  let t0 = 0;

  function newId() {
    try {
      return crypto.randomUUID();
    } catch (e) {}
    return (
      "c" + Date.now().toString(16) + Math.random().toString(16).slice(2, 10)
    );
  }
  function load() {
    try {
      const c = JSON.parse(localStorage.getItem(STORE) || "null");
      if (c && typeof c.id === "string" && Array.isArray(c.msgs)) return c;
    } catch (e) {}
    return { id: newId(), msgs: [] };
  }
  function save() {
    try {
      localStorage.setItem(STORE, JSON.stringify(chat));
    } catch (e) {}
  }

  /* ---------- markdown-lite (after oui's answer-markdown) ---------- */
  const esc = (s) =>
    s.replace(
      /[&<>"]/g,
      (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c],
    );

  function md(src) {
    const parts = esc(src).split(/^```.*$/m);
    let out = "";
    parts.forEach((p, i) => {
      if (i % 2 === 1) {
        out += "<pre><code>" + p.replace(/\n$/, "") + "</code></pre>";
      } else {
        out += blocks(p);
      }
    });
    return out;
  }
  function inline(t) {
    return t
      .replace(/`([^`\n]+)`/g, "<code>$1</code>")
      .replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>")
      .replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<i>$2</i>");
  }
  function table(lines) {
    const rows = lines.map((l) =>
      l
        .trim()
        .replace(/^\||\|$/g, "")
        .split("|")
        .map((c) => c.trim()),
    );
    if (rows.length < 2 || !rows[1].every((c) => /^:?-{2,}:?$/.test(c)))
      return null;
    const head = rows[0].map((c) => `<th>${c}</th>`).join("");
    const body = rows
      .slice(2)
      .map((r) => "<tr>" + r.map((c) => `<td>${c}</td>`).join("") + "</tr>")
      .join("");
    return `<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
  }
  function blocks(t) {
    return t
      .split(/\n{2,}/)
      .map((block) => {
        block = block.trim();
        if (!block) return "";
        if (/^(-{3,}|\*{3,})$/.test(block)) return "<hr>";
        const h = block.match(/^(#{1,6})\s+(.*)$/);
        if (h && !block.includes("\n"))
          return `<h${Math.min(h[1].length + 2, 5)}>${inline(h[2])}</h${Math.min(h[1].length + 2, 5)}>`;
        const lines = block.split("\n");
        if (lines.length >= 2 && lines[0].includes("|")) {
          const tb = table(lines);
          if (tb) return tb;
        }
        if (lines.every((l) => /^\s*[-*]\s+/.test(l)))
          return (
            "<ul>" +
            lines
              .map(
                (l) => "<li>" + inline(l.replace(/^\s*[-*]\s+/, "")) + "</li>",
              )
              .join("") +
            "</ul>"
          );
        if (lines.every((l) => /^\s*\d+[.)]\s+/.test(l)))
          return (
            "<ol>" +
            lines
              .map(
                (l) =>
                  "<li>" + inline(l.replace(/^\s*\d+[.)]\s+/, "")) + "</li>",
              )
              .join("") +
            "</ol>"
          );
        return "<p>" + lines.map(inline).join("<br>") + "</p>";
      })
      .join("");
  }

  /* ---------- rendering ---------- */
  const log = $("log");

  function scroll() {
    log.scrollTop = log.scrollHeight;
  }

  function bubble(m, idx) {
    const d = document.createElement("div");
    d.className =
      "msg " +
      (m.role === "user" ? "user" : "assistant") +
      (m.live ? " live" : "");
    if (m.role === "user") {
      d.textContent = m.text;
      return d;
    }
    const body = document.createElement("div");
    body.className = "body";
    if (m.live) body.textContent = m.text;
    else body.innerHTML = md(m.text || "(no output)");
    d.appendChild(body);
    const meta = document.createElement("div");
    meta.className = "meta";
    const bits = [];
    if (m.secs) bits.push(m.secs.toFixed(1) + "s");
    if (m.exit !== undefined && m.exit !== null)
      bits.push(
        m.exit === "0" ? "exit 0" : `<span class="bad">exit ${m.exit}</span>`,
      );
    if (m.stopped) bits.push(`<span class="bad">stopped</span>`);
    meta.innerHTML = bits.join(" · ");
    if (m.diag) {
      const det = document.createElement("details");
      det.className = "diag";
      det.innerHTML = "<summary>diagnostics</summary><pre></pre>";
      det.querySelector("pre").textContent = m.diag;
      meta.appendChild(det);
    }
    d.appendChild(meta);
    return d;
  }

  function render() {
    log.innerHTML = "";
    if (!chat.msgs.length) {
      log.appendChild(emptyState());
    } else {
      chat.msgs.forEach((m, i) => log.appendChild(bubble(m, i)));
    }
    scroll();
  }

  function emptyState() {
    const e = document.createElement("div");
    e.id = "empty";
    e.innerHTML =
      '<p class="hint">ask mosquito to do something on this host</p><div class="chips"></div>';
    const chips = e.querySelector(".chips");
    for (const s of SAMPLES) {
      const c = document.createElement("span");
      c.className = "chip";
      c.textContent = s;
      c.onclick = () => {
        $("in").value = s;
        $("in").focus();
        grow();
      };
      chips.appendChild(c);
    }
    return e;
  }

  /* ---------- run ---------- */
  async function send() {
    const input = $("in");
    const task = input.value.trim();
    if (!task || ctrl) return;
    chat.msgs.push({ role: "user", text: task });
    const am = { role: "assistant", text: "", live: true, exit: null };
    chat.msgs.push(am);
    input.value = "";
    grow();
    save();
    render();
    ctrl = new AbortController();
    t0 = Date.now();
    $("send").disabled = true;
    $("stop").disabled = false;
    try {
      const res = await fetch("/mosquito", {
        method: "POST",
        signal: ctrl.signal,
        headers: {
          "content-type": "application/json",
          "x-mosq-token": token(),
        },
        body: JSON.stringify({
          task,
          model: $("model").value,
          chat_id: chat.id,
        }),
      });
      if (!res.ok) {
        const msg = await res.text();
        am.text = msg.trim();
        am.live = false;
        am.exit = String(res.status);
        finish(am);
        return;
      }
      const rd = res.body.getReader();
      const dec = new TextDecoder();
      for (;;) {
        const { done, value } = await rd.read();
        if (done) break;
        am.text += dec.decode(value, { stream: true });
        paintLive(am);
      }
      finish(am);
    } catch (e) {
      if (e && e.name === "AbortError") {
        am.stopped = true;
      } else {
        am.text = String(e);
        am.exit = "err";
      }
      finish(am);
    }
  }

  function finish(am) {
    am.live = false;
    am.secs = (Date.now() - t0) / 1000;
    const i = am.text.indexOf("--- diagnostics ---");
    if (i >= 0) {
      const diag = am.text
        .slice(i + "--- diagnostics ---".length)
        .replace(/\[exit \d+\]\s*$/, "")
        .trim()
        .split("\n")
        .filter((l) => !/^mosquito: step \d+: tool call$/.test(l.trim()))
        .join("\n")
        .trim();
      if (diag) am.diag = diag;
      am.text = am.text.slice(0, i);
    }
    const m = am.text.match(/\[exit (\d+)\]\s*$/);
    if (m) {
      am.exit = m[1];
      am.text = am.text.replace(/\s*\[exit \d+\]\s*$/, "");
    }
    am.text = am.text.replace(/^\s+/, "").replace(/\s+$/, "");
    ctrl = null;
    $("send").disabled = false;
    $("stop").disabled = true;
    save();
    render();
  }

  function paintLive(am) {
    const d = log.querySelector(".msg.assistant.live .body");
    if (!d) return render();
    d.textContent = am.text;
    scroll();
  }

  /* ---------- misc wiring ---------- */
  function token() {
    return $("tok").value || "";
  }
  function grow() {
    const el = $("in");
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight + 2, 220) + "px";
  }

  $("tok").value =
    document.documentElement.dataset.token ||
    localStorage.getItem("mosq-token") ||
    "";
  $("tok").oninput = () => localStorage.setItem("mosq-token", $("tok").value);
  $("in").addEventListener("input", grow);
  $("in").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      send();
    }
  });
  $("send").onclick = send;
  $("stop").onclick = () => {
    if (ctrl) ctrl.abort();
  };
  $("newchat").onclick = () => {
    if (ctrl) ctrl.abort();
    chat = { id: newId(), msgs: [] };
    save();
    render();
  };
  fetch("__MODELS_URL__")
    .then((r) => r.json())
    .then((j) => {
      const sel = $("model");
      sel.innerHTML = "";
      for (const m of j.models || []) {
        const o = document.createElement("option");
        o.value = m;
        o.textContent = m;
        sel.appendChild(o);
      }
      if (j.default) sel.value = j.default;
      $("health").textContent = "● live";
      $("health").className = "pill ok";
    })
    .catch(() => {
      $("model").innerHTML = "<option>default</option>";
      $("health").textContent = "○ waking up";
      $("health").className = "pill bad";
    });

  render();
})();

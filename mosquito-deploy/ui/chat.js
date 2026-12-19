/* mosquito chat console.
 *
 * Patterns lifted while reverse-engineering starred agent UIs:
 *  - ItzCrazyKns/Vane (src/lib/hooks/useChat.tsx, MessageBox.tsx, Navbar.tsx,
 *    MessageActions/*, Sidebar.tsx): flat messages[] + one chatId, streaming
 *    deltas appended to the last assistant message, auto-scroll pinned to the
 *    bottom, copy/rewrite actions, autosize input + "/" focus shortcut,
 *    persisted chat history with rename/delete/export.
 *  - bytedance/deer-flow (frontend/src/components/workspace/*): conversation
 *    search sidebar, CopyButton check-state, RunActivity elapsed timer,
 *    IME-safe Enter (isComposing + compositionend grace window), task-length
 *    counter, "jump to latest" while scrolled up, toast feedback.
 *  - FlowiseAI/Flowise (packages/ui/src/views/chatmessage/*): CopyToClipboard
 *    buttons, code blocks with language header + copy, typing state, starter
 *    prompts.
 *  - CopilotKit/OpenIntelligentUI (chat/answer-markdown.tsx): render model
 *    answers as markdown-lite (now progressively while streaming).
 * Kept vanilla (no framework) so the page stays one small asset.
 */
(() => {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const STORE = "mosq-chats-v1";
  const LEGACY = "mosq-chat-v2";
  const MAX_CHATS = 60;
  const LIMIT = 8 * 1024; // TASK_MAX in server.py (UTF-8 bytes)

  /* ---------- small helpers ---------- */
  const esc = (s) =>
    String(s).replace(
      /[&<>"']/g,
      (c) =>
        ({
          "&": "&amp;",
          "<": "&lt;",
          ">": "&gt;",
          '"': "&quot;",
          "'": "&#39;",
        })[c],
    );
  const enc = typeof TextEncoder !== "undefined" ? new TextEncoder() : null;
  const byteLen = (s) => {
    try {
      if (enc) return enc.encode(s).length;
    } catch (e) {}
    try {
      return unescape(encodeURIComponent(s)).length;
    } catch (e) {
      return s.length;
    }
  };
  const pad2 = (n) => String(n).padStart(2, "0");
  const timeShort = (ts) => {
    try {
      return new Date(ts).toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
      });
    } catch (e) {
      return "";
    }
  };
  const relTime = (ts) => {
    if (!ts) return "";
    const s = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (s < 45) return "just now";
    if (s < 3600) return Math.floor(s / 60) + "m ago";
    if (s < 86400) return Math.floor(s / 3600) + "h ago";
    if (s < 7 * 86400) return Math.floor(s / 86400) + "d ago";
    try {
      return new Date(ts).toLocaleDateString([], {
        month: "short",
        day: "numeric",
      });
    } catch (e) {
      return "";
    }
  };
  const fmtElapsed = (ms) => {
    const s = Math.max(0, Math.floor(ms / 1000));
    return Math.floor(s / 60) + ":" + pad2(s % 60);
  };
  const newId = () => {
    try {
      return crypto.randomUUID();
    } catch (e) {}
    return (
      "c" + Date.now().toString(16) + Math.random().toString(16).slice(2, 10)
    );
  };
  const autoTitle = (task) =>
    String(task || "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 60);
  const slug = (s) =>
    String(s || "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "chat";

  /* ---------- the mosquito (inline SVG, theme colors via currentColor) ---------- */
  const mosqSVG = (walking) =>
    '<svg class="mosq' +
    (walking ? " walk" : "") +
    '" viewBox="0 0 64 48" aria-hidden="true" focusable="false">' +
    '<rect class="bd" x="19.5" y="19" width="25" height="25"/>' +
    '<path class="lg l1" d="M37.5 25.5 L37.5 48"/>' +
    '<path class="lg l2" d="M33 26.5 L31 48"/>' +
    '<path class="lg l3" d="M28 27 L26 48"/>' +
    '<path class="lg l4" d="M24 25.5 L19 48"/>' +
    '<path class="lg l5" d="M21.5 23 L12 48"/>' +
    '<path class="lg l6" d="M20.5 20.5 L9 48"/>' +
    "</svg>";

  /* ---------- background: oversized leg lines over the whole view ---------- */
  function drawBg() {
    const el = $("bg");
    if (!el) return;
    const w = Math.max(320, window.innerWidth);
    const h = Math.max(320, window.innerHeight);
    let seed = 0x9e3779b9;
    const rnd = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const out = [
      '<svg xmlns="http://www.w3.org/2000/svg" width="100%" height="100%" viewBox="0 0 ' +
        w + " " + h + '" aria-hidden="true" focusable="false">',
    ];
    const line = (x1, y1, x2, y2, wd, op) =>
      out.push(
        '<line x1="' + x1.toFixed(1) + '" y1="' + y1.toFixed(1) +
        '" x2="' + x2.toFixed(1) + '" y2="' + y2.toFixed(1) +
        '" stroke-width="' + wd.toFixed(2) + '" stroke-opacity="' + op.toFixed(3) + '"/>',
      );
    const branch = (x, y, ang, len, wd, depth) => {
      const x2 = x + Math.cos(ang) * len;
      const y2 = y + Math.sin(ang) * len;
      line(x, y, x2, y2, wd, 0.035 + depth * 0.022);
      if (depth <= 0 || len < 26) return;
      const n = depth > 2 ? 2 : 3;
      for (let i = 0; i < n; i++) {
        const off = (i - (n - 1) / 2) * (0.3 + rnd() * 0.22);
        branch(x2, y2, ang + off, len * (0.52 + rnd() * 0.16), wd * 0.62, depth - 1);
      }
    };
    const ax = w * 0.06;
    const ay = h * 0.94;
    const span = Math.hypot(w, h);
    for (let i = 0; i < 7; i++) {
      const a = -Math.PI / 2 + (i - 3) * 0.15 + (rnd() - 0.5) * 0.06;
      branch(ax, ay, a, span * (0.62 + rnd() * 0.3), 3.4, 3);
    }
    out.push(
      '<rect x="' + (ax - 7).toFixed(1) + '" y="' + (ay - 7).toFixed(1) +
        '" width="14" height="14" fill="currentColor" opacity="0.07"/>',
    );
    out.push("</svg>");
    el.innerHTML = out.join("");
  }

  /* ---------- toasts ---------- */
  function toast(msg, kind) {
    const host = $("toasts");
    const t = document.createElement("div");
    t.className = "toast" + (kind ? " " + kind : "");
    t.textContent = msg;
    host.appendChild(t);
    setTimeout(() => {
      t.style.transition = "opacity .2s";
      t.style.opacity = "0";
      setTimeout(() => t.remove(), 220);
    }, 2600);
    while (host.children.length > 4) host.firstChild.remove();
  }

  async function copyText(text) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch (e) {}
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return ok;
    } catch (e) {
      return false;
    }
  }

  /* ---------- persisted state (multi-chat, migrates mosq-chat-v2) ---------- */
  function blankChat() {
    const now = Date.now();
    return {
      id: newId(),
      title: "New chat",
      msgs: [],
      created: now,
      updated: now,
      draft: "",
    };
  }
  function normMsg(m) {
    if (!m || typeof m !== "object") return null;
    const out = {
      role: m.role === "user" ? "user" : "assistant",
      text: typeof m.text === "string" ? m.text : String(m.text ?? ""),
    };
    if (typeof m.at === "number") out.at = m.at;
    if (typeof m.secs === "number" && isFinite(m.secs)) out.secs = m.secs;
    if (m.exit !== undefined && m.exit !== null && m.exit !== "")
      out.exit = String(m.exit);
    if (m.diag) out.diag = String(m.diag);
    if (m.stopped) out.stopped = true;
    if (m.http) out.http = m.http;
    if (m.live) {
      out.interrupted = true;
      if (!out.text) out.text = "(interrupted — no output)";
    }
    return out;
  }
  function normChat(c) {
    if (!c || typeof c !== "object" || typeof c.id !== "string") return null;
    const msgs = Array.isArray(c.msgs)
      ? c.msgs.map(normMsg).filter(Boolean)
      : [];
    const now = Date.now();
    const firstUser = msgs.find((m) => m.role === "user");
    const title =
      typeof c.title === "string" && c.title.trim()
        ? c.title.trim()
        : msgs.length
          ? autoTitle(firstUser && firstUser.text) || "New chat"
          : "New chat";
    return {
      id: c.id,
      title,
      msgs,
      created: typeof c.created === "number" ? c.created : now,
      updated: typeof c.updated === "number" ? c.updated : now,
      draft: typeof c.draft === "string" ? c.draft : "",
    };
  }
  function sortChats(list) {
    return list.slice().sort((a, b) => (b.updated || 0) - (a.updated || 0));
  }
  function loadState() {
    try {
      const raw = JSON.parse(localStorage.getItem(STORE) || "null");
      if (raw && Array.isArray(raw.chats)) {
        const chats = raw.chats.map(normChat).filter(Boolean);
        if (chats.length) {
          const active =
            typeof raw.active === "string" &&
            chats.some((c) => c.id === raw.active)
              ? raw.active
              : sortChats(chats)[0].id;
          return { active, chats: sortChats(chats) };
        }
      }
    } catch (e) {}
    try {
      const old = JSON.parse(localStorage.getItem(LEGACY) || "null");
      if (old && Array.isArray(old.msgs) && old.msgs.length) {
        const msgs = old.msgs.map(normMsg).filter(Boolean);
        const id = typeof old.id === "string" && old.id ? old.id : newId();
        const now = Date.now();
        const firstUser = msgs.find((m) => m.role === "user");
        const c = {
          id,
          title: autoTitle(firstUser && firstUser.text) || "New chat",
          msgs,
          created: now,
          updated: now,
          draft: "",
        };
        const st = { active: id, chats: [c] };
        try {
          localStorage.setItem(STORE, JSON.stringify(st));
          localStorage.removeItem(LEGACY);
        } catch (e) {}
        return st;
      }
    } catch (e) {}
    const c = blankChat();
    return { active: c.id, chats: [c] };
  }

  let state = loadState();
  let saveT = 0;
  function activeChat() {
    let c = state.chats.find((x) => x.id === state.active);
    if (!c) {
      c = blankChat();
      state.chats.push(c);
      state.active = c.id;
    }
    return c;
  }
  function save() {
    clearTimeout(saveT);
    saveT = 0;
    try {
      state.chats = state.chats.filter(
        (c) => c.msgs.length > 0 || c.id === state.active,
      );
      if (!state.chats.some((c) => c.id === state.active)) {
        const c = blankChat();
        state.chats.push(c);
        state.active = c.id;
      }
      state.chats = sortChats(state.chats);
      let list = state.chats.slice(0, MAX_CHATS);
      const act = state.chats.find((c) => c.id === state.active);
      if (act && !list.some((c) => c.id === act.id))
        list = [act].concat(list.slice(0, MAX_CHATS - 1));
      const write = (l) =>
        localStorage.setItem(
          STORE,
          JSON.stringify({ active: state.active, chats: l }),
        );
      try {
        write(list);
      } catch (e) {
        write(list.slice(0, Math.max(2, Math.ceil(list.length / 2))));
      }
    } catch (e) {}
  }
  function saveSoon() {
    if (saveT) clearTimeout(saveT);
    saveT = setTimeout(save, 300);
  }

  /* ---------- markdown-lite (after oui's answer-markdown) ---------- */
  function inline(t) {
    const codes = [];
    let s = String(t).replace(/`([^`\n]+)`/g, (_, c) => {
      codes.push("<code>" + esc(c) + "</code>");
      return "\u0000" + (codes.length - 1) + "\u0000";
    });
    s = s
      .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, href) => {
        return (
          '<a href="' +
          href.replace(/"/g, "&quot;") +
          '" target="_blank" rel="noopener noreferrer">' +
          label +
          "</a>"
        );
      })
      .replace(
        /(^|[\s(])(https?:\/\/[^\s<)]+[^\s<).,;:!?])/g,
        (_, pre, href) => {
          return (
            pre +
            '<a href="' +
            href.replace(/"/g, "&quot;") +
            '" target="_blank" rel="noopener noreferrer">' +
            href +
            "</a>"
          );
        },
      )
      .replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>")
      .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1<i>$2</i>")
      .replace(/~~([^~\n]+)~~/g, "<s>$1</s>");
    return s.replace(/\u0000(\d+)\u0000/g, (_, i) => codes[Number(i)] || "");
  }
  function codeBlock(lang, code, live) {
    return (
      '<div class="code-wrap"><div class="code-head"><span>' +
      esc(lang || "code") +
      "</span>" +
      (live ? "" : '<button class="code-copy" type="button">copy</button>') +
      "</div><pre><code>" +
      esc(code) +
      "</code></pre></div>"
    );
  }
  function table(lines) {
    const split = (l) => {
      let s = l.trim();
      if (s.startsWith("|")) s = s.slice(1);
      if (s.endsWith("|")) s = s.slice(0, -1);
      return s.split("|").map((c) => c.trim());
    };
    const rows = lines.map(split);
    if (rows.length < 2 || !rows[1].every((c) => /^:?-{2,}:?$/.test(c)))
      return null;
    const head = rows[0].map((c) => "<th>" + inline(c) + "</th>").join("");
    const body = rows
      .slice(2)
      .map(
        (r) =>
          "<tr>" +
          r.map((c) => "<td>" + inline(c) + "</td>").join("") +
          "</tr>",
      )
      .join("");
    return (
      '<div class="tbl"><table><thead><tr>' +
      head +
      "</tr></thead><tbody>" +
      body +
      "</tbody></table></div>"
    );
  }
  function flowLines(lines) {
    let out = "";
    let para = [];
    let list = null;
    const flushP = () => {
      if (para.length) {
        out += "<p>" + para.map(inline).join("<br>") + "</p>";
        para = [];
      }
    };
    const flushL = () => {
      if (list) {
        out +=
          "<" +
          list.tag +
          ">" +
          list.items.map((x) => "<li>" + inline(x) + "</li>").join("") +
          "</" +
          list.tag +
          ">";
        list = null;
      }
    };
    for (const l of lines) {
      const h = l.match(/^(#{1,6})\s+(.*)$/);
      if (h) {
        flushP();
        flushL();
        const n = Math.min(h[1].length + 2, 5);
        out += "<h" + n + ">" + inline(h[2]) + "</h" + n + ">";
        continue;
      }
      if (/^\s*(-{3,}|\*{3,})\s*$/.test(l)) {
        flushP();
        flushL();
        out += "<hr>";
        continue;
      }
      const ul = l.match(/^\s*[-*]\s+(.*)$/);
      if (ul) {
        flushP();
        if (!list || list.tag !== "ul") {
          flushL();
          list = { tag: "ul", items: [] };
        }
        list.items.push(ul[1]);
        continue;
      }
      const ol = l.match(/^\s*\d+[.)]\s+(.*)$/);
      if (ol) {
        flushP();
        if (!list || list.tag !== "ol") {
          flushL();
          list = { tag: "ol", items: [] };
        }
        list.items.push(ol[1]);
        continue;
      }
      flushL();
      para.push(l);
    }
    flushP();
    flushL();
    return out;
  }
  function blocks(t) {
    return t
      .split(/\n{2,}/)
      .map((block) => {
        block = block.trim();
        if (!block) return "";
        if (/^(-{3,}|\*{3,})$/.test(block)) return "<hr>";
        const h = block.match(/^(#{1,6})\s+(.*)$/);
        if (h && !block.includes("\n")) {
          const n = Math.min(h[1].length + 2, 5);
          return "<h" + n + ">" + inline(h[2]) + "</h" + n + ">";
        }
        const lines = block.split("\n");
        if (lines.length >= 2 && lines[0].includes("|")) {
          const tb = table(lines);
          if (tb) return tb;
        }
        if (lines.every((l) => /^\s*>\s?/.test(l))) {
          return (
            "<blockquote>" +
            lines.map((l) => inline(l.replace(/^\s*>\s?/, ""))).join("<br>") +
            "</blockquote>"
          );
        }
        if (lines.every((l) => /^\s*[-*]\s+/.test(l))) {
          return (
            "<ul>" +
            lines
              .map(
                (l) => "<li>" + inline(l.replace(/^\s*[-*]\s+/, "")) + "</li>",
              )
              .join("") +
            "</ul>"
          );
        }
        if (lines.every((l) => /^\s*\d+[.)]\s+/.test(l))) {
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
        }
        return flowLines(lines);
      })
      .join("");
  }
  function md(src, live) {
    const lines = String(src ?? "")
      .replace(/\r\n?/g, "\n")
      .split("\n");
    let out = "";
    let buf = [];
    let code = null;
    const flush = () => {
      if (!buf.length) return;
      const seg = buf.join("\n");
      buf = [];
      if (seg.trim()) out += blocks(seg);
    };
    for (const line of lines) {
      const f = line.match(/^\s*```\s*([\w.+#-]*)\s*$/);
      if (f) {
        if (!code) {
          flush();
          code = { lang: f[1] || "", body: [] };
        } else {
          out += codeBlock(code.lang, code.body.join("\n"), false);
          code = null;
        }
        continue;
      }
      if (code) code.body.push(line);
      else buf.push(line);
    }
    flush();
    if (code) out += codeBlock(code.lang, code.body.join("\n"), true);
    return out;
  }
  function cleanStream(text) {
    let s = String(text || "").replace(/\r\n?/g, "\n");
    const di = s.indexOf("--- diagnostics ---");
    if (di >= 0) s = s.slice(0, di);
    return s
      .split("\n")
      .filter((l) => !/^mosquito: step \d+: tool call$/.test(l.trim()))
      .join("\n")
      .replace(/^\n+/, "");
  }
  function finalizeText(m) {
    let text = String(m.text || "");
    const ex = text.match(/\[exit (\d+)\]\s*$/);
    if (ex) {
      m.exit = ex[1];
      text = text.replace(/\s*\[exit \d+\]\s*$/, "");
    }
    if (/\[timeout\]\s*$/.test(text))
      text = text.replace(/\s*\[timeout\]\s*$/, "");
    const mark = "--- diagnostics ---";
    const di = text.indexOf(mark);
    if (di >= 0) {
      const diag = text
        .slice(di + mark.length)
        .trim()
        .split("\n")
        .filter((l) => !/^mosquito: step \d+: tool call$/.test(l.trim()))
        .join("\n")
        .trim();
      if (diag) m.diag = diag;
      text = text.slice(0, di);
    }
    m.text = text
      .split("\n")
      .filter((l) => !/^mosquito: step \d+: tool call$/.test(l.trim()))
      .join("\n")
      .replace(/^\s+/, "")
      .replace(/\s+$/, "");
  }
  /* ---------- runtime state ---------- */
  const log = $("log");
  const inEl = $("in");
  let run = null; // {ctrl, t0, am, chatId, timer, lastPaint}
  let pinned = true;
  let compEnd = 0;
  let modelRetry = 0;

  const mq = window.matchMedia("(max-width: 880px)");

  /* ---------- transcript rendering ---------- */
  function actBtn(kind, label, title) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "act";
    b.dataset.act = kind;
    b.title = title;
    b.setAttribute("aria-label", title);
    b.textContent = label;
    return b;
  }

  function bubble(m, idx) {
    const d = document.createElement("div");
    d.dataset.idx = String(idx);
    if (m.role === "user") {
      d.className = "msg user";
      const b = document.createElement("div");
      b.className = "u-body";
      b.textContent = m.text;
      d.appendChild(b);
      const acts = document.createElement("div");
      acts.className = "actions";
      acts.appendChild(actBtn("copy", "copy", "Copy message"));
      if (!run) acts.appendChild(actBtn("edit", "edit", "Edit and resend"));
      d.appendChild(acts);
      return d;
    }
    d.className =
      "msg assistant" +
      (m.live ? " live" : "") +
      (m.interrupted ? " interrupted" : "");
    const body = document.createElement("div");
    body.className = "body" + (m.live ? " live" : "");
    if (m.live) {
      const ll = document.createElement("div");
      ll.className = "live-line";
      const dot = document.createElement("span");
      dot.className = "live-dot";
      const lab = document.createElement("span");
      lab.textContent = "working";
      const el = document.createElement("span");
      el.className = "el";
      el.textContent = fmtElapsed(Date.now() - (run ? run.t0 : Date.now()));
      const st = document.createElement("span");
      st.className = "steps";
      st.hidden = true;
      const steps = (
        (m.text || "").match(/^mosquito: step \d+: tool call$/gm) || []
      ).length;
      if (steps) {
        st.textContent = steps + (steps === 1 ? " step" : " steps");
        st.hidden = false;
      }
      ll.append(dot, lab, el, st);
      d.appendChild(ll);
      body.innerHTML =
        md(cleanStream(m.text || ""), true) + '<span class="caret"></span>';
    } else if (m.text) {
      body.innerHTML = md(m.text);
    } else {
      body.textContent = "(no output)";
    }
    d.appendChild(body);
    if (m.live) {
      // the walker patrols under the streaming answer while it is live
      const tr = document.createElement("div");
      tr.className = "mosq-track";
      tr.innerHTML = '<span class="mosq-walk">' + mosqSVG(true) + "</span>";
      d.appendChild(tr);
    }

    const meta = document.createElement("div");
    meta.className = "meta";
    const bits = [];
    if (m.at) bits.push(esc(timeShort(m.at)));
    if (m.secs) bits.push(Number(m.secs).toFixed(1) + "s");
    if (m.exit !== undefined && m.exit !== null && m.exit !== "") {
      bits.push(
        String(m.exit) === "0"
          ? '<span class="okb">exit 0</span>'
          : '<span class="bad">exit ' + esc(m.exit) + "</span>",
      );
    }
    if (m.http) bits.push('<span class="bad">HTTP ' + esc(m.http) + "</span>");
    if (m.stopped) bits.push('<span class="bad">stopped</span>');
    if (m.interrupted) bits.push('<span class="bad">interrupted</span>');
    if (bits.length) {
      const s = document.createElement("span");
      s.innerHTML = bits.join(" · ");
      meta.appendChild(s);
    }
    if (!m.live) {
      const acts = document.createElement("div");
      acts.className = "actions";
      acts.appendChild(actBtn("copy", "copy", "Copy answer"));
      if (idx === activeChat().msgs.length - 1 && !run)
        acts.appendChild(
          actBtn("regen", "regenerate", "Regenerate this answer"),
        );
      meta.appendChild(acts);
    }
    if (m.diag) {
      const det = document.createElement("details");
      det.className = "diag";
      const sum = document.createElement("summary");
      sum.textContent = "diagnostics";
      const pre = document.createElement("pre");
      pre.textContent = m.diag;
      det.append(sum, pre);
      meta.appendChild(det);
    }
    d.appendChild(meta);
    return d;
  }

  function emptyState() {
    const e = document.createElement("div");
    e.className = "empty";
    return e;
  }

  function render() {
    const chat = activeChat();
    const prevTop = log.scrollTop;
    log.innerHTML = "";
    if (!chat.msgs.length) log.appendChild(emptyState());
    else chat.msgs.forEach((m, i) => log.appendChild(bubble(m, i)));
    $("export").disabled = !chat.msgs.length;
    if (pinned) scrollBottom();
    else {
      log.scrollTop = prevTop;
      updateToBottom();
    }
  }

  function scrollBottom() {
    log.scrollTop = log.scrollHeight;
    updateToBottom();
  }
  function updateToBottom() {
    const btn = $("tobottom");
    if (!btn) return;
    btn.hidden = pinned || !activeChat().msgs.length;
  }

  /* ---------- sidebar ---------- */
  function beginRename(c, main) {
    const inp = document.createElement("input");
    inp.className = "ci-rename";
    inp.type = "text";
    inp.maxLength = 80;
    inp.placeholder = "chat title";
    inp.value = c.title === "New chat" ? "" : c.title;
    inp.setAttribute("aria-label", "Rename chat");
    main.innerHTML = "";
    main.appendChild(inp);
    inp.focus();
    inp.select();
    let finished = false;
    const commit = (ok) => {
      if (finished) return;
      finished = true;
      const v = inp.value.trim();
      if (ok && v) {
        c.title = v.slice(0, 80);
        save();
      }
      renderSidebar();
    };
    inp.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter") {
        e.preventDefault();
        commit(true);
      } else if (e.key === "Escape") {
        e.preventDefault();
        commit(false);
      }
    });
    inp.addEventListener("blur", () => commit(true));
    inp.addEventListener("click", (e) => e.stopPropagation());
  }

  function chatItem(c) {
    const row = document.createElement("div");
    row.className = "chat-item" + (c.id === state.active ? " active" : "");
    row.tabIndex = 0;
    row.setAttribute("role", "button");
    row.setAttribute("aria-current", c.id === state.active ? "true" : "false");
    row.title = c.title;
    row.onclick = () => selectChat(c.id);
    row.onkeydown = (e) => {
      if (e.target !== row) return;
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        selectChat(c.id);
      }
    };
    const main = document.createElement("div");
    main.className = "ci-main";
    const t = document.createElement("span");
    t.className = "ci-title";
    t.textContent = c.title || "New chat";
    if (run && run.chatId === c.id) {
      const dot = document.createElement("span");
      dot.className = "live-dot";
      dot.style.marginLeft = "6px";
      dot.title = "running";
      t.appendChild(dot);
    }
    const meta = document.createElement("span");
    meta.className = "ci-meta";
    const turns = c.msgs.filter((m) => m.role === "user").length;
    meta.textContent =
      turns + (turns === 1 ? " turn" : " turns") + " · " + relTime(c.updated);
    main.append(t, meta);
    main.ondblclick = (e) => {
      e.stopPropagation();
      beginRename(c, main);
    };
    row.appendChild(main);

    const acts = document.createElement("div");
    acts.className = "ci-acts";
    const ren = document.createElement("button");
    ren.type = "button";
    ren.title = "Rename chat";
    ren.setAttribute("aria-label", "Rename chat");
    ren.textContent = "✎";
    ren.onclick = (e) => {
      e.stopPropagation();
      beginRename(c, main);
    };
    ren.onkeydown = (e) => e.stopPropagation();
    const del = document.createElement("button");
    del.type = "button";
    del.title = "Delete chat";
    del.setAttribute("aria-label", "Delete chat");
    del.textContent = "✕";
    del.onclick = (e) => {
      e.stopPropagation();
      askDelete(c);
    };
    del.onkeydown = (e) => e.stopPropagation();
    acts.append(ren, del);
    row.appendChild(acts);
    return row;
  }

  function renderSidebar() {
    const host = $("chats");
    host.innerHTML = "";
    const q = ($("q").value || "").trim().toLowerCase();
    const all = sortChats(state.chats.filter((c) => c.msgs.length > 0));
    const list = q
      ? all.filter(
          (c) =>
            (c.title || "").toLowerCase().includes(q) ||
            c.msgs.some((m) => (m.text || "").toLowerCase().includes(q)),
        )
      : all;
    if (!list.length) {
      const note = document.createElement("div");
      note.className = "chats-note";
      note.textContent = q
        ? "no chats match “" + $("q").value.trim() + "”"
        : "no conversations yet — send a task to start one";
      host.appendChild(note);
    } else {
      for (const c of list) host.appendChild(chatItem(c));
    }
    const n = all.length;
    $("chatcount").textContent = n ? n + (n === 1 ? " chat" : " chats") : "";
  }

  function renderAll() {
    renderSidebar();
    render();
  }

  /* ---------- chat navigation ---------- */
  function selectChat(id) {
    if (id === state.active) {
      closeSide();
      return;
    }
    if (run) run.ctrl.abort();
    const old = state.chats.find((c) => c.id === state.active);
    state.active = id;
    if (old && old.msgs.length === 0)
      state.chats = state.chats.filter((c) => c !== old);
    pinned = true;
    save();
    setInputFor(activeChat());
    renderAll();
    closeSide();
  }

  function newChat() {
    if (run) run.ctrl.abort();
    const cur = activeChat();
    if (!cur.msgs.length) {
      closeSide();
      inEl.focus();
      return;
    }
    const c = blankChat();
    state.chats.push(c);
    state.active = c.id;
    pinned = true;
    save();
    setInputFor(c);
    renderAll();
    closeSide();
    inEl.focus();
  }

  function askDelete(c) {
    if (
      c.msgs.length &&
      !confirm(
        "Delete “" +
          String(c.title || "chat").slice(0, 60) +
          "”? This cannot be undone.",
      )
    )
      return;
    deleteChat(c.id);
  }
  function deleteChat(id) {
    if (run && run.chatId === id) run.ctrl.abort();
    const i = state.chats.findIndex((c) => c.id === id);
    if (i < 0) return;
    const gone = state.chats.splice(i, 1)[0];
    if (state.active === id) {
      const next = sortChats(state.chats.filter((c) => c.msgs.length > 0))[0];
      if (next) state.active = next.id;
      else {
        const c = blankChat();
        state.chats.push(c);
        state.active = c.id;
      }
      pinned = true;
      setInputFor(activeChat());
    }
    save();
    renderAll();
    if (gone)
      toast("deleted “" + String(gone.title || "chat").slice(0, 40) + "”");
  }

  function closeSide() {
    $("app").classList.remove("side-open");
  }
  function toggleSide() {
    if (mq.matches) $("app").classList.toggle("side-open");
    else {
      const collapsed = $("app").classList.toggle("collapsed");
      try {
        localStorage.setItem("mosq-side", collapsed ? "collapsed" : "open");
      } catch (e) {}
    }
  }
  function openSearch() {
    if (mq.matches) $("app").classList.add("side-open");
    else $("app").classList.remove("collapsed");
    $("q").focus();
    $("q").select();
  }

  /* ---------- editing a user message ---------- */
  function startEdit(msgEl, idx) {
    if (run) {
      toast("stop the active run before editing", "bad");
      return;
    }
    const chat = activeChat();
    const m = chat.msgs[idx];
    if (!m || msgEl.querySelector(".edit-box")) return;
    msgEl.innerHTML = "";
    const ta = document.createElement("textarea");
    ta.className = "edit-box";
    ta.value = m.text;
    ta.rows = Math.min(8, Math.max(2, m.text.split("\n").length));
    ta.setAttribute("aria-label", "Edit message");
    const rowEl = document.createElement("div");
    rowEl.className = "edit-row";
    const hint = document.createElement("span");
    hint.className = "dim";
    hint.style.fontSize = "11px";
    hint.textContent = "Enter save · Esc cancel";
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "mini";
    cancel.textContent = "Cancel";
    const saveB = document.createElement("button");
    saveB.type = "button";
    saveB.className = "mini";
    saveB.textContent = "Save & resend";
    rowEl.append(hint, cancel, saveB);
    msgEl.append(ta, rowEl);
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
    const done = (commit) => {
      if (!msgEl.isConnected) return;
      if (!commit) {
        render();
        return;
      }
      const text = ta.value.trim();
      if (!text) {
        toast("message is empty", "bad");
        ta.focus();
        return;
      }
      if (byteLen(text) > LIMIT) {
        toast("task is over the 8 KiB limit", "bad");
        ta.focus();
        return;
      }
      if (idx === 0 && chat.title === autoTitle(m.text))
        chat.title = autoTitle(text) || chat.title;
      chat.msgs = chat.msgs.slice(0, idx);
      chat.updated = Date.now();
      pinned = true;
      launch(chat, text, true);
    };
    cancel.onclick = () => done(false);
    saveB.onclick = () => done(true);
    ta.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        done(false);
      } else if (
        e.key === "Enter" &&
        !e.shiftKey &&
        !e.isComposing &&
        e.keyCode !== 229
      ) {
        e.preventDefault();
        done(true);
      }
    });
  }
  /* ---------- run lifecycle ---------- */
  function setRunningUi(on) {
    $("send").disabled = on;
    $("stop").disabled = !on;
    document.title = on ? "mosquito · running…" : "mosquito";
  }
  function setInputFor(chat) {
    inEl.value = (chat && chat.draft) || "";
    grow();
    updateCount();
  }
  function grow() {
    inEl.style.height = "auto";
    inEl.style.height = Math.min(inEl.scrollHeight + 2, 220) + "px";
  }
  function updateCount() {
    const bytes = byteLen(inEl.value);
    const c = $("count");
    let txt;
    if (bytes === 0) txt = "0 B";
    else if (bytes < 1024) txt = bytes + " B";
    else txt = (bytes / 1024).toFixed(1) + " / 8 KiB";
    c.textContent = txt;
    c.classList.toggle("warn", bytes > LIMIT * 0.875 && bytes <= LIMIT);
    c.classList.toggle("over", bytes > LIMIT);
    c.title = bytes + " bytes of " + LIMIT + " allowed (UTF-8)";
  }
  function token() {
    return $("tok").value || "";
  }

  function launch(chat, task, fromEdit) {
    const am = { role: "assistant", text: "", live: true, at: Date.now() };
    chat.msgs.push({ role: "user", text: task, at: Date.now() });
    chat.msgs.push(am);
    chat.draft = "";
    chat.updated = Date.now();
    if (!fromEdit && (!chat.title || chat.title === "New chat"))
      chat.title = autoTitle(task) || "New chat";
    state.active = chat.id;
    const my = {
      ctrl: new AbortController(),
      t0: Date.now(),
      am,
      chatId: chat.id,
      timer: 0,
      lastPaint: 0,
    };
    run = my;
    pinned = true;
    setRunningUi(true);
    save();
    renderAll();
    startRun(my, task);
  }

  function startRun(my, task) {
    const am = my.am;
    const chatId = my.chatId;
    $("sr-status").textContent = "mosquito is working";
    my.timer = setInterval(() => {
      if (run !== my) return;
      const el = log.querySelector(".msg.assistant.live .live-line .el");
      if (el) el.textContent = fmtElapsed(Date.now() - my.t0);
    }, 250);
    (async () => {
      try {
        const res = await fetch("/mosquito", {
          method: "POST",
          signal: my.ctrl.signal,
          headers: {
            "content-type": "application/json",
            "x-mosq-token": token(),
          },
          body: JSON.stringify({
            task,
            model: $("model").value.trim(),
            chat_id: chatId,
          }),
        });
        if (!res.ok) {
          const msg = await res.text().catch(() => "");
          am.text = (msg || "HTTP " + res.status).trim();
          am.live = false;
          am.http = res.status;
          if (res.status === 429)
            toast(
              "mosquito is busy — one run at a time; retry in a moment",
              "bad",
            );
          else if (res.status === 401)
            toast("bad or missing token — open token in the header", "bad");
          else if (res.status === 413)
            toast("task exceeds the 8 KiB server limit", "bad");
          else toast("request failed (HTTP " + res.status + ")", "bad");
          finishRun(my, res.status);
          return;
        }
        const rd = res.body.getReader();
        const dec = new TextDecoder();
        for (;;) {
          const { done, value } = await rd.read();
          if (done) break;
          am.text += dec.decode(value, { stream: true });
          const now = Date.now();
          if (now - my.lastPaint >= 80) {
            my.lastPaint = now;
            paintLive(my);
          }
        }
        am.text += dec.decode();
        finishRun(my);
      } catch (e) {
        if (e && e.name === "AbortError") am.stopped = true;
        else {
          am.text +=
            (am.text ? "\n" : "") +
            "network error: " +
            (e && e.message ? e.message : String(e));
          am.exit = "err";
        }
        finishRun(my);
      }
    })();
  }

  function paintLive(my) {
    if (!run || run !== my || state.active !== my.chatId) return;
    const live = log.querySelector(".msg.assistant.live");
    if (!live) return;
    const body = live.querySelector(".body");
    if (body)
      body.innerHTML =
        md(cleanStream(my.am.text), true) + '<span class="caret"></span>';
    const steps = (my.am.text.match(/^mosquito: step \d+: tool call$/gm) || [])
      .length;
    const st = live.querySelector(".live-line .steps");
    if (st) {
      if (steps) {
        st.textContent = steps + (steps === 1 ? " step" : " steps");
        st.hidden = false;
      } else {
        st.hidden = true;
      }
    }
    const el = live.querySelector(".live-line .el");
    if (el) el.textContent = fmtElapsed(Date.now() - my.t0);
    if (pinned) scrollBottom();
    else updateToBottom();
  }

  function finishRun(my, httpStatus) {
    const am = my.am;
    clearInterval(my.timer);
    am.live = false;
    am.secs = (Date.now() - my.t0) / 1000;
    if (httpStatus) am.text = String(am.text || "").trim();
    else if (am.stopped) am.text = cleanStream(am.text || "").trim();
    else finalizeText(am);
    const activeRun = run === my;
    if (activeRun) {
      run = null;
      setRunningUi(false);
    }
    const chat = state.chats.find((c) => c.id === my.chatId);
    if (chat) chat.updated = Date.now();
    let statusMsg;
    if (am.stopped) statusMsg = "run stopped";
    else if (httpStatus) statusMsg = "run failed with HTTP " + httpStatus;
    else statusMsg = "answer ready" + (am.exit ? ", exit " + am.exit : "");
    $("sr-status").textContent = statusMsg;
    save();
    renderAll();
    if (!am.stopped && !httpStatus && am.exit && String(am.exit) !== "0")
      toast("mosquito exited " + am.exit, "bad");
  }

  function send() {
    const task = inEl.value.trim();
    if (!task || run) return;
    if (byteLen(task) > LIMIT) {
      toast("task is over the 8 KiB limit — trim it first", "bad");
      updateCount();
      inEl.focus();
      return;
    }
    const chat = activeChat();
    inEl.value = "";
    grow();
    updateCount();
    pinned = true;
    launch(chat, task, false);
  }

  function regen(idx) {
    if (run) {
      toast("a run is active — stop it first", "bad");
      return;
    }
    const chat = activeChat();
    const m = chat.msgs[idx];
    if (!m || m.role !== "assistant") return;
    let u = idx - 1;
    while (u >= 0 && chat.msgs[u].role !== "user") u--;
    if (u < 0) return;
    const task = chat.msgs[u].text;
    chat.msgs = chat.msgs.slice(0, u);
    chat.updated = Date.now();
    pinned = true;
    launch(chat, task, true);
  }

  /* ---------- message / code actions (delegated) ---------- */
  function flash(btn, ok, orig) {
    btn.classList.toggle("done", ok);
    btn.textContent = ok ? "copied ✓" : "copy failed";
    setTimeout(() => {
      if (!btn.isConnected) return;
      btn.classList.remove("done");
      btn.textContent = orig;
    }, 1400);
  }
  log.addEventListener("click", (e) => {
    const target = e.target;
    if (!target || !target.closest) return;
    const codeBtn = target.closest(".code-copy");
    if (codeBtn) {
      const wrap = codeBtn.closest(".code-wrap");
      const code = wrap && wrap.querySelector("pre code");
      if (!code) return;
      const orig = codeBtn.textContent;
      copyText(code.textContent || "").then((ok) => {
        if (ok) {
          codeBtn.classList.add("done");
          codeBtn.textContent = "copied ✓";
          setTimeout(() => {
            if (codeBtn.isConnected) {
              codeBtn.classList.remove("done");
              codeBtn.textContent = orig;
            }
          }, 1400);
        } else codeBtn.textContent = "copy failed";
      });
      return;
    }
    const btn = target.closest("[data-act]");
    if (!btn) return;
    const msgEl = btn.closest(".msg");
    const idx = msgEl ? Number(msgEl.dataset.idx) : -1;
    const chat = activeChat();
    const m = chat.msgs[idx];
    if (!m) return;
    const kind = btn.dataset.act;
    if (kind === "copy") {
      const orig = btn.textContent;
      copyText(m.text || "").then((ok) => flash(btn, ok, orig));
    } else if (kind === "regen") regen(idx);
    else if (kind === "edit") startEdit(msgEl, idx);
  });

  /* ---------- export ---------- */
  function exportChat() {
    const c = activeChat();
    if (!c.msgs.length) {
      toast("nothing to export yet");
      return;
    }
    let out = "# mosquito chat — " + c.title + "\n\n";
    for (const m of c.msgs) {
      if (m.role === "user") {
        out += "## You\n\n" + m.text + "\n\n";
      } else {
        const bits = [];
        if (m.secs) bits.push(Number(m.secs).toFixed(1) + "s");
        if (m.exit !== undefined && m.exit !== null && m.exit !== "")
          bits.push("exit " + m.exit);
        if (m.http) bits.push("HTTP " + m.http);
        if (m.stopped) bits.push("stopped");
        out +=
          "## mosquito" +
          (bits.length ? " (" + bits.join(", ") + ")" : "") +
          "\n\n";
        out += (m.text || "(no output)") + "\n\n";
        if (m.diag) out += "### diagnostics\n\n```\n" + m.diag + "\n```\n\n";
      }
    }
    const d = new Date();
    const stamp =
      d.getFullYear() +
      pad2(d.getMonth() + 1) +
      pad2(d.getDate()) +
      "-" +
      pad2(d.getHours()) +
      pad2(d.getMinutes());
    const blob = new Blob([out], { type: "text/markdown" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "mosquito-" + slug(c.title) + "-" + stamp + ".md";
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      a.remove();
      URL.revokeObjectURL(url);
    }, 0);
    toast("chat exported as Markdown", "ok");
  }

  /* ---------- models / health ---------- */
  function loadModels(manual) {
    const pill = $("health");
    pill.textContent = "checking…";
    pill.className = "pill";
    fetch("__MODELS_URL__", { cache: "no-store" })
      .then((r) => {
        if (!r.ok) throw new Error("HTTP " + r.status);
        return r.json();
      })
      .then((j) => {
        const models = Array.isArray(j && j.models) ? j.models.map(String) : [];
        const dl = $("models");
        dl.innerHTML = "";
        for (const m of models) {
          const o = document.createElement("option");
          o.value = m;
          dl.appendChild(o);
        }
        let saved = "";
        try {
          saved = localStorage.getItem("mosq-model") || "";
        } catch (e) {}
        const cur = $("model").value.trim();
        const chosen =
          (saved && (models.length === 0 || models.includes(saved)) && saved) ||
          (cur && models.includes(cur) && cur) ||
          (j && j.default && String(j.default)) ||
          models[0] ||
          "";
        $("model").value = chosen;
        pill.textContent = "● live";
        pill.className = "pill ok";
        pill.title = "Agent service online — click to recheck";
        modelRetry = 0;
      })
      .catch(() => {
        pill.textContent = "○ waking";
        pill.className = "pill bad";
        pill.title =
          "Service unreachable — free tier may be waking (30–60 s); click to retry";
        if (manual)
          toast(
            "service unreachable — free tier may be waking (30–60 s); click to retry",
            "bad",
          );
        else if (modelRetry < 3) {
          modelRetry++;
          setTimeout(() => loadModels(false), 15000);
        }
      });
  }

  /* ---------- theme / sidebar persistence ---------- */
  function applyTheme(t) {
    if (t === "light") document.documentElement.dataset.theme = "light";
    else document.documentElement.removeAttribute("data-theme");
    const b = $("theme");
    const label =
      t === "light" ? "Switch to dark theme" : "Switch to light theme";
    b.textContent = t === "light" ? "☾" : "☀";
    b.title = label;
    b.setAttribute("aria-label", label);
  }
  let theme = "dark";
  try {
    if (localStorage.getItem("mosq-theme") === "light") theme = "light";
  } catch (e) {}

  /* ---------- wiring ---------- */
  $("theme").onclick = () => {
    theme = theme === "light" ? "dark" : "light";
    try {
      localStorage.setItem("mosq-theme", theme);
    } catch (e) {}
    applyTheme(theme);
  };
  $("openside").onclick = toggleSide;
  $("closeside").onclick = closeSide;
  $("scrim").onclick = closeSide;
  $("newchat").onclick = newChat;
  $("export").onclick = exportChat;
  $("health").onclick = () => {
    modelRetry = 0;
    loadModels(true);
  };
  $("send").onclick = send;
  $("stop").onclick = () => {
    if (run) run.ctrl.abort();
  };
  $("tobottom").onclick = () => {
    pinned = true;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches)
      scrollBottom();
    else {
      log.scrollTo({ top: log.scrollHeight, behavior: "smooth" });
      updateToBottom();
    }
  };
  $("q").addEventListener("input", renderSidebar);
  $("model").addEventListener("change", () => {
    try {
      localStorage.setItem("mosq-model", $("model").value.trim());
    } catch (e) {}
  });

  let tok = "";
  try {
    tok =
      document.documentElement.dataset.token ||
      localStorage.getItem("mosq-token") ||
      "";
  } catch (e) {
    tok = document.documentElement.dataset.token || "";
  }
  $("tok").value = tok;
  $("tok").oninput = () => {
    try {
      localStorage.setItem("mosq-token", $("tok").value);
    } catch (e) {}
  };
  $("tok").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      $("savetok").click();
    }
  });
  $("savetok").onclick = () => {
    try {
      localStorage.setItem("mosq-token", $("tok").value);
    } catch (e) {}
    $("adv").open = false;
    toast("token saved locally", "ok");
  };

  document.addEventListener("click", (e) => {
    const adv = $("adv");
    if (adv && adv.open && !adv.contains(e.target)) adv.open = false;
  });

  inEl.addEventListener("input", () => {
    grow();
    updateCount();
    const c = activeChat();
    c.draft = inEl.value;
    saveSoon();
  });
  inEl.addEventListener("compositionend", () => {
    compEnd = Date.now();
  });
  inEl.addEventListener("paste", () => {
    setTimeout(() => {
      grow();
      updateCount();
    }, 0);
  });
  inEl.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || e.shiftKey) return;
    if (e.isComposing || e.keyCode === 229 || Date.now() - compEnd < 60) return;
    e.preventDefault();
    send();
  });

  log.addEventListener(
    "scroll",
    () => {
      const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 48;
      if (atBottom !== pinned) {
        pinned = atBottom;
        updateToBottom();
      }
    },
    { passive: true },
  );

  document.addEventListener("keydown", (e) => {
    const t = e.target;
    const typing =
      t &&
      (t.tagName === "INPUT" ||
        t.tagName === "TEXTAREA" ||
        t.tagName === "SELECT" ||
        t.isContentEditable);
    const mod = e.ctrlKey || e.metaKey;
    if (mod && !e.altKey && e.key.toLowerCase() === "k") {
      e.preventDefault();
      openSearch();
      return;
    }
    if (mod && e.shiftKey && e.key.toLowerCase() === "o") {
      e.preventDefault();
      newChat();
      return;
    }
    if (e.key === "/" && !typing && !mod && !e.altKey) {
      e.preventDefault();
      inEl.focus();
      return;
    }
    if (e.key === "Escape") {
      closeSide();
      const adv = $("adv");
      if (adv && adv.open) adv.open = false;
    }
  });

  window.addEventListener("pagehide", save);
  window.addEventListener("beforeunload", save);

  /* ---------- init ---------- */
  drawBg();
  window.addEventListener("resize", drawBg);
  applyTheme(theme);
  try {
    if (localStorage.getItem("mosq-side") === "collapsed")
      $("app").classList.add("collapsed");
  } catch (e) {}
  setInputFor(activeChat());
  save();
  renderAll();
  loadModels(false);
})();

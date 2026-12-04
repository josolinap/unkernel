// SPDX-License-Identifier: MIT
// Copyright (C) 2026 josolinap
// Local end-to-end proof for the wisp server: handshake, a real HTTP fetch
// through the TCP relay, refusals (private target, UDP), the SDK's own
// wispBackend client, and Origin enforcement. Run: node selftest.mjs

import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import WebSocket from "ws";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = 8091,
  PORT2 = 8092;
let pass = 0,
  fail = 0;
const ok = (name, cond, detail = "") => {
  if (cond) {
    pass++;
    console.log(`  PASS ${name}${detail ? ` — ${detail}` : ""}`);
  } else {
    fail++;
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function startServer(port, env = {}) {
  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: HERE,
    env: { ...process.env, PORT: String(port), HOST: "127.0.0.1", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (d) => process.stdout.write(`    [srv] ${d}`));
  child.stderr.on("data", (d) => process.stdout.write(`    [srv!] ${d}`));
  return child;
}

async function waitListen(port) {
  for (let i = 0; i < 60; i++) {
    try {
      await fetch(`http://127.0.0.1:${port}/`);
      return true;
    } catch {
      await sleep(100);
    }
  }
  throw new Error(`server on :${port} did not come up`);
}

const pkt = (type, id, payload = Buffer.alloc(0)) => {
  const b = Buffer.alloc(5 + payload.length);
  b[0] = type;
  b.writeUInt32LE(id, 1);
  payload.copy(b, 5);
  return b;
};

/** A raw wisp client speaking the SDK dialect, with packet collection. */
function openWisp(port, origin) {
  const ws = new WebSocket(
    `ws://127.0.0.1:${port}/`,
    origin ? { headers: { origin } } : {},
  );
  const packets = [];
  const state = { open: false, err: null };
  ws.on("open", () => {
    state.open = true;
  });
  ws.on("error", (e) => {
    state.err = e;
  });
  ws.on("message", (data) => packets.push(Buffer.from(data)));
  const next = async (pred, timeoutMs = 25_000, what = "packet") => {
    const t0 = Date.now();
    for (;;) {
      const idx = packets.findIndex(pred);
      if (idx >= 0) return packets.splice(idx, 1)[0];
      if (state.err) throw new Error(`socket error: ${state.err.message}`);
      if (Date.now() - t0 > timeoutMs)
        throw new Error(`timeout waiting for ${what}`);
      await sleep(25);
    }
  };
  const waitErr = async (timeoutMs = 10_000) => {
    for (let i = 0; i < timeoutMs / 25; i++) {
      if (state.err) return state.err;
      await sleep(25);
    }
    throw new Error("no error arrived");
  };
  return { ws, packets, next, waitErr, state };
}

async function main() {
  console.log("== server 1: origins unrestricted (local dev mode) ==");
  const srv = startServer(PORT);
  await waitListen(PORT);

  {
    const c = openWisp(PORT, "");
    await new Promise((r) => c.ws.on("open", r));
    const hs = await c.next(
      (p) => p.length >= 9 && p[0] === 0x03 && p.readUInt32LE(1) === 0,
      10_000,
      "handshake CONTINUE on stream 0",
    );
    ok(
      "handshake: CONTINUE on stream 0",
      true,
      `initial credit ${hs.readUInt32LE(5)} packets`,
    );

    const req = Buffer.from(
      "GET / HTTP/1.1\r\nHost: example.com\r\nUser-Agent: wisp-selftest\r\nConnection: close\r\n\r\n",
    );
    c.ws.send(
      pkt(
        0x01,
        1,
        Buffer.concat([
          Buffer.from([0x01]),
          (() => {
            const p = Buffer.alloc(2);
            p.writeUInt16LE(80, 0);
            return p;
          })(),
          Buffer.from("example.com"),
        ]),
      ),
    );
    c.ws.send(pkt(0x02, 1, req));
    let body = Buffer.alloc(0),
      closeReason = -1;
    for (;;) {
      const p = await c.next(
        (q) => (q[0] === 0x02 || q[0] === 0x04) && q.readUInt32LE(1) === 1,
        25_000,
        "stream 1 data/close",
      );
      if (p[0] === 0x04) {
        closeReason = p[5];
        break;
      }
      body = Buffer.concat([body, p.subarray(5)]);
      if (body.toString("latin1").includes("</html>")) break;
    }
    const text = body.toString("latin1");
    ok(
      "tcp relay: real HTTP fetch through the proxy",
      text.includes("HTTP/1.1") && text.includes("Example Domain"),
      `${body.length} bytes, status ${text.split("\r\n")[0]}`,
    );
    if (closeReason === -1) {
      const p = await c.next(
        (q) => q[0] === 0x04 && q.readUInt32LE(1) === 1,
        10_000,
        "stream 1 close",
      );
      closeReason = p[5];
    }
    ok(
      "tcp relay: clean close on remote FIN",
      closeReason === 0x02,
      `reason 0x${closeReason.toString(16)}`,
    );

    c.ws.send(
      pkt(
        0x01,
        2,
        Buffer.concat([
          Buffer.from([0x01]),
          (() => {
            const p = Buffer.alloc(2);
            p.writeUInt16LE(59999, 0);
            return p;
          })(),
          Buffer.from("127.0.0.1"),
        ]),
      ),
    );
    const p2 = await c.next(
      (q) => q[0] === 0x04 && q.readUInt32LE(1) === 2,
      15_000,
      "stream 2 close",
    );
    ok(
      "private target refused",
      p2[5] === 0x44 || p2[5] === 0x48,
      `reason 0x${p2[5].toString(16)} (refused/blocked)`,
    );

    c.ws.send(
      pkt(
        0x01,
        3,
        Buffer.concat([
          Buffer.from([0x02]),
          (() => {
            const p = Buffer.alloc(2);
            p.writeUInt16LE(53, 0);
            return p;
          })(),
          Buffer.from("1.1.1.1"),
        ]),
      ),
    );
    const p3 = await c.next(
      (q) => q[0] === 0x04 && q.readUInt32LE(1) === 3,
      10_000,
      "stream 3 close",
    );
    ok(
      "udp refused (not carried)",
      p3[5] === 0x48,
      `reason 0x${p3[5].toString(16)}`,
    );
    c.ws.close();
  }

  {
    console.log("== the SDK's own client (js/core/net-wisp.ts) ==");
    try {
      const { wispBackend } = await import(
        path.join(HERE, "../../js/core/net-wisp.ts")
      );
      const logs = [];
      const backend = wispBackend(`ws://127.0.0.1:${PORT}/`, {
        log: (m) => {
          logs.push(m);
          console.log(`    [sdk] ${m}`);
        },
      });
      const body = await new Promise((resolve, reject) => {
        let buf = Buffer.alloc(0);
        const conn = backend.connect(
          { host: "example.com", port: 80 },
          {
            onConnect: () =>
              conn.write(
                Buffer.from(
                  "GET / HTTP/1.1\r\nHost: example.com\r\nUser-Agent: wisp-sdk-selftest\r\nConnection: close\r\n\r\n",
                ),
              ),
            onData: (u8) => {
              buf = Buffer.concat([buf, Buffer.from(u8)]);
              if (buf.toString("latin1").includes("</html>")) {
                conn.destroy();
                resolve(buf);
              }
            },
            onDrain: () => {},
            onClose: (err) => {
              if (buf.length) resolve(buf);
              else reject(err ?? new Error("closed empty"));
            },
          },
        );
        setTimeout(
          () => reject(new Error(`sdk client timeout (${buf.length} bytes)`)),
          25_000,
        );
      });
      ok(
        "sdk wispBackend end-to-end",
        body.toString("latin1").includes("Example Domain"),
        `${body.length} bytes via the page's own client`,
      );
      backend.close();
    } catch (e) {
      ok(
        "sdk wispBackend end-to-end",
        false,
        `${e.message} (import chain may need the full SDK runtime)`,
      );
    }
  }

  console.log("== server 2: ORIGIN_ALLOW enforced ==");
  srv.kill();
  const srv2 = startServer(PORT2, {
    ORIGIN_ALLOW: "https://unkernel-web.onrender.com",
  });
  await waitListen(PORT2);
  {
    const c = openWisp(PORT2, "https://evil.example");
    const err = await c.waitErr(10_000);
    ok(
      "upgrade refused for foreign origin",
      /403/.test(err.message),
      err.message,
    );
  }
  {
    const c = openWisp(PORT2, "https://unkernel-web.onrender.com");
    await new Promise((r) => c.ws.on("open", r));
    const hs = await c.next(
      (p) => p.length >= 9 && p[0] === 0x03 && p.readUInt32LE(1) === 0,
      10_000,
      "handshake",
    );
    ok(
      "upgrade allowed for the site's origin",
      hs.readUInt32LE(5) > 0,
      `credit ${hs.readUInt32LE(5)}`,
    );
    c.ws.close();
  }
  srv2.kill();

  console.log(`\n== selftest: ${pass} pass, ${fail} fail ==`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  console.error(`selftest crashed: ${e?.stack || e}`);
  process.exit(1);
});

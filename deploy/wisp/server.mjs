// SPDX-License-Identifier: MIT
// Copyright (C) 2026 josolinap
// Minimal Wisp server for the unkernel page's guest networking, speaking the
// wire dialect of js/core/net-wisp.ts (the SDK's own, not upstream wisp v1):
//
//   packets over one WebSocket, [type u8][stream id u32 LE][payload]:
//     0x01 CONNECT  type u8 (1=TCP, 2=UDP), port u16 LE, hostname utf8  client -> server
//     0x02 DATA     bytes                                               both
//     0x03 CONTINUE buffer remaining u32 (packets)                      server -> client
//     0x04 CLOSE    reason u8                                           both
//
//   * The server opens with CONTINUE on stream 0 (the per-stream packet
//     credit of TCP streams; the client resolves its handshake on it).
//   * No connect acknowledgement: the server relays on 'connect' and reports
//     failures as CLOSE 0x42/0x43/0x44 (unreachable/timeout/refused).
//   * No half-close: a remote FIN is a clean CLOSE (0x02), as the client expects.
//   * UDP is not carried: UDP CONNECTs get CLOSE 0x48 (the page's DHCP and DNS
//     are the SDK's own, server-side UDP is not needed for apk/apt/https).
//
// Hardening: the upgrade is refused unless the Origin header is in
// ORIGIN_ALLOW (comma-separated; unset allows all, for local development),
// streams are capped per connection, and loopback / private / link-local
// targets are refused (a guest must reach the internet, not the host side).

import { createServer as createHttpServer } from "node:http";
import net from "node:net";
import { WebSocketServer } from "ws";

const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || "0.0.0.0";
const ORIGIN_ALLOW = (
  process.env.ORIGIN_ALLOW || "https://unkernel-web.onrender.com"
)
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const INITIAL_CREDIT = Number(process.env.WISP_CREDIT || 1024); // packets per TCP stream
const MAX_STREAMS = Number(process.env.WISP_MAX_STREAMS || 32);
const MAX_PAYLOAD = 2 * 1024 * 1024;
const CONNECT_TIMEOUT_MS = 10_000;

const CLOSE = {
  UNSPECIFIED: 0x01,
  CLEAN: 0x02,
  NETWORK: 0x03,
  INVALID_INFO: 0x41,
  UNREACHABLE: 0x42,
  TIMEOUT: 0x43,
  REFUSED: 0x44,
  BLOCKED: 0x48,
};
const TYPE_TCP = 0x01,
  TYPE_UDP = 0x02;

const log = (msg) => console.log(`[wisp] ${new Date().toISOString()} ${msg}`);

const isPrivateV4 = (v4) => {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(v4);
  if (!m) return false;
  const [a, b] = m.slice(1).map(Number);
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    a >= 224
  );
};

const isPrivateTarget = (host, ip) => {
  const h = String(host || "").toLowerCase();
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local"))
    return true;
  if (
    h === "::1" ||
    h.startsWith("fc") ||
    h.startsWith("fd") ||
    h.startsWith("fe80")
  )
    return true;
  if (ip) {
    if (net.isIPv4(ip)) return isPrivateV4(ip);
    const l = ip.toLowerCase();
    return (
      l === "::1" ||
      l.startsWith("fc") ||
      l.startsWith("fd") ||
      l.startsWith("fe80") ||
      l.startsWith("::ffff:127.")
    );
  }
  return isPrivateV4(h);
};

function handleUpgrade(req, socket) {
  const origin = req.headers.origin || "";
  if (ORIGIN_ALLOW.length && !ORIGIN_ALLOW.includes(origin)) {
    log(`upgrade refused: origin ${origin || "(none)"} not allowed`);
    socket.write("HTTP/1.1 403 Forbidden\r\nconnection: close\r\n\r\n");
    socket.destroy();
    return false;
  }
  return true;
}

function serveStream(ws, streams, id, kind, port, hostname) {
  if (streams.size >= MAX_STREAMS)
    return closeStream(ws, streams, id, CLOSE.INVALID_INFO);
  if (
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    !hostname ||
    hostname.length > 253
  )
    return closeStream(ws, streams, id, CLOSE.INVALID_INFO);
  if (kind === TYPE_UDP) {
    log(`stream ${id}: udp ${hostname}:${port} refused (not carried)`);
    return closeStream(ws, streams, id, CLOSE.BLOCKED);
  }
  if (isPrivateTarget(hostname, null)) {
    log(`stream ${id}: tcp ${hostname}:${port} refused (private target)`);
    return closeStream(ws, streams, id, CLOSE.BLOCKED);
  }
  const st = {
    pending: [],
    connecting: true,
    used: 0,
    continued: 0,
    sock: null,
  };
  streams.set(id, st);
  const bail = (reason, why) => {
    streams.delete(id);
    if (st.sock) st.sock.destroy();
    log(`stream ${id}: tcp ${hostname}:${port} ${why}`);
    closeStream(ws, streams, id, reason);
  };
  const sock = (st.sock = net.connect({ host: hostname, port, noDelay: true }));
  sock.setTimeout(CONNECT_TIMEOUT_MS, () =>
    bail(CLOSE.TIMEOUT, "connect timed out"),
  );
  sock.on("connect", () => {
    try {
      if (!streams.has(id)) return sock.destroy();
      sock.setTimeout(0);
      st.connecting = false;
      if (isPrivateTarget(hostname, sock.remoteAddress))
        return bail(CLOSE.BLOCKED, "resolved to a private address");
      log(`stream ${id}: tcp ${hostname}:${port} open (${sock.remoteAddress})`);
      for (const chunk of st.pending.splice(0)) sock.write(chunk);
    } catch (err) {
      bail(CLOSE.NETWORK, `connect handler error: ${err?.message}`);
    }
  });
  sock.on("data", (chunk) => {
    if (streams.has(id)) ws.send(pkt(0x02, id, chunk));
  });
  sock.on("error", (err) => {
    if (!streams.has(id)) return;
    const code = err?.code ?? "";
    if (st.connecting) {
      if (code === "ECONNREFUSED" || code === "ECONNRESET")
        bail(CLOSE.REFUSED, "refused");
      else if (code === "ENOTFOUND" || code === "EAI_AGAIN")
        bail(CLOSE.UNREACHABLE, "unreachable (dns)");
      else bail(CLOSE.NETWORK, `connect error ${code || err?.message}`);
    } else bail(CLOSE.NETWORK, `error ${code || err?.message}`);
  });
  sock.on("close", () => {
    if (streams.has(id)) {
      streams.delete(id);
      closeStream(ws, streams, id, CLOSE.CLEAN);
    }
  });
}

function closeStream(ws, streams, id, reason) {
  const b = Buffer.alloc(6);
  b[0] = 0x04;
  b.writeUInt32LE(id, 1);
  b[5] = reason;
  try {
    ws.send(b);
  } catch {}
}

function pkt(type, id, payload) {
  const b = Buffer.alloc(5 + (payload?.length ?? 0));
  b[0] = type;
  b.writeUInt32LE(id, 1);
  if (payload) Buffer.from(payload).copy(b, 5);
  return b;
}

function onWispPacket(ws, streams, msg) {
  if (msg.length < 5) return;
  const type = msg[0];
  const id = msg.readUInt32LE(1);
  const payload = msg.subarray(5);
  if (type === 0x04) {
    // client drop: destroy the socket, no reply
    const st = streams.get(id);
    streams.delete(id);
    if (st?.sock) st.sock.destroy();
    return;
  }
  if (type !== 0x01 && type !== 0x02) return; // CONTINUE from a client is meaningless here
  if (type === 0x01) {
    if (payload.length < 3)
      return closeStream(ws, streams, id, CLOSE.INVALID_INFO);
    const kind = payload[0];
    const port = payload.readUInt16LE(1);
    const hostname = payload.subarray(3).toString("utf8").trim();
    return serveStream(ws, streams, id, kind, port, hostname);
  }
  // DATA
  const st = streams.get(id);
  if (!st) return;
  st.used++;
  if (st.used - st.continued >= Math.floor(INITIAL_CREDIT / 2)) {
    st.continued = st.used;
    ws.send(
      pkt(
        0x03,
        id,
        (() => {
          const c = Buffer.alloc(4);
          c.writeUInt32LE(INITIAL_CREDIT, 0);
          return c;
        })(),
      ),
    );
  }
  const chunk = Buffer.from(payload);
  if (st.connecting) st.pending.push(chunk);
  else st.sock?.write(chunk);
}

const http = createHttpServer((req, res) => {
  res.writeHead(200, {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(
    `unkernel wisp ok (origins: ${ORIGIN_ALLOW.length ? ORIGIN_ALLOW.join(", ") : "any"})\n`,
  );
});

const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD });

http.on("upgrade", (req, socket, head) => {
  if (!handleUpgrade(req, socket)) return;
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
});

wss.on("connection", (ws, req) => {
  const streams = new Map();
  log(
    `client connected: origin ${req.headers.origin || "(none)"} ip ${req.socket.remoteAddress}`,
  );
  ws.send(
    pkt(
      0x03,
      0,
      (() => {
        const c = Buffer.alloc(4);
        c.writeUInt32LE(INITIAL_CREDIT, 0);
        return c;
      })(),
    ),
  );
  ws.on("message", (data) => {
    try {
      onWispPacket(ws, streams, data);
    } catch (err) {
      log(`packet error: ${err?.message}`);
    }
  });
  ws.on("close", () => {
    for (const st of streams.values()) st.sock?.destroy();
    streams.clear();
    log("client disconnected");
  });
  ws.on("error", () => {});
});

http.listen(PORT, HOST, () =>
  log(
    `listening on ${HOST}:${PORT} (credit ${INITIAL_CREDIT} packets, max ${MAX_STREAMS} streams, origins ${ORIGIN_ALLOW.length ? ORIGIN_ALLOW.join(", ") : "any"})`,
  ),
);

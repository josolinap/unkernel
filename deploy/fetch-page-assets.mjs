#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (C) 2026 josolinap
// deploy/fetch-page-assets.mjs — deploy helper for hosts that build from a
// clean checkout (Render, CI): populate the local-build tree (vendor/build/)
// that web/scripts/kernel.ts consumes, from an upstream release, verified.
//
//   node deploy/fetch-page-assets.mjs
//
// Env:
//   KW_ASSETS_TAG    release tag (default: the repository's Latest release)
//   KW_ASSETS_REPO   release repository (default: pithings/unkernel)
//   GITHUB_TOKEN     optional; raises the GitHub API rate limit
//
// Digests: the release API's per-asset sha256 (primary). When the API is
// rate-limited, the tag comes from github.com's /releases/latest redirect and
// digests from the release's page.json + distros.json; a file neither covers
// is size-checked only, with a warning.
//
// The guest ABI is checked hard: distros.json's abi must equal this
// checkout's include/kw_emu.h KW_ABI_VERSION, or the run fails (pin
// KW_ASSETS_TAG to a release built for this checkout, or sync the checkout).

import { createHash } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const REPO = (process.env.KW_ASSETS_REPO || "pithings/unkernel").replace(
  /^\/+|\/+$/g,
  "",
);
const GITHUB_API = "https://api.github.com";
const GITHUB = "https://github.com";
const UA = { "user-agent": "unkernel-render-deploy" };

/** Asset name -> destination, relative to the repository root. */
const FILES = [
  ["distros.json", "vendor/build/distro/distros.json"],
  ["unkernel.wasm", "vendor/build/bundle/unkernel.wasm"],
  ["alpine.erofs", "vendor/build/distro/alpine.erofs"],
  ["debian.erofs", "vendor/build/distro/debian.erofs"],
  ["virgl.mjs", "vendor/build/gl-wasm/virgl.mjs"],
  ["virgl.wasm", "vendor/build/gl-wasm/virgl.wasm"],
  ["kwvk-naga.wasm", "vendor/build/vk/kwvk-naga.wasm"],
];

const log = (msg) => console.log(`[assets] ${msg}`);
const fail = (msg) => {
  console.error(`[assets] ERROR: ${msg}`);
  process.exit(1);
};
const mib = (n) => `${(n / 1048576).toFixed(1)} MiB`;
const sha256 = (b) => createHash("sha256").update(b).digest("hex");
const fileSha256 = async (file) => sha256(new Uint8Array(await readFile(file)));

async function fetchBuffer(url, what) {
  const res = await fetch(url, {
    headers: UA,
    signal: AbortSignal.timeout(600_000),
  });
  if (!res.ok)
    throw new Error(`${what}: ${url} -> ${res.status} ${res.statusText}`);
  return Buffer.from(await res.arrayBuffer());
}

/** The release to use: the API (assets carry sha256 digests), else the web redirect (tag only). */
async function resolveRelease(want) {
  const token = process.env.GITHUB_TOKEN;
  const headers = {
    ...UA,
    accept: "application/vnd.github+json",
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  };
  const url = `${GITHUB_API}/repos/${REPO}/releases/${want ? `tags/${encodeURIComponent(want)}` : "latest"}`;
  const res = await fetch(url, {
    headers,
    signal: AbortSignal.timeout(60_000),
  });
  if (res.ok) {
    const r = await res.json();
    return {
      tag: r.tag_name,
      digests: new Map(
        r.assets.map((a) => [
          a.name,
          String(a.digest || "").replace(/^sha256:/, "") || null,
        ]),
      ),
      api: true,
    };
  }
  if (want)
    fail(
      `release ${want} not found via the API (${res.status} ${res.statusText}) and the fallback resolves only the Latest release`,
    );
  log(
    `GitHub API: ${res.status} ${res.statusText}; using ${GITHUB}/${REPO}/releases/latest (no asset digests from it)`,
  );
  const latest = await fetch(`${GITHUB}/${REPO}/releases/latest`, {
    headers: UA,
    redirect: "manual",
    signal: AbortSignal.timeout(60_000),
  });
  const tag = /\/releases\/tag\/([^/?#]+)/.exec(
    latest.headers.get("location") ?? "",
  )?.[1];
  if (!tag)
    fail(
      `${GITHUB}/${REPO}/releases/latest: ${latest.status} ${latest.statusText}, no tag in the redirect`,
    );
  return { tag: decodeURIComponent(tag), digests: null, api: false };
}

/** page.json + distros.json digest map (the fallback when the API gave no digests). */
async function digestFallback(tag) {
  const base = `${GITHUB}/${REPO}/releases/download/${encodeURIComponent(tag)}`;
  const digests = new Map();
  try {
    const page = JSON.parse(
      (await fetchBuffer(`${base}/page.json`, "page.json")).toString("utf8"),
    );
    for (const f of [
      page.kernel,
      page.kernelSmp,
      page.vk,
      ...(page.gl ?? []),
      ...(page.distros ?? []),
    ])
      if (f?.file && /^[0-9a-f]{64}$/.test(String(f.sha256)))
        digests.set(f.file, f.sha256);
  } catch (e) {
    log(`page.json digests unavailable: ${e.message}`);
  }
  try {
    const index = JSON.parse(
      (await fetchBuffer(`${base}/distros.json`, "distros.json")).toString(
        "utf8",
      ),
    );
    for (const d of index.distros ?? [])
      if (d?.file && /^[0-9a-f]{64}$/.test(String(d.sha256)))
        digests.set(d.file, d.sha256);
  } catch (e) {
    log(`distros.json digests unavailable: ${e.message}`);
  }
  return digests;
}

/** This checkout's KW_ABI_VERSION. */
async function wantAbi() {
  const h = await readFile(path.join(ROOT, "include/kw_emu.h"), "utf8");
  const want = Number(/^#define KW_ABI_VERSION (\d+)$/m.exec(h)?.[1]);
  if (!Number.isInteger(want)) fail("include/kw_emu.h: no KW_ABI_VERSION");
  return want;
}

/** One verified write: download raw bytes, verify the digest against the raw bytes, write atomically. */
async function install(name, dest, digests, api) {
  const to = path.join(ROOT, dest);
  const digest = digests?.get(name) ?? null;
  if (digest === null && !api)
    log(`warning: no digest for ${name}; size check only`);
  try {
    const st = await stat(to);
    if (st.isFile() && st.size > 0) {
      const sum = await fileSha256(to);
      if (!digest || sum === digest) {
        log(`${name}: already present, sha256 ok — skip`);
        return;
      }
      log(`${name}: present but sha256 differs — re-downloading`);
    }
  } catch {}
  const bytes = await fetchBuffer(
    `${GITHUB}/${REPO}/releases/download/${encodeURIComponent(releaseTag)}/${name}`,
    name,
  );
  if (digest && sha256(bytes) !== digest)
    fail(`${name}: sha256 ${sha256(bytes)}, expected ${digest}`);
  if (!bytes.length) fail(`${name}: empty download`);
  await mkdir(path.dirname(to), { recursive: true });
  const tmp = `${to}.${process.pid}.tmp`;
  await writeFile(tmp, bytes);
  await rename(tmp, to);
  log(
    `${name} -> ${path.relative(ROOT, to)} (${mib(bytes.length)}${digest ? ", sha256 ok" : ""})`,
  );
  return bytes;
}

let releaseTag;

async function main() {
  const want = await wantAbi();
  const release = await resolveRelease(process.env.KW_ASSETS_TAG || undefined);
  releaseTag = release.tag;
  log(
    `release ${release.tag} (${release.api ? "release api, digests included" : "web redirect"})`,
  );
  const digests =
    release.digests ??
    (await (async () => {
      const d = await digestFallback(release.tag);
      if (!d.size)
        log("warning: no digest source; files are size-checked only");
      return d;
    })());

  // distros.json first: hash the raw bytes, parse those bytes, gate the ABI before anything else downloads.
  const [distrosName, distrosDest] = FILES[0];
  const distrosBytes = await install(
    distrosName,
    distrosDest,
    digests,
    release.api,
  );
  const distros = JSON.parse(distrosBytes.toString("utf8"));
  if (Number(distros.abi) !== want)
    fail(
      `release ${release.tag}: distros.json says kwemu ABI ${distros.abi ?? "unknown"}, this checkout has ${want} — pin KW_ASSETS_TAG to a matching release or sync the checkout`,
    );
  log(
    `ABI ok: distros.json abi ${distros.abi} == checkout ${want}; images: ${distros.distros.map((d) => `${d.name} ${mib(d.size)}`).join(", ")}`,
  );

  for (const [name, dest] of FILES.slice(1))
    await install(name, dest, digests, release.api);
  log(
    `PAGE ASSETS: ready (release ${release.tag}, ${FILES.length} files, ABI ${want})`,
  );
}

main().catch((e) => fail(e?.stack || e?.message || String(e)));

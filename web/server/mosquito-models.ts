// SPDX-License-Identifier: MIT
// /mosquito/** — proxies the mosquito agent's subresources (currently the
// model catalog, GET /mosquito/models → agent GET /models). Split from
// server/mosquito.ts because Nitro registers one route per handler module.
// See mosquito-deploy/ for the agent service itself.
import { defineHandler } from "nitro";

export default defineHandler(async () => {
  const base = (process.env.MOSQ_API_URL ?? "").replace(/\/+$/, "");
  const token = process.env.MOSQ_TOKEN ?? "";
  if (!base)
    return new Response(
      "mosquito: MOSQ_API_URL is not configured on this site\n",
      { status: 503 },
    );
  const target = `${base}/models`;
  try {
    const upstream = await fetch(target, {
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
    return new Response(`mosquito: agent service unreachable: ${error}\n`, {
      status: 502,
    });
  }
});

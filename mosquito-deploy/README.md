# mosquito on Render

The [`llm.asm` mosquito](https://github.com/alesha-pro/llm.asm) field agent —
one static no-libc x86-64 binary (`0` crates, `0` libc, `0` heap alloc, ~60 KB)
— deployed as a web service: a stdlib-only Python wrapper (`server.py`) runs
the committed binary and streams its `--stream` output to the browser or curl.

The model is NVIDIA NIM (`https://integrate.api.nvidia.com/v1`, provider preset
`nvidia`, default model `nvidia/nemotron-3-ultra-550b-a55b`); the key lives in
the service's `NVIDIA_API_KEY` environment variable.

## Endpoints (this service)

| Route       | Method | Auth            | What                                                          |
| ----------- | ------ | --------------- | ------------------------------------------------------------- |
| `/`         | GET    | —               | console page (token embedded; model picker)                   |
| `/healthz`  | GET    | —               | liveness                                                      |
| `/models`   | GET    | —               | NIM chat-model catalog, JSON `{"models": [...], "default"}`   |
| `/mosquito` | POST   | `X-Mosq-Token`  | body = task text or JSON `{"task": ..., "model": ...}` → chunked text run |

Every run ends with a `[exit N]` line (agent diagnostics — retries, HTTP
errors — are appended after a `--- diagnostics ---` marker). One run at a time
(429 when busy), tasks capped at 8 KiB.

```sh
curl -sN https://<service>.onrender.com/mosquito \
  -H "X-Mosq-Token: $MOSQ_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"task":"check disk usage under /var and summarise","model":"nvidia/nemotron-3-ultra-550b-a55b"}'
```

## `/mosquito` on the site

`web/server/mosquito.ts` + `web/server/mosquito-models.ts` (the unkernel site,
Nitro) serve the same console (with the token embedded from the site's
`MOSQ_TOKEN`) and proxy POSTs and the model catalog, so the agent is reachable
at `https://unkernel-web.onrender.com/mosquito`; that service needs
`MOSQ_API_URL` and `MOSQ_TOKEN` set. Free-tier instances spin down when idle —
the first request after a pause may take ~30–60 s while the container wakes.

## Diagnostics

`diagnose.py` validates the whole chain (service health, site console + token
embedding, auth rejection, model catalog, a real marker round-trip through the
site proxy, and — with `RENDER_API_KEY` in the environment — the service's env
secrets and deploy state):

```sh
RENDER_API_KEY=... python3 diagnose.py          # full run
python3 diagnose.py --skip-run                  # catalog + auth only
```

The token is read from `~/.opencode/state/mosq-token.txt`, `~/.mosq-token`, or
`MOSQ_TOKEN`; URLs default to the live deployment (override with `--service`
/ `--site`).

## Safety

The model drives a real shell **inside this container**. Keep `MOSQ_TOKEN`
secret; the container (not your host) is the sandbox.

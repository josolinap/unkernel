# mosquito on Render

The [`llm.asm` mosquito](https://github.com/alesha-pro/llm.asm) field agent —
one static no-libc x86-64 binary (`0` crates, `0` libc, `0` heap alloc, ~60 KB)
— deployed as a web service: a stdlib-only Python wrapper (`server.py`) runs
the committed binary and streams its `--stream` output to the browser or curl.

The model is NVIDIA NIM (`https://integrate.api.nvidia.com/v1`, provider preset
`nvidia`, default model `nvidia/nemotron-3-ultra-550b-a55b`); the key lives in
the service's `NVIDIA_API_KEY` environment variable.

## Endpoints (this service)

| Route       | Method | Auth           | What                                                          |
| ----------- | ------ | -------------- | ------------------------------------------------------------- |
| `/`         | GET    | —              | console page (streams the run into a `<pre>`)                 |
| `/healthz`  | GET    | —              | liveness                                                      |
| `/mosquito` | POST   | `X-Mosq-Token` | body = task text (or JSON `{"task": ...}`) → chunked text run |

Every run ends with a `[exit N]` line. One run at a time (429 when busy),
tasks capped at 8 KiB.

```sh
curl -sN https://<service>.onrender.com/mosquito \
  -H "X-Mosq-Token: $MOSQ_TOKEN" \
  --data 'check disk usage under /var and summarise'
```

## `/mosquito` on the site

`web/server/mosquito.ts` (the unkernel site, Nitro) proxies the same endpoint,
so the agent is reachable at `https://unkernel-web.onrender.com/mosquito` with
the same token; that service needs `MOSQ_API_URL` and `MOSQ_TOKEN` set.

## Safety

The model drives a real shell **inside this container**. Keep `MOSQ_TOKEN`
secret; the container (not your host) is the sandbox.

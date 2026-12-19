# mosquito deployment (Render demo + host install)

The [`llm.asm` mosquito](https://github.com/alesha-pro/llm.asm) field agent —
one static no-libc x86-64 binary (`0` crates, `0` libc, `0` heap alloc, ~60 KB)
— deployed two ways from this directory: a stdlib-only Python wrapper
(`server.py`) runs the committed binary and streams its `--stream` output to
the browser or curl. On Render the wrapper lives in a container; on a host
install (`host/install.sh`) it runs directly on the machine, as root, so the
agent sees the real host (`ps`, `ip`, `/`, `systemctl`, `pct`, `docker`, ...).

The model is NVIDIA NIM (`https://integrate.api.nvidia.com/v1`, provider preset
`nvidia`, default model `nvidia/nemotron-3-ultra-550b-a55b`); the key lives in
the service's `NVIDIA_API_KEY` environment variable.

## Endpoints (this service)

| Route       | Method | Auth           | What                                                                                      |
| ----------- | ------ | -------------- | ----------------------------------------------------------------------------------------- |
| `/`         | GET    | —              | console page (token embedded; model picker)                                               |
| `/healthz`  | GET    | —              | liveness                                                                                  |
| `/models`   | GET    | —              | NIM chat-model catalog, JSON `{"models": [...], "default"}`                               |
| `/mosquito` | POST   | `X-Mosq-Token` | body = task text or JSON `{"task": ..., "model": ..., "chat_id": ...}` → chunked text run |

Every run ends with a `[exit N]` line (agent diagnostics — retries, HTTP
errors — are appended after a `--- diagnostics ---` marker). One run at a time
(429 when busy), tasks capped at 8 KiB. A `chat_id` keeps the conversation in a
per-chat `--session` file (`/tmp/mosquito-chats/<id>.json`, rotated at 800 KiB),
so later turns remember earlier ones without any change to the mosquito binary.

## UI (modular)

The console is plain assets in [`ui/`](ui/), not embedded in code:

| File          | Role                                                                 |
| ------------- | -------------------------------------------------------------------- |
| `page.html`   | shell with `/*__CSS__*/`, `//__JS__`, `__MODELS_URL__` placeholders  |
| `chat.css`    | styles (dark/light themes, sidebar drawer, markdown, live state)     |
| `chat.js`     | chat logic (multi-chat history, streaming markdown, stop, drafts,    |
|               | search/rename/delete/export, copy/edit/regenerate, theme, shortcuts) |
| `generate.py` | composes the page into `web/server/mosquito.ts` for the site         |

`server.py` reads the three files from disk at startup; the site handler is
bundled by Nitro, so run `python3 mosquito-deploy/ui/generate.py` after editing
them. Chat-UI patterns were lifted from starred agent UIs (Vane's
`useChat`/`MessageBox`/`Navbar` history + message actions, deer-flow's
workspace sidebar/search, copy hooks, elapsed timer and IME-safe Enter,
Flowise's code-block copy + starter prompts, OpenIntelligentUI's markdown
answer rendering) — see the header comment in `chat.js`.

Conversations live in `localStorage` (`mosq-chats-v1`, migrating the old
`mosq-chat-v2` single chat); the per-chat `chat_id` keeps the server-side
mosquito `--session` in step. Tasks are capped at 8 KiB (UTF-8) with a live
byte counter; the model field is a filterable picker backed by `__MODELS_URL__`.

```sh
curl -sN https://<service>.onrender.com/mosquito \
  -H "X-Mosq-Token: $MOSQ_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"task":"check disk usage under /var and summarise","model":"nvidia/nemotron-3-ultra-550b-a55b"}'
```

## Host install (real host access)

The Render service is a container: the model can only see that container.
mosquito is designed to control the machine it runs on, so to give it the
actual host, install it directly on a Linux machine:

```sh
sudo ./host/install.sh --token "$(cat ~/.mosq-token)" \
  --provider nvidia --model nvidia/nemotron-3-ultra-550b-a55b
```

`NVIDIA_API_KEY` is read from the environment (or pass `--key`). The installer
copies the binary, `server.py` and `ui/` to `/opt/mosquito`, writes
`/etc/mosquito.env` (0600, token + key + bind/port), installs
`mosquito.service` (systemd, runs as root so the `sh` tool has full host
control), starts it, and waits for `/healthz`. Re-running keeps existing
secrets; `--uninstall` stops the service and removes everything.

Options: `--bind ADDR` (default `0.0.0.0`), `--port N` (default `8787`),
`--provider`, `--model`, `--prefix`, `--token`, `--key`. On a Proxmox host the
agent can also drive `pct`/`qm`, so it manages containers and VMs, not just
files and processes. Reach the console at `http://<host>:8787/` over a private
network (tailnet/LAN); bind/ firewall it so it is never on the public internet
unless you deliberately front it with TLS + auth. To point the public site at
a deliberately exposed host wrapper, set the site's `MOSQ_API_URL` to it.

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

The model drives a real shell **as the user running the wrapper** — that is
the product.

- **Render demo:** the wrapper runs in the service container, so the container
  is the boundary (and the sandbox). The NIM key stays in the container env.
- **Host install:** the wrapper runs as root on the machine itself. The model
  sees host processes, interfaces, filesystems, services and containers.
  Treat `MOSQ_TOKEN` as a root password: keep it secret, bind to a private
  interface (`--bind`) or firewall the port, and do not expose it publicly
  without TLS + auth in front.

Either way the NIM key lives in the service environment (`NVIDIA_API_KEY`) and
is never sent to the browser.

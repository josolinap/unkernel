#!/usr/bin/env bash
# Install mosquito directly on a Linux host as a systemd service.
#
# The Render deployment runs mosquito inside a container, so the model only
# sees that container. This installer puts the same binary + wrapper on the
# machine itself, as root, so the `sh` tool sees the host's processes,
# interfaces, filesystems, services and containers — what the field agent is
# designed for.
#
#   sudo ./host/install.sh --token "$(cat ~/.mosq-token)"
#   sudo ./host/install.sh --key "$NVIDIA_API_KEY" --bind 0.0.0.0 --port 8787
#   sudo ./host/install.sh --uninstall
#
# NVIDIA_API_KEY is read from the environment when --key is not given.
# MOSQ_TOKEN is generated when --token is not given. Both are written to
# /etc/mosquito.env with mode 0600. Re-running the installer keeps existing
# secrets unless a flag overrides them.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PREFIX="${MOSQ_PREFIX:-/opt/mosquito}"
ENV_FILE="${MOSQ_ENV_FILE:-/etc/mosquito.env}"
UNIT_FILE="${MOSQ_UNIT_FILE:-/etc/systemd/system/mosquito.service}"
BIND="${MOSQ_BIND:-0.0.0.0}"
PORT="${MOSQ_PORT:-8787}"
PROVIDER="${MOSQ_PROVIDER:-nvidia}"
MODEL="${MOSQ_MODEL:-nvidia/nemotron-3-ultra-550b-a55b}"
TOKEN="${MOSQ_TOKEN:-}"
KEY="${NVIDIA_API_KEY:-}"
ACTION=install

usage() {
	cat <<'EOF'
usage: sudo ./host/install.sh [options]

  --token TOKEN     X-Mosq-Token (default: keep existing, else generate)
  --key KEY         NVIDIA API key (default: NVIDIA_API_KEY, else existing)
  --bind ADDR       listen address (default: 0.0.0.0)
  --port N          listen port (default: 8787)
  --provider NAME   provider preset (default: nvidia)
  --model ID        default model id
  --prefix DIR      install dir (default: /opt/mosquito)
  --uninstall       stop the service and remove installed files
  -h, --help        show this help

The service runs as root: mosquito's sh tool is meant to control the host.
Expose it only on a private network (tailnet/LAN) and keep the token secret.
EOF
}

while [ $# -gt 0 ]; do
	case "$1" in
	--token)
		TOKEN="${2:?--token needs a value}"
		shift 2
		;;
	--key)
		KEY="${2:?--key needs a value}"
		shift 2
		;;
	--bind)
		BIND="${2:?--bind needs a value}"
		shift 2
		;;
	--port)
		PORT="${2:?--port needs a value}"
		shift 2
		;;
	--provider)
		PROVIDER="${2:?--provider needs a value}"
		shift 2
		;;
	--model)
		MODEL="${2:?--model needs a value}"
		shift 2
		;;
	--prefix)
		PREFIX="${2:?--prefix needs a value}"
		shift 2
		;;
	--uninstall)
		ACTION=uninstall
		shift
		;;
	-h | --help)
		usage
		exit 0
		;;
	*)
		echo "install.sh: unknown option: $1" >&2
		usage >&2
		exit 2
		;;
	esac
done

if [ "$(id -u)" -ne 0 ]; then
	echo "install.sh: run as root (sudo)" >&2
	exit 1
fi

if [ "$ACTION" = uninstall ]; then
	systemctl disable --now mosquito 2>/dev/null || true
	rm -f "$UNIT_FILE"
	systemctl daemon-reload 2>/dev/null || true
	rm -rf "$PREFIX"
	rm -f "$ENV_FILE"
	echo "mosquito removed (unit, $PREFIX, $ENV_FILE)"
	exit 0
fi

PYTHON="$(command -v python3 || true)"
[ -n "$PYTHON" ] || {
	echo "install.sh: python3 not found" >&2
	exit 1
}
[ -x "$ROOT/mosquito" ] || {
	echo "install.sh: $ROOT/mosquito missing" >&2
	exit 1
}
[ -f "$ROOT/server.py" ] || {
	echo "install.sh: $ROOT/server.py missing" >&2
	exit 1
}
[ -f "$ROOT/ui/page.html" ] || {
	echo "install.sh: $ROOT/ui missing" >&2
	exit 1
}

# Reuse secrets from an existing install when flags/env did not supply them.
if [ -f "$ENV_FILE" ]; then
	[ -n "$TOKEN" ] || TOKEN="$(sed -n 's/^MOSQ_TOKEN=//p' "$ENV_FILE" | head -1)"
	[ -n "$KEY" ] || KEY="$(sed -n 's/^NVIDIA_API_KEY=//p' "$ENV_FILE" | head -1)"
fi
if [ -z "$TOKEN" ]; then
	TOKEN="$("$PYTHON" -c 'import secrets; print(secrets.token_urlsafe(32))')"
fi
if [ -z "$KEY" ]; then
	echo "install.sh: no NVIDIA_API_KEY (use --key or export NVIDIA_API_KEY)" >&2
	exit 1
fi

install -d -m 0755 "$PREFIX" "$PREFIX/ui"
install -m 0755 "$ROOT/mosquito" "$PREFIX/mosquito"
install -m 0644 "$ROOT/server.py" "$PREFIX/server.py"
install -m 0644 "$ROOT/ui/page.html" "$ROOT/ui/chat.css" "$ROOT/ui/chat.js" "$PREFIX/ui/"

umask 077
{
	echo "MOSQ_BIN=$PREFIX/mosquito"
	echo "MOSQ_PROVIDER=$PROVIDER"
	echo "MOSQ_MODEL=$MODEL"
	echo "MOSQ_TOKEN=$TOKEN"
	echo "NVIDIA_API_KEY=$KEY"
	echo "MOSQ_BIND=$BIND"
	echo "PORT=$PORT"
} >"$ENV_FILE"
chmod 600 "$ENV_FILE"

sed -e "s|@PREFIX@|$PREFIX|g" \
	-e "s|@ENV_FILE@|$ENV_FILE|g" \
	-e "s|@PYTHON@|$PYTHON|g" \
	"$ROOT/host/mosquito.service" >"$UNIT_FILE"
chmod 644 "$UNIT_FILE"

systemctl daemon-reload
systemctl enable mosquito
systemctl restart mosquito # also picks up updated files on re-runs

CHECK_HOST="$BIND"
case "$CHECK_HOST" in 0.0.0.0 | :: | "") CHECK_HOST=127.0.0.1 ;; esac
healthy=0
i=0
while [ "$i" -lt 30 ]; do
	if "$PYTHON" -c 'import sys, urllib.request; urllib.request.urlopen("http://%s:%s/healthz" % (sys.argv[1], sys.argv[2]), timeout=2).read()' "$CHECK_HOST" "$PORT" >/dev/null 2>&1; then
		healthy=1
		break
	fi
	i=$((i + 1))
	sleep 0.5
done
if [ "$healthy" -ne 1 ]; then
	echo "install.sh: service installed but /healthz did not answer" >&2
	echo "  journalctl -u mosquito -n 40 --no-pager" >&2
	exit 1
fi

echo "mosquito is live on http://$BIND:$PORT/  (token in $ENV_FILE)"

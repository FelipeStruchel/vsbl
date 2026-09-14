#!/usr/bin/env bash
set -euo pipefail

DOMAIN="${DOMAIN:-vmi3248034.contaboserver.net}"
CURL_OPTS="${CURL_OPTS:--fsS}"   # local self-signed: CURL_OPTS="-fsS -k"
COTURN_IMG="coturn/coturn:4.6-alpine"
NODE_IMG="node:24-alpine"        # credential mint runs in a container — no host node needed

command -v docker >/dev/null || { echo "smoke: 'docker' not found (needed for checks 3-4)" >&2; exit 1; }
command -v curl   >/dev/null || { echo "smoke: 'curl' not found" >&2; exit 1; }

echo "[1/4] HTTPS root serves the app"
code=$(curl $CURL_OPTS -o /dev/null -w '%{http_code}' "https://${DOMAIN}/")
echo "      HTTP ${code}"; [ "$code" = "200" ]

echo "[2/4] Socket.IO endpoint responds"
code=$(curl $CURL_OPTS -o /dev/null -w '%{http_code}' "https://${DOMAIN}/socket.io/?EIO=4&transport=polling")
echo "      HTTP ${code}"; [ "$code" = "200" ]

# DOMAIN often resolves locally to a loopback address on the box that hosts it
# (e.g. /etc/hosts mapping a VPS's own hostname to 127.0.1.1). coturn correctly
# refuses to relay for a loopback peer, so checks 3-4 resolve the real public
# address via external DNS instead of trusting the runner's own resolver.
TARGET_IP=$(curl -fsS "https://cloudflare-dns.com/dns-query?name=${DOMAIN}&type=A" \
  -H 'accept: application/dns-json' \
  | grep -oE '"data":"[0-9]{1,3}(\.[0-9]{1,3}){3}"' | head -1 \
  | grep -oE '[0-9]{1,3}(\.[0-9]{1,3}){3}')
: "${TARGET_IP:?smoke: could not resolve ${DOMAIN} to an IPv4 address via external DNS}"

echo "[3/4] STUN reachable on :3478"
if timeout -k 5 20 docker run --rm --network host "$COTURN_IMG" turnutils_stunclient -p 3478 "${TARGET_IP}" 2>&1 \
     | grep -Eiq 'mapped|reflexive|response addr'; then
  echo "      STUN OK"
else
  echo "      STUN FAILED" >&2; exit 1
fi

echo "[4/4] TURN accepts a freshly minted credential"
: "${TURN_SECRET:?set TURN_SECRET (source .env) before running step 4}"
read -r U C < <(timeout -k 5 20 docker run --rm -e TURN_SECRET "$NODE_IMG" node -e '
  const {createHmac}=require("crypto");
  const u=String(Math.floor(Date.now()/1000)+600);
  console.log(u, createHmac("sha1", process.env.TURN_SECRET).update(u).digest("base64"));
')
# -v + "received relay addr" asserts a real authenticated allocation succeeded.
# A full data-relay round trip needs a second, independent peer, which this
# single-host check doesn't have — the two-browser walk (spec §14) covers the
# real relay path; this check only proves the shared secret + allocate work.
out=$(timeout -k 5 20 docker run --rm --network host "$COTURN_IMG" \
  turnutils_uclient -y -v -u "$U" -w "$C" -p 3478 "${TARGET_IP}" 2>&1 || true)
if grep -Eiq 'received relay addr' <<<"$out" \
   && ! grep -Eiq 'unauthorized|401' <<<"$out"; then
  echo "      TURN auth OK"
else
  echo "      TURN FAILED" >&2
  echo "$out" | tail -8 >&2
  exit 1
fi

echo "smoke: all checks passed"

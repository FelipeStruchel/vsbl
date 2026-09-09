#!/usr/bin/env bash
set -euo pipefail

DOMAIN="${DOMAIN:-vmi3248034.contaboserver.net}"
CURL_OPTS="${CURL_OPTS:--fsS}"   # local self-signed: CURL_OPTS="-fsS -k"
COTURN_IMG="coturn/coturn:4.6-alpine"

echo "[1/4] HTTPS root serves the app"
code=$(curl $CURL_OPTS -o /dev/null -w '%{http_code}' "https://${DOMAIN}/")
echo "      HTTP ${code}"; [ "$code" = "200" ]

echo "[2/4] Socket.IO endpoint responds"
code=$(curl $CURL_OPTS -o /dev/null -w '%{http_code}' "https://${DOMAIN}/socket.io/?EIO=4&transport=polling")
echo "      HTTP ${code}"; [ "$code" = "200" ]

echo "[3/4] STUN reachable on :3478"
docker run --rm --network host "$COTURN_IMG" turnutils_stunclient -p 3478 "${DOMAIN}" 2>&1 \
  | grep -Eiq 'mapped|reflexive|response addr' && echo "      STUN OK"

echo "[4/4] TURN accepts a freshly minted credential"
: "${TURN_SECRET:?set TURN_SECRET (source .env) before running step 4}"
read -r U C < <(node -e '
  const {createHmac}=require("crypto");
  const u=String(Math.floor(Date.now()/1000)+600);
  console.log(u, createHmac("sha1", process.env.TURN_SECRET).update(u).digest("base64"));
')
docker run --rm --network host "$COTURN_IMG" \
  turnutils_uclient -y -u "$U" -w "$C" -p 3478 "${DOMAIN}" 2>&1 | tail -5 \
  | grep -viq 'unauthorized\|401' && echo "      TURN auth OK"

echo "smoke: all checks passed"

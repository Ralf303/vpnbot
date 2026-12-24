#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../deploy/shared-game"
unshare -nm --propagation private -- bash -se <<'LAB'
set -euo pipefail
mount -t sysfs sysfs /sys
ip link set lo up
ip link add dev wg-exit type wireguard
ip addr add 10.243.86.2/32 dev wg-exit
ip link set wg-exit up
nft -f - <<'NFT'
table inet vpn_exit {
 chain input { type filter hook input priority filter; policy drop; iifname "lo" accept; }
 chain forward { type filter hook forward priority filter; policy drop; }
}
NFT
umask 077
td=$(mktemp -d /run/wg-fast-test.XXXXXXXX)
trap 'rm -f -- "$td/server.key" "$td/direct.sh"; rmdir "$td"' EXIT
wg genkey > "$td/server.key"
sed -e "s|^key=.*|key=$td/server.key|" -e "s|^routes=.*|routes=$PWD/racing-routes.txt|" direct.sh > "$td/direct.sh"
bash "$td/direct.sh" start
ip -4 route get 10.220.0.4 from 10.253.3.1 |grep -q wg-game-fast
ip link add fake type wireguard
wg set fake private-key <(wg genkey) peer "$(wg show wg-game-fast public-key)" endpoint 127.0.0.1:8443 allowed-ips 0.0.0.0/0
export PUBLIC=$(wg show fake public-key)
unshare -n sleep 30 & peer=$!
trap 'kill "$peer" || true; rm -f -- "$td/server.key" "$td/direct.sh"; rmdir "$td"' EXIT
sleep .2
ip link set fake netns "$peer"
ns=(nsenter -n -t "$peer")
"${ns[@]}" ip address add 10.220.0.4/32 dev fake
"${ns[@]}" ip link set fake up
"${ns[@]}" ip route add default dev fake
python3 -B - <<'PY'
import os,leases
peers={4:os.environ["PUBLIC"]}
leases.authorize(peers)
leases.authorize(peers)
assert leases.inventory(leases.FAST)==peers and not leases.playing(peers)
PY
"${ns[@]}" ping -c 3 -i .1 -W1 -n 10.253.3.1 |grep '3 received'
nft flush set ip vpnbot_game_direct active
if "${ns[@]}" ping -c1 -W1 -n 10.253.3.1 >/dev/null;then exit 21;fi
python3 -B - <<'PY'
import leases
leases.authorize({})
assert leases.inventory(leases.FAST)=={}
PY
bash "$td/direct.sh" stop
if ip link show wg-game-fast >/dev/null 2>&1 || nft list ruleset|grep 'vpnbot-game-direct';then exit 22;fi
echo 'PASS: shared authenticated tunnel, lease expiry, revoke and detach'
LAB

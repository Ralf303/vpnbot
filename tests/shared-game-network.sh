#!/bin/bash
# Run as root on Linux. All test devices and traffic live inside disposable network namespaces.
set -euo pipefail
cd "$(dirname "$0")/../deploy/shared-game"
umask 077
unshare -n -- bash -se <<'LAB'
set -eu
ip link set lo up
unshare -n sleep 35 & child=$!
trap 'kill "$child" || true' EXIT
sleep .2
ip link add wg-game-v2 type veth peer name client
ip link set client netns "$child"
ip link set wg-game-v2 up
nsenter -n -t "$child" ip link set client up
nsenter -n -t "$child" ip addr add 10.220.0.4/24 dev client
nsenter -n -t "$child" ip addr add 10.220.0.25/24 dev client
nsenter -n -t "$child" ip route add default via 10.220.0.1
for dev in wg-game-de wg-exit ens3; do ip link add dev "$dev" type dummy; ip link set "$dev" up; done
ip addr add 10.220.0.1/24 dev wg-game-v2
ip route add default dev ens3
ip route add default dev wg-game-de table 22043
ip rule add pref 12043 from 10.220.0.0/24 lookup 22043
nft -f - <<'NFT'
table inet game_entry {
 chain local { type filter hook input priority -5; policy accept; iifname "wg-game-v2" drop; }
 chain forward { type filter hook forward priority -5; policy accept; iifname "wg-game-v2" oifname != "wg-game-de" drop; }
}
table inet osnova {
 set ru { type ipv4_addr; flags interval; elements = { 5.255.255.0/24 }; }
 set reserved { type ipv4_addr; flags interval; elements = { 10.0.0.0/8 }; }
 chain classify { type filter hook prerouting priority mangle; policy accept; }
}
NFT
python3 -I -B cdn.py &
pid=$!
trap 'kill "$pid" "$child" || true' EXIT
for role in entry exit; do
 bash qos.sh "$role" start
 nft list table ip vpnbot_game_qos >/dev/null
 bash qos.sh "$role" stop
 echo "PASS: $role"
done
bash routes.sh start
bash routes.sh refresh
ip -4 rule show
test "$(nft list ruleset|grep -c 'comment "vpnbot-game-web.')" = 7
for i in 3 4 25; do
 ip route get 1.1.1.1 from 10.220.0.$i iif wg-game-v2|grep -q 'wg-game-de'
 ip route get 5.255.255.50 from 10.220.0.$i iif wg-game-v2 mark 0x3304|grep -q 'ens3'
 ip route get 10.220.0.$i from 10.220.0.1 |grep -q 'wg-game-v2'
done
bash qos.sh entry start
test "$(nsenter -n -t "$child" ping -n -c1 -W1 10.220.0.1 |grep -c '1 received')" = 1
nft 'insert rule inet game_entry local udp dport 31000 accept'
python3 - <<'PY' &
import socket
s=socket.socket(2,2);s.bind(('10.220.0.1',31000));s.settimeout(4)
for _ in range(35):
 d,a=s.recvfrom(1024)
 s.sendto(d,a)
PY
sender=$!
sleep .15
nsenter -n -t "$child" python3 - <<'PY'
import time,socket
for ip,n in [('10.220.0.4',34),('10.220.0.25',1)]:
 s=socket.socket(2,2);s.bind((ip,0));s.settimeout(1.0)
 for i in range(n):
  s.sendto(b'real-time',('10.220.0.1',31000))
  s.recv(64)
  time.sleep(.015)
 s.close()
PY
wait "$sender"
nft list set ip vpnbot_game_qos playing |grep '10.220.0.4'
if nft list set ip vpnbot_game_qos playing |grep '10.220.0.25';then exit 10;fi
python3 - <<'PY'
import socket,time
s=socket.socket(2,2);s.bind(('10.220.0.1',443))
for ip in ('10.220.0.4','10.220.0.25'):
 for n in range(25):s.sendto(b'x'*512,(ip,22525))
time.sleep(.12)
PY
tc -s class show dev wg-game-v2|grep '25 pkt'
bash qos.sh entry stop
bash routes.sh stop
if nft list ruleset|grep -q 'vpnbot-game';then exit 11;fi
if ip rule |grep -q '1203';then exit 12;fi
for dev in wg-game-v2 wg-game-de wg-exit;do tc qdisc show dev "$dev" |grep '^qdisc noqueue' >/dev/null;done
echo "PASS: routes"
LAB

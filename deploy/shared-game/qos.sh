#!/bin/bash
# Protect short real-time flows from large transfers on the same gaming profile.
set -euo pipefail
case "${1:-}" in
    entry) src=wg-game-v2; down=wg-game-v2; up=wg-game-de ;;
    exit)  src=wg-exit; down=wg-exit; up= ;;
    *) exit 2 ;;
esac
devices=("$down")
if [[ -n $up ]]; then devices+=("$up"); fi
remove() {
    nft delete table ip vpnbot_game_qos 2>/dev/null || true
    for dev in "${devices[@]}"; do
        if tc qdisc show dev "$dev" 2>/dev/null | grep '^qdisc htb 7a01: root' >/dev/null; then
            tc qdisc del dev "$dev" root handle 7a01:
        fi
    done
}
case "${2:-}" in
    stop) remove; exit ;;
    start) ;;
    *) exit 2 ;;
esac
if nft list table ip vpnbot_game_qos >/dev/null 2>&1; then exit 3; fi
for dev in "${devices[@]}"; do
    tc qdisc show dev "$dev" | grep '^qdisc noqueue' >/dev/null || exit 4
done
trap remove ERR
for dev in "${devices[@]}"; do
    # HTB's direct path (default 0) forwards all unclassified traffic first.
    # This includes OpenVPN, interactive packets and idle players' downloads.
    tc qdisc add dev "$dev" root handle 7a01: htb default 0 direct_qlen 512
    tc class add dev "$dev" parent 7a01: classid 7a01:1 htb rate 100mbit ceil 100mbit burst 32kb cburst 32kb quantum 4200
    tc qdisc add dev "$dev" parent 7a01:1 handle 7a02: fq_codel limit 512 memory_limit 2mb target 5ms interval 100ms
done
# The exit sees the inner game packets before masquerading. Both sides
# independently observe play, without altering DSCP or relying on a host list.
upload=
if [[ -n $up ]]; then
    upload="oifname \"$up\" ip saddr @playing meta l4proto tcp ip length > 240 counter meta priority set 7a01:1
            oifname \"$up\" ip saddr @playing udp dport 443 ip length > 240 counter meta priority set 7a01:1"
fi
nft -f - <<NFT
table ip vpnbot_game_qos {
    set playing { type ipv4_addr; flags dynamic,timeout; timeout 12s; size 256; }
    chain detect {
        type filter hook prerouting priority -148; policy accept;
        iifname "$src" ip saddr 10.220.0.0/24 udp dport 15000-52500 ip length < 1300 ct state established meter active_game { ip saddr timeout 15s limit rate over 8/second burst 6 packets } counter update @playing { ip saddr timeout 12s }
    }
    chain schedule {
        type filter hook postrouting priority -5; policy accept;
        oifname "$down" ip daddr @playing meta l4proto tcp ip length > 240 counter meta priority set 7a01:1
        oifname "$down" ip daddr @playing udp sport 443 ip length > 240 counter meta priority set 7a01:1
        $upload
    }
}
NFT

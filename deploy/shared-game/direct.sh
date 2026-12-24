#!/bin/bash
# German direct WireGuard ingress. The separate sync service owns the peers
# and renews short-lived IPv4 authorizations in the active set.
set -euo pipefail
umask 077
exec 9>/run/lock/vpnbot-game-direct.lock
flock -w 10 9

dev=wg-game-fast
key=/etc/wireguard/wg-game-fast.key
owner=vpnbot-game-direct
routes=/usr/local/lib/vpnbot-game/racing-routes.txt
reply=(pref 12303 iif ens3 to 10.220.0.0/24 fwmark 0x3303 lookup 22303)
probe=(pref 12304 from 10.253.3.1/32 to 10.220.0.0/24 lookup 22303)
batch=$(mktemp /run/vpnbot-game-direct.XXXXXXXX)
trap 'rm -f -- "$batch"' EXIT

detach() {
    local chain rules table
    for chain in input forward; do
        if rules=$(nft -a list chain inet vpn_exit "$chain" 2>/dev/null); then
            awk -v c="$chain" '/comment "vpnbot-game-direct\.[a-z-]+"/ && $(NF-1)=="handle" && $NF~/^[0-9]+$/ {
                print "delete rule inet vpn_exit " c " handle " $NF
            }' <<<"$rules"
        fi
    done
    if table=$(nft list table ip vpnbot_game_direct 2>/dev/null); then
        grep -Fq 'comment "vpnbot-game-direct.mark"' <<<"$table" || {
            echo 'Unmanaged table ip vpnbot_game_direct' >&2
            return 1
        }
        echo 'delete table ip vpnbot_game_direct'
    fi
}

attach() {
    cat <<'NFT'
table ip vpnbot_game_direct {
    set active {
        type ipv4_addr
        flags timeout
        timeout 35s
        size 256
    }
    set playing { type ipv4_addr; flags dynamic,timeout; timeout 12s; size 256; }
    set racing { type ipv4_addr; size 512; }
    set reserved {
        type ipv4_addr
        flags interval
        elements = { 0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10, 127.0.0.0/8, 169.254.0.0/16, 172.16.0.0/12, 192.0.0.0/24, 192.0.2.0/24, 192.88.99.0/24, 192.168.0.0/16, 198.18.0.0/15, 198.51.100.0/24, 203.0.113.0/24, 224.0.0.0/3 }
    }
    chain paths {
        type filter hook prerouting priority -149; policy accept;
        iifname "wg-game-fast" ip saddr != 10.220.0.0/24 drop
        iifname "wg-game-fast" ip saddr != @active counter drop
        iifname "wg-game-fast" ip daddr != 10.253.3.1 ip daddr != @racing counter drop
        iifname "wg-game-fast" counter ct mark set 0x3303 comment "vpnbot-game-direct.mark"
        iifname "wg-exit" ip saddr 10.220.0.0/24 ct mark 0x3303 ct mark set 0
        iifname "ens3" ct mark 0x3303 ct direction reply counter meta mark set 0x3303
    }
    chain guard {
        type filter hook input priority -15; policy accept;
        iifname "wg-game-fast" ip saddr 10.220.0.0/24 ip saddr @active ip daddr 10.253.3.1 icmp type echo-request limit rate 100/second burst 40 packets counter accept
        iifname "wg-game-fast" counter drop
        iifname "wg-exit" ip saddr 10.243.86.1 ip daddr 10.243.86.2 udp dport 39462 accept
        ip daddr 10.243.86.2 udp dport 39462 counter drop
    }
    chain forward {
        type filter hook forward priority -15; policy accept;
        iifname "wg-game-fast" ip daddr @reserved counter drop
        iifname "wg-game-fast" oifname "ens3" ip daddr @racing ip saddr @active ct mark 0x3303 udp dport 15000-52500 ip length < 1300 ct state established meter active_game { ip saddr timeout 15s limit rate over 8/second burst 6 packets } counter update @playing { ip saddr timeout 12s }
        iifname "wg-game-fast" oifname "ens3" ip daddr @racing ip saddr 10.220.0.0/24 ip saddr @active ct mark 0x3303 counter accept
        iifname "wg-game-fast" counter drop
        iifname "ens3" oifname "wg-game-fast" ip saddr @racing ip daddr 10.220.0.0/24 ip daddr @active ct mark 0x3303 ct state established,related counter accept
        oifname "wg-game-fast" counter drop
    }
    chain diagnostic {
        type filter hook output priority -15; policy accept;
        oifname "wg-game-fast" ip saddr 10.253.3.1 ip daddr 10.220.0.0/24 ip daddr @active icmp type echo-reply accept
        oifname "wg-game-fast" counter drop
    }
    chain source_nat {
        type nat hook postrouting priority srcnat; policy accept;
        iifname "wg-game-fast" oifname "ens3" ip daddr @racing ip saddr 10.220.0.0/24 ip saddr @active ct mark 0x3303 counter masquerade
    }
}
insert rule inet vpn_exit input iifname "wg-exit" ip saddr 10.243.86.1 ip daddr 10.243.86.2 udp dport 39462 counter accept comment "vpnbot-game-direct.control"
insert rule inet vpn_exit input iifname "ens3" ip daddr 48.102.248.112 udp dport 8443 counter accept comment "vpnbot-game-direct.endpoint"
insert rule inet vpn_exit input iifname "wg-game-fast" ip saddr 10.220.0.0/24 ip daddr 10.253.3.1 icmp type echo-request counter accept comment "vpnbot-game-direct.diagnostic"
insert rule inet vpn_exit forward iifname "wg-game-fast" oifname "ens3" ip saddr 10.220.0.0/24 ct mark 0x3303 counter accept comment "vpnbot-game-direct.outbound"
insert rule inet vpn_exit forward iifname "ens3" oifname "wg-game-fast" ip daddr 10.220.0.0/24 ct mark 0x3303 ct state established,related counter accept comment "vpnbot-game-direct.return"
NFT
    # Accept individual public IPv4 hosts only and never interpolate raw file content.
    /usr/bin/python3 -I -B - "$routes" <<'PY'
import ipaddress
import sys

targets = set()
with open(sys.argv[1], encoding="ascii") as source:
    for line in source:
        line = line.strip()
        if not line or line == "10.253.3.1/32":
            continue
        network = ipaddress.IPv4Network(line)
        ip = network.network_address
        if network.prefixlen != 32 or not ip.is_global or ip.is_multicast or ip.is_reserved:
            raise SystemExit("Expected an individual public IPv4 racing destination")
        targets.add(ip)
if not 1 <= len(targets) <= 512:
    raise SystemExit("Unexpected racing destination count")
print("add element ip vpnbot_game_direct racing { " + ", ".join(map(str, sorted(targets))) + " }")
PY
}

stop() {
    # Never remove filtering while the direct interface is capable of passing traffic.
    if ip link show dev "$dev" >/dev/null 2>&1; then
        [[ "$(cat "/sys/class/net/$dev/ifalias")" == "$owner" ]] || return 5
        ip link del dev "$dev"
    fi
    ip -4 rule del "${reply[@]}" 2>/dev/null || :
    ip -4 rule del "${probe[@]}" 2>/dev/null || :
    detach >"$batch"
    if [[ -s "$batch" ]]; then nft -f "$batch"; fi
}

case "${1:-}" in
    stop) stop; exit 0 ;;
    start) ;;
    *) exit 2 ;;
esac
test -s "$key"
wg show wg-exit listen-port >/dev/null
if ip link show dev "$dev" >/dev/null 2>&1; then echo "$dev already exists" >&2; exit 5; fi
if ip -4 rule show | grep -Eq '^(12303|12304):'; then echo 'Policy rule conflict' >&2; exit 6; fi
if [[ -n "$(ip -4 route show table 22303 2>/dev/null || :)" ]]; then echo 'Routing table conflict' >&2; exit 7; fi
if ss -Hlun | grep -Eq ':8443[[:space:]]'; then echo 'UDP 8443 already in use' >&2; exit 8; fi
detach >"$batch"
attach >>"$batch"
nft -c -f "$batch"
nft -f "$batch"
trap 'trap - ERR; stop' ERR
ip link add dev "$dev" type wireguard
ip link set dev "$dev" alias "$owner"
sysctl -q -w "net.ipv4.conf.$dev.rp_filter=2"
ip -4 address add 10.253.3.1/32 dev "$dev"
wg set "$dev" private-key <(cat "$key") listen-port 8443
[[ "$(wg show "$dev" public-key)" == "$(wg pubkey < "$key")" ]] || { stop; exit 9; }
ip link set dev "$dev" mtu 1360 up
ip -4 route add 10.220.0.0/24 dev "$dev" table 22303
ip -4 rule add "${reply[@]}"
ip -4 rule add "${probe[@]}"
trap - ERR

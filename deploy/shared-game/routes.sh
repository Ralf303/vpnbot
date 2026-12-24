#!/bin/bash
# Owned policy rules and nftables entries only. Never restart a tunnel.
set -euo pipefail
umask 077
exec 9>/run/lock/vpnbot-game-routes.lock
flock -w 10 9

local_rule=(pref 12030 from 10.220.0.1/32 to 10.220.0.0/24 lookup main)
web_rule=(pref 12031 from 10.220.0.0/24 iif wg-game-v2 fwmark 0x3304 lookup main)
added_local=0
added_web=0
batch=$(mktemp /run/vpnbot-game-web.XXXXXXXX)
finish() {
    local rc=$?
    if (( rc != 0 )); then
        if (( added_web )); then ip -4 rule del "${web_rule[@]}" || :; fi
        if (( added_local )); then ip -4 rule del "${local_rule[@]}" || :; fi
    fi
    rm -f -- "$batch"
}
trap finish EXIT

# Delete only our own hooks. The removal and replacement are a single nft transaction.
detach() {
    local chain rules table
    for chain in 'inet game_entry local' 'inet game_entry forward' 'inet osnova classify'; do
        if rules=$(nft -a list chain $chain 2>/dev/null); then
            awk -v c="$chain" '/comment "vpnbot-game-web\.[a-z-]+"/ && $(NF-1)=="handle" && $NF~/^[0-9]+$/ {
                print "delete rule " c " handle " $NF
            }' <<<"$rules"
        fi
    done
    if table=$(nft list table ip vpnbot_game_web 2>/dev/null); then
        grep -Fq 'comment "vpnbot-game-web.dnat"' <<<"$table" || {
            echo 'Unmanaged table ip vpnbot_game_web' >&2
            return 1
        }
        echo 'delete table ip vpnbot_game_web'
    fi
}

attach() {
    cat <<'NFT'
table ip vpnbot_game_web {
    chain restore_mark {
        type filter hook prerouting priority -145; policy accept;
        iifname "wg-game-v2" ip saddr 10.220.0.0/24 ct mark 0x3304 tcp dport { 80, 443 } meta mark set 0x3304
        iifname "wg-game-v2" ip saddr 10.220.0.0/24 ct mark 0x3304 udp dport 443 meta mark set 0x3304
    }
    chain packages {
        type nat hook prerouting priority -102; policy accept;
        iifname "wg-game-v2" ip saddr 10.220.0.0/24 ip daddr { 151.101.3.52, 151.101.67.52, 151.101.131.52, 151.101.195.52 } tcp dport 443 tcp flags & (syn | ack) == syn counter dnat to 10.220.0.1:18444 comment "vpnbot-game-web.dnat"
    }
    chain guard {
        type filter hook input priority -12; policy accept;
        iifname "wg-game-v2" ip saddr 10.220.0.0/24 ip daddr 10.220.0.1 tcp dport 18444 ct status dnat ct original ip daddr { 151.101.3.52, 151.101.67.52, 151.101.131.52, 151.101.195.52 } ct original proto-dst 443 accept
        ip daddr 10.220.0.1 tcp dport 18444 counter drop
    }
    chain source_nat {
        type nat hook postrouting priority srcnat; policy accept;
        iifname "wg-game-v2" ip saddr 10.220.0.0/24 oifname "ens3" meta mark 0x3304 ct mark 0x3304 counter masquerade
    }
}
insert rule inet game_entry local iifname "wg-game-v2" ip saddr 10.220.0.0/24 ip daddr 10.220.0.1 tcp dport 18444 ct status dnat ct original ip daddr { 151.101.3.52, 151.101.67.52, 151.101.131.52, 151.101.195.52 } ct original proto-dst 443 counter accept comment "vpnbot-game-web.local"
insert rule inet game_entry local iifname "wg-game-v2" ip saddr 10.220.0.0/24 ip daddr 10.220.0.1 icmp type echo-request limit rate 50/second burst 20 packets counter accept comment "vpnbot-game-web.echo"
insert rule inet game_entry forward iifname "wg-game-v2" ip saddr 10.220.0.0/24 oifname "ens3" meta mark 0x3304 ct mark 0x3304 tcp dport { 80, 443 } counter accept comment "vpnbot-game-web.forward-tcp"
insert rule inet game_entry forward iifname "wg-game-v2" ip saddr 10.220.0.0/24 oifname "ens3" meta mark 0x3304 ct mark 0x3304 udp dport 443 counter accept comment "vpnbot-game-web.forward-udp"
insert rule inet osnova classify iifname "wg-game-v2" ip saddr 10.220.0.0/24 ct state new tcp dport { 80, 443 } fib daddr type != local ip daddr != @reserved ip daddr @ru counter ct mark set 0x3304 comment "vpnbot-game-web.classify-tcp"
insert rule inet osnova classify iifname "wg-game-v2" ip saddr 10.220.0.0/24 ct state new udp dport 443 fib daddr type != local ip daddr != @reserved ip daddr @ru counter ct mark set 0x3304 comment "vpnbot-game-web.classify-udp"
NFT
}

rule_at() {
    ip -4 rule show | awk -v p="$1:" '$1==p {$1=""; sub(/^ /,""); print}'
}

wait_for_cdn() {
    for _ in {1..20}; do
        if ss -H -ltn | awk '$4=="10.220.0.1:18444" {ready=1} END {exit !ready}'; then return 0; fi
        sleep .25
    done
    echo "Waiting for the shared CDN listener timed out" >&2
    return 1
}

case "${1:-}" in
    start|refresh)
        wait_for_cdn
        detach >"$batch"
        attach >>"$batch"
        nft -c -f "$batch"
        first=$(rule_at 12030)
        second=$(rule_at 12031)
        [[ -z "$first" || "$first" == 'from 10.220.0.1 to 10.220.0.0/24 lookup main' ]] || exit 3
        [[ -z "$second" || "$second" == 'from 10.220.0.0/24 fwmark 0x3304 iif wg-game-v2 lookup main' || "$second" == 'from 10.220.0.0/24 iif wg-game-v2 fwmark 0x3304 lookup main' ]] || exit 3
        if [[ -z "$first" ]]; then ip -4 rule add "${local_rule[@]}"; added_local=1; fi
        if [[ -z "$second" ]]; then ip -4 rule add "${web_rule[@]}"; added_web=1; fi
        nft -f "$batch"
        ;;
    stop)
        detach >"$batch"
        if [[ -s "$batch" ]]; then nft -f "$batch"; fi
        ip -4 rule del "${web_rule[@]}" 2>/dev/null || :
        ip -4 rule del "${local_rule[@]}" 2>/dev/null || :
        ;;
    *) exit 2 ;;
esac

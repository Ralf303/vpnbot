#!/usr/bin/env bash
# Run as root on Linux. An optional first argument points to a staged recover.py.
set -euo pipefail
umask 077
script=${1:-"$(dirname "$0")/../deploy/transit/recover.py"}
[[ -r "$script" ]] || { echo "Missing $script" >&2; exit 1; }
tmp=$(mktemp -d /run/vpnbot-test.XXXXXXXX)
entry_ns=${tmp##*/}-entry
exit_ns=${tmp##*/}-exit
created=()
cleanup() {
    for ns in "${created[@]}"; do ip netns del "$ns" || true; done
    rm -rf -- "$tmp"
}
trap cleanup EXIT
trap 'exit 1' INT TERM HUP
for ns in "$entry_ns" "$exit_ns"; do
    ip netns add "$ns"
    created+=("$ns")
    ip -n "$ns" link set lo up
done
entry() { ip netns exec "$entry_ns" "$@"; }
remote() { ip netns exec "$exit_ns" "$@"; }
fail() { echo "FAIL $*" >&2; exit 1; }

mkdir "$tmp/state"
cat >"$tmp/config.json" <<'JSON'
{"tunnels":[
  {"interface":"wg-game-de","target":"10.243.86.2","ports":[51043,51044,51045]},
  {"interface":"wg-msk-out","target":"10.243.87.2","ports":[51143,51144,51145]}
]}
JSON
recover() {
    entry timeout 25 python3 -B "$script" --config "$tmp/config.json" --state-dir "$tmp/state" "$@"
}

# Create all devices in their own namespaces, including the outer UDP sockets.
entry ip link add test-in type veth peer name test-out
entry ip link set test-out netns "$exit_ns"
entry ip addr add 192.0.2.1/30 dev test-in
remote ip addr add 192.0.2.2/30 dev test-out
entry ip link set test-in up
remote ip link set test-out up
remote ip link add wg-exit type wireguard
remote wg genkey | remote wg set wg-exit private-key /dev/stdin listen-port 51822
remote ip link set wg-exit up
server=$(remote wg show wg-exit public-key)
add_tunnel() {
    local dev=$1 subnet=$2 port=$3 client
    entry ip link add "$dev" type wireguard
    entry wg genkey | entry wg set "$dev" private-key /dev/stdin listen-port "$port" \
        peer "$server" allowed-ips 0.0.0.0/0 endpoint 192.0.2.2:51822
    client=$(entry wg show "$dev" public-key)
    remote wg set wg-exit peer "$client" allowed-ips "$subnet.1/32"
    remote ip addr add "$subnet.2/30" dev wg-exit
    entry ip addr add "$subnet.1/30" dev "$dev"
    entry ip link set "$dev" up
}
add_tunnel wg-game-de 10.243.86 51043
add_tunnel wg-msk-out 10.243.87 51143
entry nft 'add table ip transit_lab'
entry nft 'add chain ip transit_lab replies { type filter hook input priority -100; policy accept; }'
port() { entry wg show "$1" listen-port; }
unchanged() { [[ $(port "$1") == "$2" ]] || fail "$1 unexpectedly left port $2"; }
healthy() {
    entry ping -n -I "$1" -W 1 -c 3 -i 0.25 "$2" >/dev/null || fail "No replies on $1"
}
healthy wg-game-de 10.243.86.2
healthy wg-msk-out 10.243.87.2
recover
unchanged wg-game-de 51043
unchanged wg-msk-out 51143
echo 'PASS healthy tunnels retained both ports'

outage() {
    local dev=$1 target=$2 other=$3 old stable attempt current
    old=$(port "$dev")
    stable=$(port "$other")
    entry nft add rule ip transit_lab replies iifname '"test-in"' udp sport 51822 udp dport "$old" counter drop
    if entry ping -n -I "$dev" -c 1 -W 1 "$target" >/dev/null; then fail "No simulated outage on $dev"; fi
    # A previous RX sample may still include the last successful health probe.
    for attempt in 1 2 3 4; do
        recover
        unchanged "$other" "$stable"
        current=$(port "$dev")
        if [[ "$current" != "$old" ]]; then
            (( attempt >= 3 )) || fail "Premature recovery on $dev"
            break
        fi
    done
    [[ "$current" == "$((old+1))" || "$current" == "$((old+2))" ]] || fail "$dev did not switch to a spare port"
    healthy "$dev" "$target"
    recover
    unchanged "$dev" "$current"
    unchanged "$other" "$stable"
    echo "PASS $dev recovered on $current after $attempt checks, $other stayed on $stable"
}
outage wg-game-de 10.243.86.2 wg-msk-out
outage wg-msk-out 10.243.87.2 wg-game-de
entry nft delete table ip transit_lab
game=$(port wg-game-de)
ordinary=$(port wg-msk-out)
entry wg set wg-game-de listen-port 51043
entry wg set wg-msk-out listen-port 51143
unchanged wg-game-de 51043
recover --restore wg-game-de
unchanged wg-msk-out 51143
recover --restore wg-msk-out
unchanged wg-game-de "$game"
unchanged wg-msk-out "$ordinary"
healthy wg-game-de 10.243.86.2
healthy wg-msk-out 10.243.87.2
echo 'PASS restored both confirmed ports after resetting to boot defaults'

entry ip link add port-holder type wireguard
entry wg set port-holder listen-port 51045
entry ip link set port-holder up
entry nft 'add table ip transit_lab'
entry nft 'add chain ip transit_lab replies { type filter hook input priority -100; policy accept; }'
entry nft add rule ip transit_lab replies iifname '"test-in"' udp sport 51822 udp dport "$game" counter drop
entry nft add rule ip transit_lab replies iifname '"test-in"' udp sport 51822 udp dport "$ordinary" counter drop
for attempt in 1 2; do
    recover
    unchanged wg-game-de "$game"
    unchanged wg-msk-out "$ordinary"
done
recover
unchanged wg-game-de 51043
unchanged port-holder 51045
unchanged wg-msk-out 51145
healthy wg-game-de 10.243.86.2
healthy wg-msk-out 10.243.87.2
echo 'PASS simultaneous failures, busy port skipped'

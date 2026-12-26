#!/usr/bin/python3 -I
"""Restricted AmneziaWG peer management. No interface-wide writes through SSH."""
import base64
import fcntl
import json
import os
from pathlib import Path
import re
import resource
import subprocess as sp
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
import control

STATE = Path("/var/lib/vpnbot-awg-members")
NET = "10.247.27."
MARK = "vpnbot-awg-members-v1"
REMOTE = re.compile(r"(enable|get|suspend|resume|disable) ([1-9][0-9]{0,8})\n")
READ = re.compile(r"(inventory|activity) 0\n")
OPTS = "Jc Jmin Jmax S1 S2 S3 S4 H1 H2 H3 H4".split()


def require(value):
    if not value:
        raise ValueError("invalid state")


def run(*args, data=b""):
    return sp.run(args, input=data, capture_output=True, check=True, timeout=6).stdout


def rawkey(val):
    b = base64.b64decode(val, validate=True)
    require(len(b) == 32)
    return b.hex()


def pair(priv):
    rawkey(priv)
    return run("/usr/bin/wg", "pubkey", data=(priv+"\n").encode()).decode().strip()


def live():
    header = {}
    peers = {}
    current = header
    for line in control.uapi("get=1"):
        key, _, val = line.partition("=")
        if key == "public_key":
            require(val not in peers)
            current = peers[val] = {}
        if key == "allowed_ip":
            require(key not in current)
        if key in ("allowed_ip", "last_handshake_time_sec", "listen_port"):
            current[key] = val
    require(header.get("listen_port") == "443")
    require(peers[control.key("client.pub")]["allowed_ip"] == "10.247.26.2/32")
    return peers


def state_path(slot):
    require(type(slot) is int and 1 <= slot <= 999999999)
    return STATE / (str(slot)+".json")


def load_all():
    slots = {}
    keys = {control.key("client.pub"), control.key("server.pub")}
    addresses = set()
    for path in STATE.glob("*.json"):
        slot = int(path.stem)
        require(path == state_path(slot))
        row = json.loads(path.read_bytes())
        key = rawkey(row["public"])
        num = row["num"]
        require(key not in keys and type(num) is int and 2 <= num <= 253 and num not in addresses)
        require(type(row["suspended"]) is bool and row["slot"] == slot)
        addresses.add(num)
        keys.add(key)
        slots[slot] = row
    return slots


def commit(row):
    with tempfile.NamedTemporaryFile(dir=STATE, delete=False) as tmp:
        tmp.write(json.dumps(row).encode("ascii"))
        tmp.flush()
        os.fsync(tmp.fileno())
    os.replace(tmp.name, state_path(row["slot"]))
    sync_dir()


def sync_dir():
    fd = os.open(STATE, os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def address(row):
    return NET + str(row["num"]) + "/32"


def create(rows, slot, peers):
    used = {r["num"] for r in rows.values()}
    used.update(n for n in range(2, 254) if any(
        p.get("allowed_ip") == NET+str(n)+"/32" for p in peers.values()))
    num = next(n for n in range(2, 254) if n not in used)
    priv = run("/usr/bin/wg", "genkey").decode().strip()
    pub = pair(priv)
    require(rawkey(pub) not in peers and rawkey(pub) not in (control.key("client.pub"), control.key("server.pub")))
    row = dict(slot=slot, num=num, public=pub, private=priv, suspended=False)
    commit(row)
    return row


def render(row):
    require(not row["suspended"] and pair(row["private"]) == row["public"])
    opts = dict(s.split("=", 1) for s in (control.p/"settings").read_text().splitlines() if s)
    require(set(opts) == {s.lower() for s in OPTS})
    require(all(re.fullmatch(r"[0-9]+(?:-[0-9]+)?", v) for v in opts.values()))
    return "\n".join([
        "[Interface]", "PrivateKey = "+row["private"], "Address = "+address(row),
        "DNS = 1.1.1.1, 1.0.0.1", "MTU = 1280",
        *[name+" = "+opts[name.lower()] for name in OPTS],
        "", "[Peer]", "PublicKey = "+(control.p/"server.pub").read_text().strip(),
        "AllowedIPs = 0.0.0.0/0", "Endpoint = 48.102.248.112:443",
        "PersistentKeepalive = 15", ""
    ])


def apply_peer(row, peers):
    key = rawkey(row["public"])
    require(key not in (control.key("client.pub"), control.key("server.pub")))
    addr = address(row)
    require(key not in peers or peers[key].get("allowed_ip") == addr)
    if row["suspended"]:
        if key in peers:
            control.uapi("set=1\npublic_key="+key+"\nremove=true")
            require(key not in live())
    elif key not in peers:
        require(not any(p.get("allowed_ip") == addr for p in peers.values()))
        control.uapi("set=1\npublic_key="+key+"\nallowed_ip="+addr)
        require(live()[key].get("allowed_ip") == addr)


def rules():
    todo = []
    for chain in ("input", "forward", "nat"):
        lines = run(control.nft, "-a", "list", "chain", "inet", "vpn_exit", chain).decode()
        for line in lines.splitlines():
            if 'comment "'+MARK+'"' in line:
                handle = re.search(r"# handle (\d+)$", line)
                require(handle)
                todo.append("delete rule inet vpn_exit "+chain+" handle "+handle[1])
    blocked = "{ 0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10, 127.0.0.0/8, 169.254.0.0/16, 172.16.0.0/12, 192.0.0.0/24, 192.0.2.0/24, 192.168.0.0/16, 198.18.0.0/15, 198.51.100.0/24, 203.0.113.0/24, 224.0.0.0/3 }"
    for entry in (
        'input iifname "awg-pilot" ip saddr 10.247.27.0/24 ip daddr 10.247.27.1 icmp type echo-request counter accept',
        'forward iifname "awg-pilot" ip saddr 10.247.27.0/24 oifname "ens3" ip daddr != '+blocked+' counter accept',
        'forward iifname "ens3" oifname "awg-pilot" ip daddr 10.247.27.0/24 ct state established,related counter accept',
        'nat iifname "awg-pilot" ip saddr 10.247.27.0/24 oifname "ens3" counter masquerade',
    ):
        todo.append("insert rule inet vpn_exit "+entry+' comment "'+MARK+'"')
    run(control.nft, "-f", "-", data=("\n".join(todo)+"\n").encode())


def dispatch(op, slot):
    rows = load_all()
    peers = live()
    if op == "restore":
        run("/usr/sbin/ip", "address", "replace", NET+"1/24", "dev", "awg-pilot")
        rules()
        for row in rows.values():
            apply_peer(row, peers)
        return ""
    if op == "activity":
        return json.dumps({s: int(peers.get(rawkey(r["public"]), {}).get("last_handshake_time_sec", 0))
                           for s, r in rows.items()})
    if op == "inventory":
        return json.dumps({"capacity": 252, "profiles": [
            dict(slot=s, active=peers.get(rawkey(r["public"]), {}).get("allowed_ip") == address(r),
                 suspended=r["suspended"]) for s, r in rows.items()]})
    path = state_path(slot)
    row = rows.get(slot)
    if not row:
        if op in ("disable", "suspend", "resume"):
            return ""
        require(op == "enable")
        row = create(rows, slot, peers)
    if op in ("suspend", "disable", "resume"):
        row["suspended"] = op != "resume"
        commit(row)
        apply_peer(row, peers)
        if op == "disable":
            path.unlink()
            sync_dir()
        return ""
    require(op in ("enable", "get") and not row["suspended"])
    output = render(row)
    apply_peer(row, peers)
    return output


def parse(request):
    m = REMOTE.fullmatch(request) or READ.fullmatch(request)
    require(m)
    return m[1], int(m[2]) if m.re is REMOTE else 0


def main():
    os.umask(0o077)
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    if sys.argv[1:] == ["restore"]:
        op, slot = "restore", 0
    else:
        require(len(sys.argv) == 1)
        # A forced-command session may not hold a privileged reader open indefinitely.
        import signal
        signal.alarm(10)
        op, slot = parse(sys.stdin.buffer.read(64).decode("ascii"))
        signal.alarm(0)
    with (STATE/".lock").open("a") as file:
        fcntl.flock(file, fcntl.LOCK_EX)
        sys.stdout.write(dispatch(op, slot))


if __name__ == "__main__":
    try:
        main()
    except Exception:
        print("AmneziaWG operation failed", file=sys.stderr)
        sys.exit(1)

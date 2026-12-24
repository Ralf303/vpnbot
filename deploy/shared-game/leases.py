#!/usr/bin/python3
"""Lease the Moscow entry's live public WireGuard peers to the racing interface."""
import base64
import ipaddress
import logging
import re
import socket
import struct
import subprocess
import sys
import time

ENTRY = "10.243.86.1"
EXIT = ("10.243.86.2", 39462)
ENTRY_IF = "wg-game-v2"
FAST = "wg-game-fast"
DIRECT = "vpnbot_game_direct"
POOL = "10.220.0."
MAGIC = b"WG24"
ACK = b"GOK1"


def run(*cmd, data=None):
    return subprocess.run(cmd, check=True, input=data, capture_output=True,
                          text=True, timeout=3).stdout


def address(s):
    if not s.startswith(POOL) or str(ipaddress.IPv4Address(s)) != s:
        raise ValueError("outside gaming network")
    n = int(s.rsplit(".", 1)[1])
    if not 3 <= n <= 254:
        raise ValueError("reserved address")
    return n


def key_bytes(s):
    k = base64.b64decode(s, validate=True)
    if len(k) != 32 or not any(k):
        raise ValueError("invalid public identity")
    return k


def inventory(dev):
    result = {}
    for line in run("wg", "show", dev, "allowed-ips").splitlines():
        key, cidr = line.split()
        if not cidr.endswith("/32"):
            raise ValueError("invalid gaming peer")
        n = address(cidr[:-3])
        if n in result or key in result.values():
            raise ValueError("duplicate identity")
        key_bytes(key)
        result[n] = key
    return result


def pack(peers):
    return MAGIC + struct.pack("!QH", time.time_ns(), len(peers)) + b"".join(
        bytes([n]) + key_bytes(key) for n, key in sorted(peers.items()))


def unpack(data, previous):
    if len(data) < 14 or data[:4] != MAGIC:
        raise ValueError("invalid header")
    stamp, count = struct.unpack("!QH", data[4:14])
    if stamp <= previous or abs(time.time_ns() - stamp) > 15_000_000_000:
        raise ValueError("stale snapshot")
    if len(data) != 14 + 33 * count or count > 252:
        raise ValueError("truncated snapshot")
    result = {}
    for offset in range(14, len(data), 33):
        n = data[offset]
        key = base64.b64encode(data[offset + 1:offset + 33]).decode("ascii")
        if not 3 <= n <= 254 or n in result or key in result.values():
            raise ValueError("invalid record")
        key_bytes(key)
        result[n] = key
    return stamp, result


def authorize(wanted):
    current = inventory(FAST)
    commands = []
    for n, key in current.items():
        if wanted.get(n) != key:
            commands.extend(["peer", key, "remove"])
    for n, key in wanted.items():
        if current.get(n) != key:
            commands.extend(["peer", key, "allowed-ips", POOL + str(n) + "/32"])
    if commands:
        run("wg", "set", FAST, *commands)
        if inventory(FAST) != wanted:
            raise RuntimeError("incomplete peer update")
    batch = "flush set ip " + DIRECT + " active\n"
    if wanted:
        batch += "add element ip " + DIRECT + " active { " + ", ".join(
            POOL + str(n) + " timeout 35s" for n in wanted) + " }\n"
    run("nft", "-f", "-", data=batch)


def playing(peers):
    state = run("nft", "-n", "list", "set", "ip", DIRECT, "playing")
    return {address(ip) for ip in re.findall(r"\b10\.220\.0\.\d+\b", state)} & peers.keys()


def share_playing(active):
    if active:
        # Keep entries populated by the local detector, including other peers.
        batch = "add element ip vpnbot_game_qos playing { " + ", ".join(
            POOL + str(n) + " timeout 12s" for n in active) + " }\n"
        run("nft", "-f", "-", data=batch)


def receive(sock):
    stamp = 0
    while True:
        try:
            data, peer = sock.recvfrom(9216)
            if peer[0] != ENTRY:
                continue
            stamp, wanted = unpack(data, stamp)
            authorize(wanted)
            active = playing(wanted)
            sock.sendto(ACK + data[4:12] + bytes(sorted(active)), peer)
            share_playing(active)
        except (ValueError, RuntimeError, OSError, subprocess.SubprocessError) as exc:
            logging.warning("Entry update error (%s)", type(exc).__name__)
            time.sleep(1)


def send(sock):
    sock.settimeout(2)
    sock.connect(EXIT)
    while True:
        try:
            peers = inventory(ENTRY_IF)
            snapshot = pack(peers)
            sock.send(snapshot)
            reply = sock.recv(512)
            if reply.startswith(ACK + snapshot[4:12]):
                share_playing(set(reply[12:]) & peers.keys())
        except (ValueError, OSError, subprocess.SubprocessError) as exc:
            logging.warning("Exit update error (%s)", type(exc).__name__)
        time.sleep(5)


def main(role):
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        if role == "exit":
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_BINDTODEVICE, b"wg-exit\0")
            sock.bind(EXIT)
            receive(sock)
        elif role == "entry":
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_BINDTODEVICE, b"wg-game-de\0")
            sock.setsockopt(socket.IPPROTO_IP, 10, 0)  # Linux IP_MTU_DISCOVER, allow fragmentation
            sock.bind((ENTRY, 0))
            send(sock)
        else:
            raise ValueError("unknown role")


if __name__ == "__main__":
    main(sys.argv[1])

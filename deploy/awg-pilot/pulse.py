#!/usr/bin/python3
"""Read-only activity for the single, pre-existing AmneziaWG pilot."""
import base64
import hashlib
import hmac
import json
import os
from pathlib import Path
import re
import socket
import struct
import subprocess
import sys
import tempfile
import time


CONF = Path("/etc/vpnbot-awg")
PUBLIC = Path("/etc/amneziawg/awg-pilot/client.pub")
STATE = Path("/var/lib/vpnbot-awg/activity.json")
SOURCE = "10.243.87.2"
TARGET = ("10.243.87.1", 49672)
FRAME = struct.Struct("!4s32sQQ")
MAGIC = b"AWG1"
SIZE = FRAME.size + 32


def credentials():
    key = (CONF / "pulse.key").read_bytes()
    peer = (CONF / "client.sha256").read_text("ascii").strip()
    if len(key) != 32 or not re.fullmatch(r"[a-fA-F0-9]{64}", peer):
        raise ValueError("invalid pilot configuration")
    return key, bytes.fromhex(peer)


def check_peer(peer):
    raw = base64.b64decode(PUBLIC.read_bytes().strip(), validate=True)
    if len(raw) != 32 or hashlib.sha256(raw).digest() != peer:
        raise ValueError("pilot mismatch")


def status(peer):
    check_peer(peer)
    result = subprocess.run(
        ["/usr/bin/python3", "-I", "/opt/awg-pilot/control.py", "status"],
        check=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        stdin=subprocess.DEVNULL, timeout=8,
    )
    check_peer(peer)
    lines = result.stdout.decode("ascii").splitlines()
    stamps = [s for s in lines if s.startswith("last_handshake_time_sec=")]
    if (lines[:1] != ["one verified client"] or "listen_port=443" not in lines
            or "allowed_ip=10.247.26.2/32" not in lines or len(stamps) != 1
            or not re.fullmatch(r"last_handshake_time_sec=[0-9]{1,12}", stamps[0])):
        raise ValueError("invalid pilot status")
    return int(stamps[0].split("=")[1])


def packet(key, peer, observed, handshake):
    if not 0 <= handshake <= observed:
        raise ValueError("invalid pilot time")
    body = FRAME.pack(MAGIC, peer, observed, handshake)
    return body + hmac.digest(key, body, "sha256")


def verify(data, sender, key, peer, now, previous):
    if sender != SOURCE or len(data) != SIZE:
        return None
    body = data[:FRAME.size]
    if not hmac.compare_digest(data[FRAME.size:], hmac.digest(key, body, "sha256")):
        return None
    magic, identity, observed, handshake = FRAME.unpack(body)
    if (magic != MAGIC or identity != peer or observed <= previous or
            not now - 90 <= observed <= now + 5 or handshake > observed):
        return None
    return {"peer": peer.hex(), "observedAt": observed, "handshakeAt": handshake}


def send_once(key, peer):
    handshake = status(peer)
    data = packet(key, peer, int(time.time()), handshake)
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_BINDTODEVICE, b"wg-exit\0")
        sock.bind((SOURCE, 0))
        sock.settimeout(2)
        sock.sendto(data, TARGET)


def last_observed(peer, now):
    try:
        state = json.loads(STATE.read_bytes())
    except (OSError, ValueError):
        return 0
    if isinstance(state, dict) and state.get("peer") == peer.hex():
        stamp = state.get("observedAt")
        if type(stamp) is int and 0 < stamp <= now + 5:
            return stamp
    return 0


def publish(state):
    # StateDirectory is writable only by this service. The bot mounts it read-only.
    with tempfile.NamedTemporaryFile(dir=STATE.parent, delete=False) as tmp:
        name = tmp.name
    try:
        Path(name).write_bytes(json.dumps(state, separators=(",", ":")).encode("ascii") + b"\n")
        os.chmod(name, 0o644)
        os.replace(name, STATE)
    finally:
        Path(name).unlink(missing_ok=True)


def receive(key, peer):
    previous = last_observed(peer, int(time.time()))
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_BINDTODEVICE, b"wg-msk-out\0")
        sock.bind(TARGET)
        # Rebind after an extended silence in case the WG interface was recreated.
        sock.settimeout(120)
        while True:
            data, address = sock.recvfrom(SIZE + 1)
            state = verify(data, address[0], key, peer, int(time.time()), previous)
            if state is not None:
                publish(state)
                previous = state["observedAt"]


def main(mode):
    action, interval = {"send": (send_once, 45), "receive": (receive, 3)}[mode]
    while True:
        try:
            action(*credentials())
        except (OSError, subprocess.SubprocessError, ValueError):
            # Never log subprocess output or synthesize a fresh measurement on failure.
            pass
        time.sleep(interval)


if __name__ == "__main__":
    main(sys.argv[1])

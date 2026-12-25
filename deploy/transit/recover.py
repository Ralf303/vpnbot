#!/usr/bin/env python3
"""Check the two transit peers without restarting WireGuard or touching client profiles."""
import argparse
import concurrent.futures
import json
import os
from pathlib import Path
import subprocess as sp
import sys
import time

TARGETS = {"wg-game-de": "10.243.86.2", "wg-msk-out": "10.243.87.2"}
FAILURES = 3
ROUND_PAUSE = 120
STATE = Path("/var/lib/vpnbot-transit")


def load_links(path):
    links = json.loads(path.read_text())["tunnels"]
    if len(links) != len(TARGETS) or {t["interface"]: t["target"] for t in links} != TARGETS:
        raise ValueError("unexpected tunnel or probe address")
    ports = set()
    for link in links:
        if not isinstance(link["ports"], list) or not 2 <= len(link["ports"]) <= 16:
            raise ValueError("invalid port pool")
        for port in link["ports"]:
            if type(port) is not int or not 1024 <= port <= 65535 or port in ports | {51820, 51822}:
                raise ValueError("invalid or overlapping UDP ports")
            ports.add(port)
    return links


def wg(*args):
    return sp.check_output(["/usr/bin/wg", *args], text=True, timeout=3).strip()


def listen_port(dev):
    return int(wg("show", dev, "listen-port"))


def probe(dev, target):
    # No -w deadline: ping must regard even a single reply as success.
    status = sp.run(["/usr/bin/ping", "-4", "-n", "-q", "-I", dev, "-c", "2",
                     "-i", "0.35", "-W", "1", target], stdout=sp.DEVNULL, timeout=4)
    if status.returncode not in (0, 1):
        raise RuntimeError(f"probe execution failed ({status.returncode})")
    return status.returncode == 0


def received(dev):
    return int((Path("/sys/class/net") / dev / "statistics/rx_packets").read_text())


def store(path, value):
    tmp = path.with_suffix(".tmp")
    with tmp.open("w") as out:
        json.dump(value, out)
        out.write("\n")
        if path.suffix == ".port":
            out.flush()
            os.fsync(out.fileno())
    os.replace(tmp, path)


def read(path, default):
    try:
        return json.loads(path.read_text())
    except (FileNotFoundError, json.JSONDecodeError):
        return default


def change(dev, old, new):
    if listen_port(dev) != old:
        raise RuntimeError("listen port changed outside this check")
    try:
        wg("set", dev, "listen-port", str(new))
    except sp.CalledProcessError:
        if listen_port(dev) != old:
            raise
        print(f"{dev}: could not bind UDP {new}, keeping {old}", flush=True)
        return False
    if listen_port(dev) != new:
        raise RuntimeError("could not verify new listen port")
    print(f"{dev}: local UDP {old} -> {new}", flush=True)
    return True


def check(link, state_dir, runtime, restore=False):
    import fcntl  # Linux only. One lock per interface, shared with the boot hook.
    dev, ports = link["interface"], link["ports"]
    with (state_dir / (dev + ".lock")).open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        port = listen_port(dev)
        if port not in ports or len(wg("show", dev, "peers").splitlines()) != 1:
            raise RuntimeError("unexpected listen port or peer count, leaving interface alone")
        good = state_dir / (dev + ".port")
        pending = runtime / (dev + ".json")
        if restore:
            pending.unlink(missing_ok=True)
            saved = read(good, None)
            if type(saved) is int and saved in ports and saved != port and port == ports[0]:
                change(dev, port, saved)
            return
        monitor(dev, link["target"], ports, port, good, pending)


def confirm(dev, port, good, pending):
    if read(good, None) != port and listen_port(dev) == port:
        store(good, port)
        print(f"{dev}: verified UDP {port}, saved for startup", flush=True)
    if pending.exists():
        pending.unlink()
        print(f"{dev}: replies resumed on UDP {port}", flush=True)


def monitor(dev, target, ports, port, good, pending):
    status = read(pending, {})
    if not isinstance(status, dict) or status.get("port") != port:
        status = {}
    before = received(dev)
    ok = probe(dev, target)
    after = received(dev)
    if ok:
        confirm(dev, port, good, pending)
        return
    if after != before or after != status.get("rx", after):
        # Traffic counts as liveness. Only a round trip earns a boot override.
        pending.unlink(missing_ok=True)
        return

    now = time.monotonic()
    if now < status.get("pause_until", 0):
        return
    misses = status.get("misses", 0) + 1
    hops = status.get("hops", 0)
    if misses < FAILURES:
        store(pending, dict(port=port, rx=after, misses=misses, hops=hops))
        return

    # A busy alternative does not interrupt the live interface.
    start = ports.index(port)
    for offset in range(1, len(ports)):
        candidate = ports[(start + offset) % len(ports)]
        if received(dev) != after:
            pending.unlink(missing_ok=True)
            return
        if change(dev, port, candidate):
            port = candidate
            hops += offset
            # Send traffic now so that the exit learns the new return port
            # even if no user is currently active on this tunnel.
            if probe(dev, target):
                confirm(dev, port, good, pending)
                return
            break
    else:
        hops = len(ports)
    if hops >= len(ports):
        print(f"{dev}: pool exhausted, pausing changes for {ROUND_PAUSE}s", flush=True)
        store(pending, dict(port=port, rx=after, pause_until=now + ROUND_PAUSE))
    else:
        store(pending, dict(port=port, rx=after, hops=hops))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, default=Path(__file__).with_name("links.json"))
    parser.add_argument("--state-dir", type=Path, default=STATE)
    parser.add_argument("--runtime-dir", type=Path)
    parser.add_argument("--restore", choices=TARGETS)
    args = parser.parse_args()
    links = load_links(args.config)
    os.umask(0o077)
    runtime = args.runtime_dir or args.state_dir
    for directory in (args.state_dir, runtime):
        directory.mkdir(mode=0o700, exist_ok=True)
    errors = 0
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        jobs = {t["interface"]: pool.submit(check, t, args.state_dir, runtime, bool(args.restore))
                for t in links if not args.restore or args.restore == t["interface"]}
        for dev, job in jobs.items():
            try:
                job.result()
            except (OSError, RuntimeError, sp.SubprocessError, ValueError, TypeError) as exc:
                print(f"{dev}: {exc}", file=sys.stderr)
                errors += 1
    return int(bool(errors))


if __name__ == "__main__":
    sys.exit(main())

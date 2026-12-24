#!/usr/bin/python3
"""Pass through the original TLS stream for WireGuard clients on the shared CDN."""

import asyncio
import ipaddress
import logging
import socket
import ssl
import struct
from collections import Counter

LISTEN = ("10.220.0.1", 18444)
CLIENTS = ipaddress.IPv4Network("10.220.0.0/24")
FASTLY = frozenset(f"151.101.{octet}.52" for octet in (3, 67, 131, 195))
HOST = "mpkgs.iracing.com"
MOSCOW = "81.177.26.78"
SOCKS = ("10.243.87.2", 1080)
SOCKS_SOURCE = "10.243.87.1"
SO_ORIGINAL_DST = 80
MAX_CLIENT = 12
MAX_TOTAL = 64
BUFFER = 32768
HELLO_LIMIT = 65536
IDLE = 120
connections = Counter()


def original_target(writer):
    # nftables only admits DNAT from authenticated wg-game-v2 peers. Check both
    # the peer and the original destination again before opening any socket.
    peer = ipaddress.IPv4Address(writer.get_extra_info("peername")[0])
    if peer not in CLIENTS or peer in (CLIENTS.network_address, CLIENTS.broadcast_address) or str(peer) == LISTEN[0]:
        return None
    sock = writer.get_extra_info("socket")
    raw = sock.getsockopt(socket.IPPROTO_IP, SO_ORIGINAL_DST, 16)
    if len(raw) != 16 or struct.unpack_from("=H", raw)[0] != socket.AF_INET:
        return None
    target = socket.inet_ntoa(raw[4:8])
    if target not in FASTLY or struct.unpack_from("!H", raw, 2)[0] != 443:
        return None
    return peer, target


async def hello(reader):
    # Inspect only ClientHello. No certificate, negotiation, or output from
    # this in-memory parser reaches the client or the upstream TLS server.
    names = []

    def observe(_obj, name, _ctx):
        if name:
            names.append(name.lower())
        return ssl.ALERT_DESCRIPTION_USER_CANCELLED

    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.sni_callback = observe
    incoming = ssl.MemoryBIO()
    parser = ctx.wrap_bio(incoming, ssl.MemoryBIO(), server_side=True)
    data = bytearray()
    while len(data) < HELLO_LIMIT:
        chunk = await reader.read(min(16384, HELLO_LIMIT - len(data)))
        if not chunk:
            break
        data.extend(chunk)
        incoming.write(chunk)
        try:
            parser.do_handshake()
        except ssl.SSLWantReadError:
            continue
        except ssl.SSLError:
            pass
        break
    return names == [HOST], data


async def remote(target, package):
    if target not in FASTLY:
        raise ValueError("unexpected CDN destination")
    if package:
        try:
            async with asyncio.timeout(4):
                return await asyncio.open_connection(target, 443, local_addr=(MOSCOW, 0), limit=BUFFER)
        except OSError:
            # Safe only before forwarding any bytes of the client's stream.
            pass
    reader, writer = await asyncio.open_connection(*SOCKS, local_addr=(SOCKS_SOURCE, 0), limit=BUFFER)
    try:
        writer.write(bytes([5, 1, 0]))
        await writer.drain()
        if await reader.readexactly(2) != bytes([5, 0]):
            raise OSError("SOCKS authentication refused")
        writer.write(bytes([5, 1, 0, 1]) + socket.inet_aton(target) + struct.pack("!H", 443))
        await writer.drain()
        if await reader.readexactly(4) != bytes([5, 0, 0, 1]):
            raise OSError("SOCKS connection refused")
        await reader.readexactly(6)
        return reader, writer
    except BaseException:
        writer.close()
        raise


async def relay(reader, writer, idle):
    loop = asyncio.get_running_loop()
    while True:
        chunk = await reader.read(BUFFER)
        if not chunk:
            if writer.can_write_eof():
                writer.write_eof()
            return
        writer.write(chunk)
        async with asyncio.timeout(25):
            await writer.drain()
        # A long one-way download is still active, even with no client writes.
        deadline = loop.time() + IDLE
        if deadline > idle.when() + 1:
            idle.reschedule(deadline)


async def client(reader, writer):
    upstream = None
    admitted = None
    try:
        route = original_target(writer)
        if route is None:
            return
        peer, target = route
        # Check and reserve together, without awaiting or queueing unbounded tasks.
        if connections[peer] >= MAX_CLIENT or connections.total() >= MAX_TOTAL:
            return
        connections[peer] += 1
        admitted = peer
        async with asyncio.timeout(16):
            async with asyncio.timeout(6):
                package, data = await hello(reader)
            if not data:
                return
            response, upstream = await remote(target, package)
            upstream.write(data)
            await upstream.drain()
            del data
        async with asyncio.timeout(IDLE) as idle:
            async with asyncio.TaskGroup() as group:
                group.create_task(relay(reader, upstream, idle))
                group.create_task(relay(response, writer, idle))
    except (OSError, EOFError, ValueError, ExceptionGroup) as exc:
        logging.debug("CDN stream closed (%s)", type(exc).__name__)
    finally:
        if admitted is not None:
            connections[admitted] -= 1
            if not connections[admitted]:
                del connections[admitted]
        writer.close()
        if upstream is not None:
            upstream.close()


async def main():
    async with await asyncio.start_server(client, *LISTEN, limit=BUFFER, backlog=64) as server:
        await server.serve_forever()


if __name__ == "__main__":
    asyncio.run(main())

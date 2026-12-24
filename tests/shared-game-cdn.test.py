import asyncio
import importlib.util
import socket
import ssl
import struct
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch


path = Path(__file__).resolve().parents[1] / "deploy/shared-game/cdn.py"
spec = importlib.util.spec_from_file_location("game_cdn", path)
cdn = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cdn)
IP = "151.101.131.52"


def writer(peer="10.220.0.4", target=IP, port=443):
    sock = MagicMock()
    sock.getsockopt.return_value = (struct.pack("=H", socket.AF_INET) +
                                    struct.pack("!H", port) + socket.inet_aton(target) + bytes(8))
    result = MagicMock()
    result.drain = AsyncMock()
    result.get_extra_info.side_effect = {"peername": (peer, 55483), "socket": sock}.__getitem__
    return result


def reader(data):
    stream = asyncio.StreamReader()
    stream.feed_data(data)
    stream.feed_eof()
    return stream


def client_hello(name):
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    ctx.check_hostname = False
    outgoing = ssl.MemoryBIO()
    client = ctx.wrap_bio(ssl.MemoryBIO(), outgoing, server_hostname=name)
    try:
        client.do_handshake()
    except ssl.SSLWantReadError:
        pass
    return outgoing.read()


class CdnTests(unittest.IsolatedAsyncioTestCase):
    def tearDown(self):
        cdn.connections.clear()

    def test_scoped_clients_and_original_destination(self):
        for peer in ("10.220.0.3", "10.220.0.4", "10.220.0.58", "10.220.0.254"):
            for octet in (3, 67, 131, 195):
                ip = f"151.101.{octet}.52"
                self.assertEqual(cdn.original_target(writer(peer, ip))[1], ip)
        for peer in ("10.220.0.0", "10.220.0.1", "10.220.0.255", "10.220.1.3", "127.0.0.1"):
            self.assertIsNone(cdn.original_target(writer(peer)))
        self.assertIsNone(cdn.original_target(writer(target="151.101.131.51")))
        self.assertIsNone(cdn.original_target(writer(port=80)))
        self.assertIsNone(cdn.original_target(writer(target=cdn.LISTEN[0], port=cdn.LISTEN[1])))

    async def test_only_exact_package_sni_uses_moscow(self):
        for name, match in (("mpkgs.iracing.com", True), ("Mpkgs.iRacing.com", True),
                            ("iracing.com", False), ("mpkgs.iracing.com.example", False), (None, False)):
            data = client_hello(name)
            source = AsyncMock()
            source.read.side_effect = [data[:4], data[4:30], data[30:], b""]
            use_moscow, original = await cdn.hello(source)
            self.assertEqual(use_moscow, match)
            self.assertEqual(original, data)
        self.assertFalse((await cdn.hello(reader(b"non-TLS data")))[0])

    async def test_end_to_end_streams_are_not_modified(self):
        for peer in ("10.220.0.3", "10.220.0.4", "10.220.0.254"):
            upstream, downstream = writer(), writer(peer)
            hello = client_hello(cdn.HOST)
            chunks = hello + bytes(range(256)) * 300
            response = b"response" * 9300
            with patch.object(cdn, "remote", return_value=(reader(response), upstream)) as route:
                await cdn.client(reader(chunks), downstream)
                route.assert_awaited_once_with(IP, True)
            for stream, expected in ((upstream, chunks), (downstream, response)):
                self.assertEqual(b"".join(call.args[0] for call in stream.write.call_args_list), expected)
                stream.close.assert_called_once()
            self.assertFalse(cdn.connections)

    async def test_moscow_connect_and_socks_fallback(self):
        direct = writer()
        with patch.object(asyncio, "open_connection", return_value=(reader(b""), direct)) as connect:
            self.assertIs((await cdn.remote(IP, True))[1], direct)
            connect.assert_awaited_once_with(IP, 443, local_addr=(cdn.MOSCOW, 0), limit=cdn.BUFFER)
        for package in (False, True):
            socks = writer()
            result = (reader(bytes([5, 0, 5, 0, 0, 1]) + bytes(6) + b"encrypted"), socks)
            attempts = ([TimeoutError()] if package else []) + [result]
            with patch.object(asyncio, "open_connection", side_effect=attempts) as connect:
                remote, stream = await cdn.remote(IP, package)
                self.assertIs(stream, socks)
                self.assertEqual(await remote.read(), b"encrypted")
                self.assertEqual(connect.await_count, len(attempts))
                connect.assert_awaited_with(*cdn.SOCKS, local_addr=(cdn.SOCKS_SOURCE, 0), limit=cdn.BUFFER)
                expected = bytes([5, 1, 0, 1]) + socket.inet_aton(IP) + struct.pack("!H", 443)
                socks.write.assert_called_with(expected)

    async def test_refused_socks_is_closed_without_direct_retry(self):
        socks = writer()
        with patch.object(asyncio, "open_connection", return_value=(reader(bytes([5, 255])), socks)) as connect:
            with self.assertRaises(OSError):
                await cdn.remote(IP, False)
            connect.assert_awaited_once()
            socks.close.assert_called_once()

    async def test_quota_fairness_and_release_on_timeout(self):
        busy = cdn.ipaddress.IPv4Address("10.220.0.4")
        cdn.connections[busy] = cdn.MAX_CLIENT
        with patch.object(cdn, "hello", side_effect=TimeoutError()) as check:
            await cdn.client(reader(b""), writer())
            check.assert_not_awaited()
            await cdn.client(reader(b""), writer("10.220.0.5"))
            check.assert_awaited_once()
            self.assertEqual(dict(cdn.connections), {busy: cdn.MAX_CLIENT})
            cdn.connections[busy] = cdn.MAX_TOTAL
            await cdn.client(reader(b""), writer("10.220.0.6"))
            check.assert_awaited_once()


if __name__ == "__main__":
    unittest.main()

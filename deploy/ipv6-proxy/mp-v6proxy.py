#!/usr/bin/env python3
"""SOCKS5 proxy that sends each connection from a random IPv6 address of
this server's /64 (Hetzner routes the whole block to the server).

YouTube limits and distrusts per address ("Video unavailable", "confirm
you're not a bot"); yt-dlp through this proxy shows YouTube a different
address on almost every request. Hosts without an IPv6 answer go out over
IPv4 as usual. Only for the music bot's container: it listens on the Docker
bridge and accepts the Docker subnets only. No auth (local only).

Needs: net.ipv6.ip_nonlocal_bind=1 and `ip -6 route add local <prefix> dev lo`
(the systemd unit does both). Env: MP_V6_PREFIX (e.g. 2a01:4f8:1c1b:1203::/64),
MP_V6_LISTEN (172.17.0.1:14600).
"""
import asyncio, ipaddress, os, random, socket, struct, sys

PREFIX = ipaddress.ip_network(os.environ.get("MP_V6_PREFIX", ""), strict=False)
HOST, PORT = os.environ.get("MP_V6_LISTEN", "172.17.0.1:14600").rsplit(":", 1)
ALLOWED = [ipaddress.ip_network(n) for n in ("127.0.0.0/8", "172.16.0.0/12", "10.0.0.0/8")]


def random_source():
    # Skip the first 2^16 (the server's own ::1 and friends).
    host = random.getrandbits(128 - PREFIX.prefixlen) | (1 << 20)
    return str(PREFIX.network_address + (host & ((1 << (128 - PREFIX.prefixlen)) - 1)))


async def resolve(host, port):
    loop = asyncio.get_running_loop()
    try:
        v6 = await loop.getaddrinfo(host, port, family=socket.AF_INET6, type=socket.SOCK_STREAM)
        if v6:
            return socket.AF_INET6, v6[0][4]
    except socket.gaierror:
        pass
    v4 = await loop.getaddrinfo(host, port, family=socket.AF_INET, type=socket.SOCK_STREAM)
    return socket.AF_INET, v4[0][4]


async def open_out(host, port):
    family, addr = await resolve(host, port)
    s = socket.socket(family, socket.SOCK_STREAM)
    s.setblocking(False)
    if family == socket.AF_INET6:
        s.bind((random_source(), 0))
    await asyncio.wait_for(asyncio.get_running_loop().sock_connect(s, addr), 15)
    return await asyncio.open_connection(sock=s)


async def pipe(r, w):
    try:
        while True:
            data = await r.read(65536)
            if not data:
                break
            w.write(data)
            await w.drain()
    except Exception:
        pass
    finally:
        try:
            w.close()
        except Exception:
            pass


async def handle(r, w):
    peer = w.get_extra_info("peername")
    try:
        if not any(ipaddress.ip_address(peer[0]) in n for n in ALLOWED):
            w.close()
            return
        ver, n = await r.readexactly(2)
        await r.readexactly(n)
        if ver != 5:
            w.close()
            return
        w.write(b"\x05\x00")  # no auth
        ver, cmd, _, atyp = await r.readexactly(4)
        if atyp == 1:
            host = socket.inet_ntop(socket.AF_INET, await r.readexactly(4))
        elif atyp == 3:
            host = (await r.readexactly((await r.readexactly(1))[0])).decode()
        elif atyp == 4:
            host = socket.inet_ntop(socket.AF_INET6, await r.readexactly(16))
        else:
            w.close()
            return
        port = struct.unpack("!H", await r.readexactly(2))[0]
        if cmd != 1:  # CONNECT only
            w.write(b"\x05\x07\x00\x01" + b"\0" * 6)
            w.close()
            return
        try:
            ur, uw = await open_out(host, port)
        except Exception:
            w.write(b"\x05\x05\x00\x01" + b"\0" * 6)  # connection refused
            await w.drain()
            w.close()
            return
        w.write(b"\x05\x00\x00\x01" + b"\0" * 6)
        await w.drain()
        await asyncio.gather(pipe(r, uw), pipe(ur, w))
    except Exception:
        try:
            w.close()
        except Exception:
            pass


async def main():
    if PREFIX.version != 6:
        sys.exit("MP_V6_PREFIX must be an IPv6 network")
    srv = await asyncio.start_server(handle, HOST, int(PORT), limit=1 << 20)
    print(f"mp-v6proxy on {HOST}:{PORT}, sources from {PREFIX}", flush=True)
    async with srv:
        await srv.serve_forever()


asyncio.run(main())

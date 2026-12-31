"""Loopback CONNECT transport. The gateway authorizes every destination."""
import asyncio
import base64
import itertools
import json
import re
import sys

clients = {}
ids = itertools.count(1)


def send(**packet):
    print(json.dumps(packet, separators=(',', ':')), flush=True)


async def tunnel(reader, writer):
    key = next(ids)
    ready = asyncio.Event()
    try:
        if len(clients) >= 8:
            return
        header = await asyncio.wait_for(reader.readuntil(b'\r\n\r\n'), 5)
        match = re.fullmatch(rb'CONNECT ([a-z0-9.-]{1,253}):443 HTTP/1\.[01]',
                             header.split(b'\r\n', 1)[0])
        if not match or len(clients) >= 8:
            writer.write(b'HTTP/1.1 403 Forbidden\r\n\r\n')
            await writer.drain()
            return
        clients[key] = (writer, ready)
        send(id=key, host=match[1].decode())
        await asyncio.wait_for(ready.wait(), 10)
        if writer.is_closing():
            return
        while data := await reader.read(16384):
            send(id=key, data=base64.b64encode(data).decode())
    except (ValueError, asyncio.TimeoutError, asyncio.IncompleteReadError, OSError):
        pass
    finally:
        if clients.pop(key, None):
            send(id=key)
        writer.close()


async def serve():
    control = asyncio.StreamReader()
    await asyncio.get_running_loop().connect_read_pipe(
        lambda: asyncio.StreamReaderProtocol(control), sys.stdin.buffer)
    async with await asyncio.start_server(tunnel, '127.0.0.1', 3128, limit=16384):
        send(ready=True)
        while line := await control.readline():
            packet = json.loads(line)
            entry = clients.get(packet['id'])
            if not entry:
                continue
            writer, ready = entry
            if packet.get('open'):
                writer.write(b'HTTP/1.1 200 Connection Established\r\n\r\n')
                ready.set()
            elif 'data' in packet:
                writer.write(base64.b64decode(packet['data'], validate=True))
                if writer.transport.get_write_buffer_size() > 262144:
                    writer.close()
            else:
                if not ready.is_set():
                    writer.write(b'HTTP/1.1 403 Forbidden\r\n\r\n')
                writer.close()
                ready.set()


asyncio.run(serve())

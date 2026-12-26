"""Loopback HTTPS/WSS test with two side-by-side 4K RandR monitors."""
import asyncio
import io
import os
from pathlib import Path
import ssl
import struct
import subprocess
import tempfile
import tkinter as tk

import aiohttp
from PIL import Image


async def check():
    assert os.environ["DISPLAY"] == os.environ.get("XSHARE_TEST")
    assert not os.environ["DISPLAY"].startswith(":0")
    root = tk.Tk()
    root.overrideredirect(True)
    root.geometry("7680x2160+0+0")
    left = tk.Frame(root, bg="#ff0000")
    left.place(x=0, y=0, width=3840, height=2160)
    right = tk.Frame(root, bg="#0000ff")
    right.place(x=3840, y=0, width=3840, height=2160)
    root.update()
    for name, pos, output in [("LEFT", 0, "screen"), ("RIGHT", 3840, "none")]:
        subprocess.run(["xrandr", "--setmonitor", name, f"3840/620x2160/350+{pos}+0", output],
                       stdout=subprocess.DEVNULL, check=True)
    with tempfile.TemporaryDirectory() as tmp:
        cert, key = Path(tmp) / "cert.pem", Path(tmp) / "key.pem"
        subprocess.run(["openssl", "req", "-x509", "-nodes", "-newkey", "rsa:2048", "-days", "1",
                        "-subj", "/CN=localhost", "-addext", "subjectAltName=IP:127.0.0.1",
                        "-keyout", key, "-out", cert], check=True, stderr=subprocess.DEVNULL)
        tls = ssl.create_default_context(cafile=cert)
        gateway = await asyncio.create_subprocess_exec(
            "./xshare", "--port", "18765", "--cert", cert, "--key", key, "--view-only",
            stdout=asyncio.subprocess.PIPE)
        try:
            async with aiohttp.ClientSession() as client:
                await gateway.stdout.readline()
                await gateway.stdout.readline()
                base, token = (await gateway.stdout.readline()).decode().strip().split("/#")
                assert base == "https://127.0.0.1:18765"
                auth = {"Authorization": "Bearer " + token}
                async with client.get(base + "/api/sources?bounds=1", headers=auth, ssl=tls) as response:
                    items = (await response.json())["items"]
                monitors = {m["name"]: m["id"] for m in items if m["kind"] == "monitor"}
                assert set(monitors) == {"LEFT", "RIGHT"}
                assert next(m["x"] for m in items if m["name"] == "RIGHT") == 3840
                def move(x):
                    root.event_generate("<Motion>", x=x, y=525, warp=True)
                    root.update()
                move(300)
                async with client.ws_connect(base + "/stream", origin=base, ssl=tls) as ws:
                    await ws.send_json(dict(id=monitors["RIGHT"], token=token, fps=30, height=1080,
                                            jpeg=True, cursor=True))

                    async def next_frame():
                        packet = await ws.receive_bytes(timeout=3)
                        img = Image.open(io.BytesIO(packet[1:]))
                        assert img.size == (1920, 1080)
                        await ws.send_str("ack")
                        return img.getpixel((960, 540))

                    assert (await next_frame())[2] > 245
                    left.configure(bg="#ffff00")
                    root.update()
                    try:
                        await ws.receive(timeout=.3)
                    except asyncio.TimeoutError:
                        pass
                    else:
                        raise AssertionError("Changes on the left caused a frame on the right")
                    right.configure(bg="#00ff00")
                    root.update()
                    assert (await next_frame())[1] > 245
                    print("HTTPS/WSS OK. Only the selected 4K monitor produced 1080p frames.")
                    move(4000)
                    cursor = await ws.receive_bytes(timeout=2)
                    assert struct.unpack_from("!B4H", cursor) == (4, 160, 525, 3840, 2160)
                    assert len(cursor) > 17
                    move(4100)
                    assert await ws.receive_bytes(timeout=2) == struct.pack("!B4H", 4, 260, 525, 3840, 2160)
                    move(300)
                    assert await ws.receive_bytes(timeout=2) == bytes([4, 0])
                    print("Monitor-relative cursor motion and hiding outside the source OK.")
        finally:
            if gateway.returncode is None:
                gateway.terminate()
            await gateway.communicate()
            root.destroy()


if __name__ == "__main__":
    asyncio.run(asyncio.wait_for(check(), 20))

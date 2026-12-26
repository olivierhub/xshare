"""Run the service on its own Xvfb server, including an actual desktop logout."""
import asyncio
import os
from pathlib import Path
import socket
import tempfile

import aiohttp


async def test(env, root):
    origin = "https://desktop.mesh.example:8765"
    link = root / "xshare/link"
    config = root / "xshare/config.toml"
    config.parent.mkdir()
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    config.write_text(f"""
[server]
port = {port}
proxy_origins = ["{origin}", "https://share.example.org"]
[stream]
allow_control = false
audio = false
height = 720
fps = 15
""")
    base = f"http://127.0.0.1:{port}"
    host = {"Host": origin.split("//")[1]}
    env.update(XDG_RUNTIME_DIR=str(root), XDG_CONFIG_HOME=str(root), NOTIFY_SOCKET=str(root / "notify"))
    pipe = asyncio.subprocess.PIPE
    desktop = await asyncio.create_subprocess_exec(
        "Xvfb", "-displayfd", "1", "-noreset", "-nolisten", "tcp", "-screen", "0", "800x600x24", stdout=pipe)
    gateway = None
    try:
        display = int(await desktop.stdout.readline())
        assert display >= 0 and desktop.returncode is None
        env["DISPLAY"] = f":{display}"
        env.pop("XAUTHORITY", None)
        with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as notify:
            notify.bind(env["NOTIFY_SOCKET"])
            notify.setblocking(False)
            previous = ""
            for logout in (False, True):
                gateway = await asyncio.create_subprocess_exec(
                    "./xshare", "service", env=env, stdout=pipe, stderr=asyncio.subprocess.STDOUT)
                assert await asyncio.get_running_loop().sock_recv(notify, 128) == b"READY=1"
                assert link.stat().st_mode & 0o777 == 0o600
                lookup = await asyncio.create_subprocess_exec("./xshare", "link", env=env, stdout=pipe)
                out, _ = await lookup.communicate()
                assert out.decode() == link.read_text()
                url, key = out.decode().strip().split("/#")
                assert url == origin and key and key != previous
                auth = {"Authorization": "Bearer " + key}
                async with aiohttp.ClientSession(base_url=base) as client:
                    assert (await client.get("/", headers={"Host": "unlisted.example"})).status == 403
                    assert (await client.get("/api/sources", headers=host)).status == 401
                    assert (await client.get("/api/sources", headers={"Authorization": "Bearer " + previous})).status == 401
                    assert (await client.get("/api/sources", headers=auth)).status == 200
                    response = await client.get("/api/sources", headers=host | auth)
                    data = await response.json()
                    assert data["viewOnly"] and not data["audio"]
                    assert data["defaults"] == {"fps": 15, "height": 720}
                    for wrong in ("https://share.example.org", base, "https://evil.example", None):
                        try:
                            await client.ws_connect("/stream", origin=wrong, headers=host | {
                                "X-Forwarded-Host": "evil.example", "X-Forwarded-Proto": "https"})
                        except aiohttp.WSServerHandshakeError as exc:
                            assert exc.status == 403
                        else:
                            raise AssertionError("Unexpected origin accepted")
                    async with client.ws_connect("/stream", origin=origin, headers=host) as ws:
                        await ws.send_json(dict(id=data["items"][0]["id"], token=key, fps=15,
                                                height=720, jpeg=True))
                        assert (await ws.receive_bytes(timeout=3))[0] == 131
                (desktop if logout else gateway).terminate()
                log, _ = await asyncio.wait_for(gateway.communicate(), 5)
                assert gateway.returncode == 0 and key.encode() not in log and not link.exists()
                previous = key
    finally:
        for proc in (gateway, desktop):
            if proc and proc.returncode is None:
                proc.kill()
                await proc.wait()


async def main():
    with tempfile.TemporaryDirectory() as tmp:
        await asyncio.wait_for(test(os.environ.copy(), Path(tmp)), 20)
        print("Service readiness, private key rotation, proxy origins, streaming and X11 logout OK.")


if __name__ == "__main__":
    asyncio.run(main())

"""Integration tests. Run via make check, never on a personal desktop."""
import asyncio
import io
import os
from pathlib import Path
import sys
import unittest
from unittest.mock import AsyncMock, MagicMock, patch

from aiohttp import WSMsgType, WSServerHandshakeError
from aiohttp.test_utils import TestClient, TestServer
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import server
import devices

TOKEN = "only-used-on-the-test-display"
AUTH = {"Authorization": "Bearer " + TOKEN}


class InputTest(unittest.TestCase):
    def test_resize(self):
        size = ["resize", 1200, 800]
        self.assertEqual(server.input_command(size, window=True), "resize 1200 800")
        self.assertIsNone(server.input_command(size))  # No monitor resizing.
        for dimensions in [[False, 720], [64.5, 720], ["720", 720], [63, 720], [3841, 720],
                           [720, 2161], [800, 0], [1200], [800, 600, "0x1234"]]:
            self.assertIsNone(server.input_command(["resize", *dimensions], window=True))

    def test_committed_text(self):
        self.assertEqual(server.input_command(["text", "e\u0301^€"]), "text 233\ntext 94\ntext 8364")
        for value in (None, 42, False, [], "", "\n", "a\x00b", "a" * 65, "\ud800"):
            self.assertIsNone(server.input_command(["text", value]))
        self.assertIsNone(server.input_command(["text", "a", "b"]))


class ControlsTest(unittest.IsolatedAsyncioTestCase):
    async def test_camera_modes(self):
        ws = MagicMock()
        ws.send_str = AsyncMock()
        with patch("devices.os.access", return_value=True), patch("devices.Device") as helper:
            pool = devices.Devices(microphone=True, camera=True)
            for mode in ("vp8 3840x2160 30", "vp8 640x480 60", "vp8 1280x720 30 extra", "h264 640x480 15"):
                await pool.start(ws, "camera", mode)
                ws.send_str.assert_awaited_with("camera-unavailable")
            await pool.start(ws, "microphone", "vp8 1280x720 30")
            helper.assert_not_called()
            await pool.start(ws, "camera", "vp8 1280x720 30")
            helper.assert_called_once_with(ws, "camera", pool.active, "vp8 1280x720 30")

    async def test_camera_backpressure(self):
        with patch.object(devices.Device, "run", AsyncMock()):
            camera = devices.Device(MagicMock(), "camera", {}, "vp8 1280x720 30")
            camera.pipe = MagicMock()
            camera.pipe.is_closing.return_value = False
            camera.pipe.transport.get_write_buffer_size.side_effect = [0, 0, 8192, 0, 0]
            for payload in (b"\x01", b"\x00", b"\x01", b"\x01", b"\x02"):
                camera.write(payload)
            self.assertEqual([call.args[0][-1] for call in camera.pipe.write.call_args_list], [0, 2])
            await camera.task

    async def test_device_ownership(self):
        ws, other = MagicMock(), MagicMock()
        ws.send_str, other.send_str = AsyncMock(), AsyncMock()
        with patch("devices.os.access", return_value=True), patch("devices.Device") as helper:
            pool = devices.Devices(microphone=True, camera=False)
            await pool.start(ws, "camera")
            ws.send_str.assert_awaited_with("camera-unavailable")
            helper.assert_not_called()
            await pool.start(ws, "microphone")
            mic = helper.return_value
            mic.ws = ws
            await pool.start(other, "microphone")
            other.send_str.assert_awaited_with("microphone-busy")
            await pool.stop(other)
            mic.task.cancel.assert_not_called()
            pool.packet(other, b"\x08other")
            pool.packet(ws, b"\x09camera")
            pool.packet(ws, b"\x08" + bytes(4097))
            pool.packet(ws, b"\x08")
            mic.write.assert_not_called()
            pool.packet(ws, b"\x08audio")
            mic.write.assert_called_once_with(b"audio")

    async def test_device_control_required(self):
        for view_only in (True, False):
            ws, proc, inputs = MagicMock(), MagicMock(), MagicMock()
            ws.send_str, proc.stdin.drain = AsyncMock(), AsyncMock()
            inputs.start, inputs.stop = AsyncMock(), AsyncMock()
            events = ["camera-on vp8 1280x720 30", b"\x09data"]
            ws.__aiter__.return_value = [
                MagicMock(type=WSMsgType.BINARY if isinstance(m, bytes) else WSMsgType.TEXT, data=m)
                for m in [*events, "control", *events, "watch", *events]]
            await server.receive_controls(ws, proc, view_only, None, True, False, inputs)
            if view_only:
                inputs.start.assert_not_awaited()
                inputs.packet.assert_not_called()
            else:
                inputs.start.assert_awaited_once_with(ws, "camera", "vp8 1280x720 30")
                inputs.stop.assert_awaited_once_with(ws)
                inputs.packet.assert_called_once_with(ws, b"\x09data")

    async def test_video_recovery(self):
        ws, proc = MagicMock(), MagicMock()
        proc.stdin.drain = AsyncMock()
        messages = ["control", "video-refresh", "video-refresh", "ack", "video-jpeg",
                    "video-refresh", "video-jpeg", '["resize",1200,800]']
        ws.__aiter__.return_value = [MagicMock(type=WSMsgType.TEXT, data=m) for m in messages]
        await server.receive_controls(ws, proc, True, None, True, False)
        commands = [args[0][0] for args in proc.stdin.write.call_args_list]
        self.assertEqual(commands, [b"video-refresh\n", b"ack\n", b"video-jpeg\n"])

    async def test_control_permissions(self):
        text = "héllo\nresize 800 600\n☀"
        events = ["copy", "paste " + text, '["resize",1200,800]']
        for view_only, window, clipboard in [(True, True, False), (False, True, True),
                                             (False, False, True), (False, True, False)]:
            ws, proc = MagicMock(), MagicMock()
            ws.send_str, proc.stdin.drain = AsyncMock(), AsyncMock()
            messages = [*events, "control", *events, "paste a\0b", "watch", *events]
            ws.__aiter__.return_value = [MagicMock(type=WSMsgType.TEXT, data=m) for m in messages]
            await server.receive_controls(ws, proc, view_only, None, window, clipboard)
            commands = [bytes(args[0][0]) for args in proc.stdin.write.call_args_list]
            expected = []
            if not view_only:
                expected.append(b"focus\n")
                if clipboard:
                    expected.extend([b"copy\n", f"paste text {len(text.encode())}\n".encode(), text.encode()])
                if window:
                    expected.append(b"resize 1200 800\n")
                expected.append(b"release\n")
            self.assertEqual(commands, expected)

    async def test_binary_clipboard(self):
        data = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR" + b"\nresize 200 200\0" * 10000
        header = f'["paste","png",{len(data)}]'
        chunks = [data[i:i+65536] for i in range(0, len(data), 65536)]
        for enabled in (False, True):
            ws, proc = MagicMock(), MagicMock()
            ws.send_str, proc.stdin.drain = AsyncMock(), AsyncMock()
            messages = [header, *chunks, "control", header, chunks[0], "watch", *chunks[1:],
                        "control", '["paste","png",33554433]', b"too large",
                        '["paste","png",3]', b"bad", '["paste","text",2]', b"overflow",
                        '["paste","text",2]', b"a\xff", '["paste","text",2]', b"a\0",
                        '["paste","text",2]', b"\xc3", b"\xa9", header, *chunks]
            ws.__aiter__.return_value = [
                MagicMock(type=WSMsgType.BINARY if isinstance(m, bytes) else WSMsgType.TEXT, data=m)
                for m in messages]
            await server.receive_controls(ws, proc, False, None, True, enabled)
            commands = b"".join(args[0][0] for args in proc.stdin.write.call_args_list)
            expected = b"focus\nrelease\nfocus\n"
            if enabled:
                expected += b"paste text 2\n\xc3\xa9"
                expected += f"paste png {len(data)}\n".encode() + data
            self.assertEqual(commands, expected)


class SmokeTest(unittest.IsolatedAsyncioTestCase):
    async def start(self, *args):
        process = await asyncio.create_subprocess_exec(*args, stdin=asyncio.subprocess.PIPE,
                                                       stdout=asyncio.subprocess.DEVNULL)
        async def shutdown():
            if process.returncode is None:
                process.terminate()
            await process.wait()
        self.addAsyncCleanup(shutdown)
        return process

    async def asyncSetUp(self):
        self.assertEqual(os.environ.get("XSHARE_TEST"), os.environ["DISPLAY"])
        self.assertFalse(os.environ["DISPLAY"].startswith(":0"))
        await self.start("openbox")
        await asyncio.sleep(.35)
        self.fixture = await self.start(sys.executable, "tests/fixture.py")
        await asyncio.sleep(.5)
        items = list((await server.sources()).values())
        self.window = next(i["id"] for i in items if i["name"] == "Violet canvas")
        self.other = next(i["id"] for i in items if i["name"] == "Coral canvas")
        self.display = next(i["id"] for i in items if i["kind"] == "monitor")
        self.client = TestClient(TestServer(server.Gateway(TOKEN, self.window, True, allow_audio=False).app()))
        await self.client.start_server()
        self.addAsyncCleanup(self.client.close)
        self.origin = str(self.client.make_url("/")).rstrip("/")

    async def connect(self, xid, token=TOKEN):
        ws = await self.client.ws_connect("/stream", origin=self.origin)
        await ws.send_json(dict(id=xid, token=token, fps=30, height=720, jpeg=True))
        return ws

    async def test_access(self):
        async with self.client.get("/manifest.webmanifest") as response:
            self.assertEqual(response.content_type, "application/manifest+json")
            manifest = await response.json(content_type=None)
            self.assertEqual(manifest["start_url"], "/")
            self.assertEqual(manifest["display"], "standalone")
        for icon in manifest["icons"]:
            async with self.client.get(icon["src"]) as response:
                w, h = Image.open(io.BytesIO(await response.read())).size
                self.assertEqual(icon["sizes"], f"{w}x{h}")
        async with self.client.get("/sw.js") as response:
            self.assertIn("javascript", response.content_type)
        for path in ["/api/sources", "/api/preview/" + self.window]:
            async with self.client.get(path) as response:
                self.assertEqual(response.status, 401)
        async with self.client.get("/api/sources", headers=AUTH) as response:
            data = await response.json()
            self.assertEqual([x["id"] for x in data["items"]], [self.window])
            self.assertTrue(data["viewOnly"])
            self.assertFalse(data["resize"])
            self.assertFalse(data["clipboard"])
            self.assertEqual(data["inputs"], [])
            self.assertTrue(data["clientLayout"])
            self.assertFalse(data["audio"])
            self.assertEqual(response.headers["Cache-Control"], "no-store")
        async with self.client.get("/api/sources?bounds=1", headers=AUTH) as response:
            data = await response.json()
            self.assertEqual([x["id"] for x in data["items"]], [self.window])
            self.assertNotIn("x", data["items"][0])
        async with self.client.post("/api/restore/" + self.window, headers=AUTH) as response:
            self.assertEqual(response.status, 403)
        with self.assertRaises(WSServerHandshakeError):
            await self.client.ws_connect("/stream", origin="http://other.invalid")
        for xid in [self.other, self.display, "0x0", "bogus"]:
            async with self.client.get("/api/preview/" + xid, headers=AUTH) as response:
                self.assertEqual(response.status, 404)
            ws = await self.connect(xid)
            self.assertEqual((await ws.receive(timeout=2)).data, 1008)
        ws = await self.connect(self.window, "invalid")
        self.assertEqual((await ws.receive(timeout=2)).data, 1008)

    async def test_password_disconnect(self):
        origin = "https://desktop.mesh.example:8765"
        host = {"Host": origin.split("//")[1]}
        gateway = server.Gateway(TOKEN, self.window, True, allow_audio=False,
                                 proxy_origins=[origin], pam_origin=origin)
        async with TestClient(TestServer(gateway.app())) as client:
            with patch("auth.verify", return_value=True):
                login = await client.post("/api/login", headers=host | {"Origin": origin},
                                          data=b"test password")
            token = (await login.json())["token"]
            headers = host | {"Authorization": "Bearer " + token}
            preview = await client.get("/api/preview/" + self.window, headers=headers)
            self.assertEqual(preview.status, 200)
            async with client.ws_connect("/stream", origin=origin, headers=host) as ws:
                await ws.send_json(dict(id=self.window, token=token, fps=15, height=720, jpeg=True))
                await ws.receive_bytes(timeout=3)
                response = await client.post("/api/logout", headers=headers | {"Origin": origin})
                self.assertEqual(response.status, 204)
                while (msg := await ws.receive(timeout=4)).type == WSMsgType.BINARY:
                    pass
                self.assertEqual(msg.data, 4001)
            self.assertEqual((await client.get("/api/sources", headers=headers)).status, 401)

    async def test_backpressure(self):
        ws = await self.client.ws_connect("/stream", origin=self.origin)
        await ws.send_json(dict(id=self.window, token=TOKEN, fps=15, height=720, jpeg=True, metrics=True))
        await ws.receive_bytes(timeout=3)
        await ws.send_str("audio-on")
        # A disabled host rejects sound requests even from authenticated clients.
        msg = await ws.receive(timeout=2)
        while msg.type == WSMsgType.BINARY:
            await ws.send_str("ack")
            msg = await ws.receive(timeout=2)
        self.assertEqual(msg.data, "audio-unavailable")
        self.fixture.stdin.write(b"animate\n")
        for _ in range(2):
            await ws.receive_bytes(timeout=2)
        # Withhold the three acknowledgements while the source changes.
        await asyncio.sleep(.8)
        await ws.send_str("ack")
        status = await ws.receive_str(timeout=2)
        self.assertRegex(status, r"^skipped [1-9]\d*$")
        self.assertEqual((await ws.receive_bytes(timeout=2))[0], 131)
        await ws.close()

    async def test_window_controls(self):
        async with TestClient(TestServer(server.Gateway(TOKEN, self.window).app())) as client:
            origin = str(client.make_url("/")).rstrip("/")
            async with client.ws_connect("/stream", origin=origin) as ws:
                await ws.send_json(dict(id=self.window, token=TOKEN, fps=30, height=720, jpeg=True))

                async def frame():
                    packet = await ws.receive_bytes(timeout=3)
                    await ws.send_str("ack")
                    return Image.open(io.BytesIO(packet[1:])).size

                self.assertEqual(await frame(), (800, 500))
                await ws.send_str("control")
                await ws.send_json(["resize", 720, 460])
                for _ in range(10):
                    if await frame() == (720, 460):
                        break
                else:
                    self.fail("Window did not resize")
                await ws.send_str("copy")
                for key, down in [("ControlLeft", True), ("KeyC", True),
                                  ("KeyC", False), ("ControlLeft", False)]:
                    await ws.send_json(["key", key, down])
                for _ in range(10):
                    packet = await ws.receive_bytes(timeout=3)
                    if packet[0] == 6:
                        self.assertEqual(packet[1:].decode(), "Café\n☀")
                        break
                    await ws.send_str("ack")
                else:
                    self.fail("Missing clipboard data")
                # The fixture uses pasted text as its title. A second line that
                # resembles a command must remain text in the native worker.
                await ws.send_str("paste héllo\nresize 200 200")
                for _ in range(30):
                    item = (await server.sources())[self.window]
                    if item["name"] == "héllo resize 200 200":
                        break
                    await asyncio.sleep(.05)
                self.assertEqual(item["name"], "héllo resize 200 200")
                self.assertEqual(item["width"], 720)

    async def test_release_over_cover(self):
        # If the window under a held button disappears, releasing the button
        # should be safe. A new press at the covered point must still be denied.
        async with TestClient(TestServer(server.Gateway(TOKEN, self.window).app())) as client:
            origin = str(client.make_url("/")).rstrip("/")
            async with client.ws_connect("/stream", origin=origin) as ws:
                await ws.send_json(dict(id=self.window, token=TOKEN, fps=30, height=720, jpeg=True))
                await ws.receive_bytes(timeout=3)
                await ws.send_str("ack")
                await ws.send_str("control")
                await asyncio.sleep(.2)
                await ws.send_json(["ptr", 4000, 4000, 1, True])
                # The fixture paints the canvas green on mouse-down.
                for _ in range(10):
                    frame = await ws.receive_bytes(timeout=3)
                    await ws.send_str("ack")
                    if Image.open(io.BytesIO(frame[1:])).getpixel((20, 20))[1] > 160:
                        break
                else:
                    self.fail("No mouse-down received")
                self.fixture.stdin.write(b"cover\n")
                await asyncio.sleep(.2)
                async def next_status():
                    while True:
                        msg = await ws.receive()
                        if msg.type != WSMsgType.BINARY:
                            return msg.data
                        await ws.send_str("ack")

                await ws.send_json(["ptr", 4000, 4000, 1, False])
                with self.assertRaises(asyncio.TimeoutError):
                    await asyncio.wait_for(next_status(), .3)
                await ws.send_json(["ptr", 4000, 4000, 1, True])
                self.assertEqual(await asyncio.wait_for(next_status(), 2), "blocked")

    async def test_covered_window(self):
        async with self.client.get("/api/preview/" + self.window, headers=AUTH) as response:
            self.assertEqual(response.status, 200)
            image = Image.open(io.BytesIO(await response.read()))
            self.assertEqual(image.size, (360, 224))
            self.assertGreater(image.getpixel((20, 20))[2], 160)
        ws = await self.connect(self.window)
        async def pixel():
            packet = await ws.receive(timeout=3)
            self.assertEqual(packet.type, WSMsgType.BINARY)
            self.assertEqual(packet.data[0], 131)
            frame = Image.open(io.BytesIO(packet.data[1:]))
            await ws.send_str("ack")
            return frame.getpixel((20, 20))
        self.assertGreater((await pixel())[2], 160)
        # A view-only client cannot raise, click, or type into the window.
        await ws.send_str("control")
        await asyncio.sleep(.2)
        for event in [["ptr", 5, 5, 1, True], ["ptr", 5, 5, 1, False],
                      ["key", "KeyA", True], ["key", "KeyA", False], ["text", "é"]]:
            await ws.send_json(event)
        await asyncio.sleep(.2)
        top = next(i for i in (await server.sources()).values() if i["kind"] == "window")
        self.assertEqual(top["id"], self.other)
        self.fixture.stdin.write(b"paint\n")
        for _ in range(5):
            red, green, blue = await pixel()
            if red > 200 and green > 140 and blue < 60:
                break
        else:
            self.fail("Covered window did not update")
        self.fixture.stdin.write(b"close\n")
        end = await ws.receive(timeout=3)
        if end.type == WSMsgType.TEXT:
            self.assertEqual(end.data, "paused")  # Unmap can precede DestroyNotify.
            end = await ws.receive(timeout=3)
        self.assertEqual(end.type, WSMsgType.CLOSE)


if __name__ == "__main__":
    unittest.main(verbosity=2)

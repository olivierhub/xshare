"""Small single-user web gateway. All X11 work stays in short-lived worker processes."""
import asyncio
import codecs
import inspect
import json
import os
from pathlib import Path
import secrets
import signal
import socket
import ssl
import sys
import tempfile
import unicodedata

from aiohttp import web, WSMsgType
import audio
import auth
import devices
from settings import FPS, HEIGHTS, parse_args

BASE = Path(__file__).resolve().parent
HELPER = BASE / "xshare-capture"
PIPE = asyncio.subprocess.PIPE
CLIPBOARD_LIMIT = 32 * 1024 * 1024
CLIPBOARD_CHUNK = 64 * 1024

# Physical evdev positions identify held keys even when their characters change.
KEYS = {}
for offset, row in (
    (9, "Escape Digit1 Digit2 Digit3 Digit4 Digit5 Digit6 Digit7 Digit8 Digit9 Digit0 Minus Equal Backspace Tab"),
    (24, "KeyQ KeyW KeyE KeyR KeyT KeyY KeyU KeyI KeyO KeyP BracketLeft BracketRight Enter ControlLeft"),
    (38, "KeyA KeyS KeyD KeyF KeyG KeyH KeyJ KeyK KeyL Semicolon Quote Backquote ShiftLeft Backslash"),
    (52, "KeyZ KeyX KeyC KeyV KeyB KeyN KeyM Comma Period Slash ShiftRight NumpadMultiply AltLeft Space CapsLock"),
    (67, "F1 F2 F3 F4 F5 F6 F7 F8 F9 F10 NumLock ScrollLock"),
    (79, "Numpad7 Numpad8 Numpad9 NumpadSubtract Numpad4 Numpad5 Numpad6 NumpadAdd Numpad1 Numpad2 Numpad3 Numpad0 NumpadDecimal"),
    (94, "IntlBackslash F11 F12"),
    (104, "NumpadEnter ControlRight NumpadDivide PrintScreen AltRight"),
    (110, "Home ArrowUp PageUp ArrowLeft ArrowRight End ArrowDown PageDown Insert Delete"),
    (133, "MetaLeft MetaRight ContextMenu"),
):
    KEYS.update({code: offset + i for i, code in enumerate(row.split())})


async def run(*cmd):
    proc = await asyncio.create_subprocess_exec(*cmd, stdout=PIPE)
    try:
        data, _ = await asyncio.wait_for(proc.communicate(), 5)
    finally:
        if proc.returncode is None:
            proc.kill()
            await proc.wait()
    if proc.returncode:
        raise web.HTTPServiceUnavailable(text="Source unavailable")
    return data


def decode(field):
    return " ".join(bytes.fromhex(field).decode("utf-8", "replace").split())


async def sources(pinned=None, bounds=False):
    flags = ["bounds"] if bounds and not pinned else []
    rows = (await run(HELPER, "list", *flags)).decode("ascii").splitlines()
    result = {}
    for row in rows:
        xid, w, h, visible, app, title, *position = row.split("\t")
        if pinned and pinned != xid:
            continue
        label = decode(app) or "Application"
        result[xid] = dict(id=xid, kind="monitor" if xid.startswith("m") else "window",
                           app=label, name=decode(title) or label, width=int(w), height=int(h),
                           visible=visible == "1")
        if position:
            result[xid].update(x=int(position[0]), y=int(position[1]))
    return result


@web.middleware
async def headers(request, handler):
    response = await handler(request)
    response.headers.update({
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": "default-src 'self'; img-src 'self' blob: data:; "
                                   "frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    })
    return response


async def asset(request):
    name = request.match_info.get("name", "index.html")
    response = web.FileResponse(BASE / "web" / name)
    if name.endswith(".webmanifest"):
        response.content_type = "application/manifest+json"
    return response


def input_command(message, *, window=False):
    if not isinstance(message, list) or not message:
        return None
    if window and message[0] == "resize" and len(message) == 3:
        _, width, height = message
        if (type(width) is int and type(height) is int and
                64 <= width <= 3840 and 64 <= height <= 2160):
            return f"resize {width} {height}"
        return None
    if message[0] == "text" and len(message) == 2:
        value = message[1]
        if isinstance(value, str) and 0 < len(value) <= 64 and value.isprintable():
            return "\n".join(f"text {ord(c)}" for c in unicodedata.normalize("NFC", value))
        return None
    if message[0] == "key" and len(message) in (3, 4):
        _, code, down = message[:3]
        if isinstance(code, str) and code in KEYS and type(down) is bool:
            if down and len(message) == 4:
                char = message[3]
                if not isinstance(char, str) or len(char) != 1 or not char.isprintable():
                    return None
                return f"key {KEYS[code]} 1 {ord(char)}"
            return f"key {KEYS[code]} {int(down)}"
    if message[0] == "ptr" and len(message) == 5:
        _, x, y, button, down = message
        if all(type(i) is int for i in [x, y, button]) and type(down) is bool:
            if 0 <= x < 65536 and 0 <= y < 65536 and 0 <= button <= 9:
                return f"ptr {x} {y} {button} {int(down)}"
    return None


async def send_video(ws, proc, sound, inputs):
    while True:
        length = int.from_bytes(await proc.stdout.readexactly(4), "big")
        if not 1 < length <= 32 * 1024 * 1024 + 1:
            raise ValueError("Invalid frame")
        packet = await proc.stdout.readexactly(length)
        if packet[0] == 0:
            if packet[1:] == b"paused":
                await sound.stop()
            if packet[1:] in (b"paused", b"blocked"):
                await inputs.stop(ws)
            await ws.send_str(packet[1:].decode("ascii"))
        else:
            await ws.send_bytes(packet)


async def paste(ws, proc, kind, data):
    view = memoryview(data)
    if kind == "png":
        valid = data.startswith(b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR")
    else:
        # Validate without allocating a second, potentially much larger string.
        decoder = codecs.getincrementaldecoder("utf-8")()
        try:
            for offset in range(0, len(view), CLIPBOARD_CHUNK):
                decoder.decode(view[offset:offset + CLIPBOARD_CHUNK])
            decoder.decode(b"", final=True)
            valid = b"\0" not in data
        except UnicodeDecodeError:
            valid = False
    if not valid or not 0 < len(data) <= CLIPBOARD_LIMIT:
        await ws.send_str("clipboard-unavailable")
        return
    # Only the length and validated format go into the line protocol.
    proc.stdin.write(f"paste {kind} {len(data)}\n".encode("ascii"))
    for offset in range(0, len(view), CLIPBOARD_CHUNK):
        proc.stdin.write(view[offset:offset + CLIPBOARD_CHUNK])
        await proc.stdin.drain()


async def receive_controls(ws, proc, view_only, sound, window, clipboard, inputs=None):
    enabled = False
    upload = None
    # Each stream can retry H.264 once and then switch to JPEG. Recovery
    # changes only the video encoder, including for a view-only connection.
    recovery = {"video-refresh", "video-jpeg"}
    async for msg in ws:
        # A paste header is followed immediately by bounded binary chunks.
        # Any other command (including loss of control) cancels the partial paste.
        if msg.type == WSMsgType.BINARY:
            if upload is None:
                if inputs and enabled:
                    inputs.packet(ws, msg.data)
                continue
            if not 0 < len(msg.data) <= CLIPBOARD_CHUNK or len(upload) + len(msg.data) > size:
                upload = None
                await ws.send_str("clipboard-unavailable")
                continue
            upload.extend(msg.data)
            if len(upload) == size:
                await paste(ws, proc, kind, upload)
                upload = None
            continue
        upload = None
        if msg.type != WSMsgType.TEXT or len(msg.data.encode()) > (CLIPBOARD_CHUNK + 6 if clipboard else 1024):
            break
        command = None
        if msg.data == "audio-on":
            await sound.start(HELPER)
        elif msg.data == "audio-off":
            await sound.stop()
        elif msg.data in ("ack", "release"):
            command = msg.data
        elif msg.data.startswith("camera-on "):
            if inputs and enabled:
                await inputs.start(ws, "camera", msg.data.removeprefix("camera-on "))
            else:
                await ws.send_str("camera-unavailable")
        elif msg.data in ("microphone-on", "camera-on", "microphone-off", "camera-off"):
            name, action = msg.data.split("-")
            if inputs and action == "off":
                await inputs.stop(ws, name)
            elif inputs and enabled:
                await inputs.start(ws, name)
            else:
                await ws.send_str(name + "-unavailable")
        elif msg.data in ("video-refresh", "video-jpeg"):
            if msg.data in recovery:
                command = msg.data
                recovery.remove(command)
                if command == "video-jpeg":
                    recovery.clear()
        elif not view_only:
            if msg.data in ("control", "watch"):
                enabled = msg.data == "control"
                command = "focus" if enabled else "release"
                if not enabled and inputs:
                    await inputs.stop(ws)
            elif enabled and msg.data == "copy":
                if clipboard:
                    command = "copy"
            elif enabled and msg.data.startswith("paste "):
                # Compatibility with the original text-only viewer.
                if clipboard:
                    await paste(ws, proc, "text", msg.data[6:].encode())
            elif enabled and len(msg.data) <= 1024:
                message = json.loads(msg.data)
                if isinstance(message, list) and message[:1] == ["paste"]:
                    if (clipboard and len(message) == 3 and message[1] in ("text", "png") and
                            type(message[2]) is int and 0 < message[2] <= CLIPBOARD_LIMIT):
                        _, kind, size = message
                        upload = bytearray()
                    else:
                        await ws.send_str("clipboard-unavailable")
                else:
                    command = input_command(message, window=window)
        if command:
            proc.stdin.write((command + "\n").encode("ascii"))
            await proc.stdin.drain()


async def stream(ws, xid, fps, height, codec, view_only, cursor, metrics, allow_audio,
                 clipboard, inputs, revoked=None):
    flags = ["cursor"] if cursor else []
    if metrics:
        flags.append("metrics")
    sound = audio.Audio(ws, xid, allow_audio)
    proc = await asyncio.create_subprocess_exec(
        HELPER, xid, str(fps), str(height), codec, *flags, stdin=PIPE, stdout=PIPE)
    tasks = [asyncio.create_task(send_video(ws, proc, sound, inputs)),
             asyncio.create_task(receive_controls(ws, proc, view_only, sound,
                                                  not xid.startswith("m"), clipboard, inputs))]
    try:
        await asyncio.wait(tasks + ([revoked] if revoked else []), return_when=asyncio.FIRST_COMPLETED)
    finally:
        for task in tasks:
            task.cancel()
        results = await asyncio.gather(*tasks, return_exceptions=True)
        await asyncio.gather(sound.stop(), inputs.stop(ws))
        proc.stdin.close()  # EOF releases pressed keys, buttons and the named pixmap.
        try:
            await asyncio.wait_for(proc.communicate(), 2)
        except asyncio.TimeoutError:
            proc.kill()
            await proc.communicate()
        if revoked and revoked.done():
            await ws.close(code=4001, message=b"Session ended")
        elif not ws.closed:
            failed = proc.returncode != 0 or any(isinstance(r, ValueError) for r in results)
            await ws.close(code=1011 if failed else 1000, message=b"Source stopped")


class Gateway:
    def __init__(self, token, pinned=None, view_only=False, software=False, allow_audio=True,
                 *, proxy_origins=(), pam_origin=None, fps=30, height=1080, clipboard=True,
                 microphone=True, camera=True):
        self.token = token
        self.pinned = pinned
        self.view_only = view_only
        self.clipboard = clipboard and not view_only
        self.inputs = devices.Devices(microphone and not view_only, camera and not view_only)
        self.software = software
        self.allow_audio = allow_audio and audio.available()
        self.proxy_origins = proxy_origins
        self.password = auth.PasswordLogin(pam_origin)
        self.defaults = {"fps": fps, "height": height}
        self.thumbnails = asyncio.Semaphore(2)
        self.sockets = {}

    def authorized(self, request, value):
        return isinstance(value, str) and (
            secrets.compare_digest(value.encode(), self.token.encode()) or
            self.password.authorized(request, value))

    @web.middleware
    async def check_origin(self, request, handler):
        # A local TLS proxy must preserve Host. Never infer trust from forwarded headers.
        host = request.host
        origin = f"{request.scheme}://{host}"
        if not request.secure and f"https://{host}" in self.proxy_origins:
            if request.remote not in ("127.0.0.1", "::1"):
                raise web.HTTPForbidden()
            origin = f"https://{host}"
        elif not request.secure:
            local = request.transport.get_extra_info("sockname")[0]
            if host.partition(":")[0] not in (local, "localhost"):
                raise web.HTTPForbidden()
        origins = request.headers.getall("Origin", [])
        if (origins or request.path == "/stream") and origins != [origin]:
            raise web.HTTPForbidden()
        request["origin"] = origin
        return await handler(request)

    async def api(self, request):
        if not self.authorized(request, request.headers.get("Authorization", "").removeprefix("Bearer ")):
            raise web.HTTPUnauthorized()
        if request.path == "/api/sources":
            items = await sources(self.pinned, bounds=request.query.get("bounds") == "1")
            return web.json_response({"items": list(items.values()), "host": socket.gethostname(),
                                      "viewOnly": self.view_only, "pinned": bool(self.pinned),
                                      "typedKeys": True, "clientLayout": True, "resize": not self.view_only,
                                      "audio": self.allow_audio, "clipboard": self.clipboard,
                                      "inputs": sorted(self.inputs.allowed),
                                      "cameraVP8": "camera" in self.inputs.allowed,
                                      "clipboardLimit": CLIPBOARD_LIMIT if self.clipboard else 0,
                                      "metrics": True, "defaults": self.defaults})
        xid = request.match_info["xid"]
        async with self.thumbnails:
            item = (await sources(self.pinned)).get(xid)
            if not item:
                raise web.HTTPNotFound()
            if request.method == "POST":
                if self.view_only or item["kind"] != "window":
                    raise web.HTTPForbidden()
                await run("wmctrl", "-ia", xid)
                return web.Response(status=204)
            if not item["visible"]:
                raise web.HTTPConflict()
            data = await run(HELPER, xid, "1", "225", "preview")
            return web.Response(body=data[5:], content_type="image/jpeg")

    async def socket(self, request):
        limit = CLIPBOARD_CHUNK + 7 if self.clipboard else 1024
        for name, size in devices.PACKETS.values():
            if name in self.inputs.allowed:
                limit = max(limit, size + 2)  # Packet tag and aiohttp's exclusive bound.
        ws = web.WebSocketResponse(heartbeat=15, max_msg_size=limit, compress=False)
        await ws.prepare(request)
        self.sockets[ws] = asyncio.current_task()
        try:
            # Authenticate before starting an X11 worker. Never put secrets in a query string.
            raw = await ws.receive_str(timeout=5)
            if len(raw) > 1024:
                return await self.reject(ws)
            hello = json.loads(raw)
            if not isinstance(hello, dict) or not self.authorized(request, hello.get("token")):
                return await self.reject(ws)
            revoked = self.password.sessions.get(hello["token"])
            xid = hello.get("id")
            if not isinstance(xid, str) or xid not in await sources(self.pinned):
                return await self.reject(ws)
            fps, height = hello.get("fps"), hello.get("height")
            if (type(fps) is not int or fps not in FPS or
                    type(height) is not int or height not in HEIGHTS):
                return await self.reject(ws)
            codec = "x264" if self.software else "auto"
            if hello.get("jpeg") is True:
                codec, fps = "jpeg", min(fps, 15)
            await stream(ws, xid, fps, height, codec, self.view_only, hello.get("cursor") is True,
                         hello.get("metrics") is True, self.allow_audio, self.clipboard, self.inputs, revoked)
        except (ValueError, TypeError, asyncio.TimeoutError, web.HTTPException):
            return await self.reject(ws)
        finally:
            self.sockets.pop(ws)
        return ws

    async def reject(self, ws):
        await ws.close(code=1008, message=b"Check access key or refresh sources")
        return ws

    async def shutdown(self, app):
        for token in list(self.password.sessions):
            self.password.revoke(token)
        for ws in list(self.sockets):
            await ws.close(code=1001, message=b"Server stopped")
        # Older aiohttp versions stop tracking disconnected requests while
        # their workers are still releasing X11 input and draining the pipes.
        if self.sockets:
            await asyncio.wait(list(self.sockets.values()), timeout=3)

    def app(self):
        app = web.Application(middlewares=[headers, self.check_origin])
        app.on_shutdown.append(self.shutdown)
        app.router.add_get("/", asset)
        app.router.add_get(r"/{name:app\.js|style\.css|mark\.svg}", asset)
        app.router.add_get(r"/{name:manifest\.webmanifest|sw\.js|icon-(?:192|512)\.png}", asset)
        app.router.add_get("/api/auth", self.password.methods)
        app.router.add_post("/api/login", self.password.login)
        app.router.add_post("/api/logout", self.password.logout)
        app.router.add_get("/api/sources", self.api)
        app.router.add_get("/api/preview/{xid}", self.api)
        app.router.add_post("/api/restore/{xid}", self.api)
        app.router.add_get("/stream", self.socket)
        return app


def service_link():
    runtime = os.environ.get("XDG_RUNTIME_DIR")
    if not runtime:
        sys.exit("XDG_RUNTIME_DIR is missing. Run inside your user session.")
    return Path(runtime) / "xshare/link"


def notify_ready():
    address = os.environ.get("NOTIFY_SOCKET")
    if address:
        if address.startswith("@"):
            address = "\0" + address[1:]
        with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as sock:
            sock.sendto(b"READY=1", address)


async def serve(args, tls):
    token = secrets.token_urlsafe(24)
    gateway = Gateway(token, args.window, args.view_only, args.software, not args.no_audio,
                      proxy_origins=args.proxy_origins, pam_origin=args.pam_origin,
                      fps=args.fps, height=args.height, clipboard=not args.no_clipboard,
                      microphone=not args.no_microphone, camera=not args.no_camera)
    host = socket.gethostname() if args.bind.is_unspecified else args.bind
    base = f"{'https' if tls else 'http'}://{host}:{args.port}"
    url = f"{args.proxy_origins[0] if args.proxy_origins else base}/#{token}"
    # aiohttp 3.8 accepts shutdown_timeout only on the site.
    runner_timeout = "shutdown_timeout" in inspect.signature(web.BaseRunner).parameters
    timeout = {"shutdown_timeout": 3}
    runner = web.AppRunner(gateway.app(), access_log=None, **(timeout if runner_timeout else {}))
    await runner.setup()
    watch = link = None
    stopped = asyncio.Event()
    for sig in (signal.SIGTERM, signal.SIGINT):
        asyncio.get_running_loop().add_signal_handler(sig, stopped.set)
    try:
        await web.TCPSite(runner, str(args.bind), args.port, ssl_context=tls,
                          **({} if runner_timeout else timeout)).start()
        if args.action == "service":
            # Keep one connection to this X server. LXDE can log out while systemd
            # and SSH sessions survive, and the next desktop can reuse DISPLAY.
            watch = await asyncio.create_subprocess_exec(HELPER, "watch", stdout=PIPE)
            if await watch.stdout.readline() != b"ready\n":
                raise web.HTTPServiceUnavailable()
            path = service_link()
            path.parent.mkdir(mode=0o700, exist_ok=True)
            with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as temp:
                temp.write(url + "\n")
            os.replace(temp.name, path)
            link = path
            notify_ready()
            print(f"Listening on {base}. Run xshare link to get the private URL.", flush=True)
            tasks = [asyncio.create_task(stopped.wait()), asyncio.create_task(watch.wait())]
            try:
                await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
            finally:
                for task in tasks:
                    task.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)
        else:
            print(f"Open this private link in Chrome\n\n  {url}\n\n"
                  "Keep the link private. Ctrl+C stops sharing and invalidates the key.", flush=True)
            await stopped.wait()
    finally:
        if link:
            link.unlink(missing_ok=True)
        if watch and watch.returncode is None:
            watch.terminate()
            await watch.wait()
        await runner.cleanup()


def main():
    args = parse_args()
    if args.action == "link":
        try:
            print(service_link().read_text().strip())
        except FileNotFoundError:
            sys.exit("No service link. Check systemctl --user status xshare.service.")
        return
    tls = None
    if args.cert:
        tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        tls.load_cert_chain(args.cert, args.key)
    if args.pam_origin and args.action != "list":
        try:
            auth.check_installation()
        except ValueError as exc:
            sys.exit(str(exc))
    if args.action == "check-config":
        print("Configuration OK")
        return
    items = asyncio.run(sources(args.window))
    if args.window and not items:
        sys.exit("Window not found. Run xshare list for available windows.")
    if args.action == "list":
        for item in items.values():
            state = "visible" if item["visible"] else "hidden"
            print(f"{item['id']:<12} {item['width']:>4}×{item['height']:<4}  {state:<7} "
                  f"{item['app']}  {item['name']}".replace("\x1b", ""))
        return
    asyncio.run(serve(args, tls))


if __name__ == "__main__":
    try:
        main()
    except web.HTTPServiceUnavailable:
        sys.exit("Unable to read the X11 desktop.")
    except OSError as exc:
        sys.exit(str(exc))

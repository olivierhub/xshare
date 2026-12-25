"""Small single-user web gateway. All X11 work stays in short-lived worker processes."""
import argparse
import asyncio
import ipaddress
import json
from pathlib import Path
import secrets
import socket
import ssl
import sys
import unicodedata

from aiohttp import web, WSMsgType
import audio

BASE = Path(__file__).resolve().parent
HELPER = BASE / "xshare-capture"
PIPE = asyncio.subprocess.PIPE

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
    return web.FileResponse(BASE / "web" / name)


def input_command(message):
    if not isinstance(message, list) or not message:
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


async def send_video(ws, proc, sound):
    while True:
        length = int.from_bytes(await proc.stdout.readexactly(4), "big")
        if not 1 < length <= 32 * 1024 * 1024:
            raise ValueError("Invalid frame")
        packet = await proc.stdout.readexactly(length)
        if packet[0] == 0:
            if packet[1:] == b"paused":
                await sound.stop()
            await ws.send_str(packet[1:].decode("ascii"))
        else:
            await ws.send_bytes(packet)


async def receive_controls(ws, proc, view_only, sound):
    enabled = False
    async for msg in ws:
        if msg.type != WSMsgType.TEXT:
            break
        command = None
        if msg.data == "audio-on":
            await sound.start(HELPER)
        elif msg.data == "audio-off":
            await sound.stop()
        elif msg.data in ("ack", "release"):
            command = msg.data
        elif not view_only:
            if msg.data in ("control", "watch"):
                enabled = msg.data == "control"
                command = "focus" if enabled else "release"
            elif enabled:
                command = input_command(json.loads(msg.data))
        if command:
            proc.stdin.write((command + "\n").encode("ascii"))
            await proc.stdin.drain()


async def stream(ws, xid, fps, height, codec, view_only, cursor, metrics, allow_audio):
    flags = ["cursor"] if cursor else []
    if metrics:
        flags.append("metrics")
    sound = audio.Audio(ws, xid, allow_audio)
    proc = await asyncio.create_subprocess_exec(
        HELPER, xid, str(fps), str(height), codec, *flags, stdin=PIPE, stdout=PIPE)
    tasks = [asyncio.create_task(send_video(ws, proc, sound)),
             asyncio.create_task(receive_controls(ws, proc, view_only, sound))]
    try:
        await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
    finally:
        for task in tasks:
            task.cancel()
        results = await asyncio.gather(*tasks, return_exceptions=True)
        await sound.stop()
        proc.stdin.close()  # EOF releases pressed keys, buttons and the named pixmap.
        try:
            await asyncio.wait_for(proc.communicate(), 2)
        except asyncio.TimeoutError:
            proc.kill()
            await proc.communicate()
        if not ws.closed:
            failed = proc.returncode != 0 or any(isinstance(r, ValueError) for r in results)
            await ws.close(code=1011 if failed else 1000, message=b"Source stopped")


class Gateway:
    def __init__(self, token, pinned=None, view_only=False, software=False, allow_audio=True):
        self.token = token
        self.pinned = pinned
        self.view_only = view_only
        self.software = software
        self.allow_audio = allow_audio and audio.available()
        self.thumbnails = asyncio.Semaphore(2)
        self.sockets = set()

    def authorized(self, value):
        return isinstance(value, str) and secrets.compare_digest(value.encode(), self.token.encode())

    async def api(self, request):
        if not self.authorized(request.headers.get("Authorization", "").removeprefix("Bearer ")):
            raise web.HTTPUnauthorized()
        if request.path == "/api/sources":
            items = await sources(self.pinned, bounds=request.query.get("bounds") == "1")
            return web.json_response({"items": list(items.values()), "host": socket.gethostname(),
                                      "viewOnly": self.view_only, "pinned": bool(self.pinned),
                                      "typedKeys": True, "clientLayout": True,
                                      "audio": self.allow_audio, "metrics": True})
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
        if request.headers.get("Origin") != f"{request.scheme}://{request.host}":
            raise web.HTTPForbidden()
        ws = web.WebSocketResponse(heartbeat=15, max_msg_size=1024, compress=False)
        await ws.prepare(request)
        self.sockets.add(ws)
        try:
            # Authenticate before starting an X11 worker. Never put secrets in a query string.
            hello = await ws.receive_json(timeout=5)
            if not isinstance(hello, dict) or not self.authorized(hello.get("token")):
                return await self.reject(ws)
            xid = hello.get("id")
            if not isinstance(xid, str) or xid not in await sources(self.pinned):
                return await self.reject(ws)
            fps, height = hello.get("fps"), hello.get("height")
            if (type(fps) is not int or fps not in (15, 30, 60) or
                    type(height) is not int or height not in (720, 1080, 1440, 2160)):
                return await self.reject(ws)
            codec = "x264" if self.software else "auto"
            if hello.get("jpeg") is True:
                codec, fps = "jpeg", min(fps, 15)
            await stream(ws, xid, fps, height, codec, self.view_only, hello.get("cursor") is True,
                         hello.get("metrics") is True, self.allow_audio)
        except (ValueError, TypeError, asyncio.TimeoutError, web.HTTPException):
            return await self.reject(ws)
        finally:
            self.sockets.discard(ws)
        return ws

    async def reject(self, ws):
        await ws.close(code=1008, message=b"Check access key or refresh sources")
        return ws

    async def shutdown(self, app):
        for ws in list(self.sockets):
            await ws.close(code=1001, message=b"Server stopped")

    def app(self):
        app = web.Application(middlewares=[headers])
        app.on_shutdown.append(self.shutdown)
        app.router.add_get("/", asset)
        app.router.add_get(r"/{name:app\.js|style\.css|mark\.svg}", asset)
        app.router.add_get("/api/sources", self.api)
        app.router.add_get("/api/preview/{xid}", self.api)
        app.router.add_post("/api/restore/{xid}", self.api)
        app.router.add_get("/stream", self.socket)
        return app


def main():
    parser = argparse.ArgumentParser(prog="./xshare", description="Share existing X11 windows in a browser")
    parser.add_argument("action", choices=["serve", "list"], nargs="?", default="serve")
    parser.add_argument("--window", type=lambda x: hex(int(x, 0)), help="Limit the picker to an X window ID")
    parser.add_argument("--view-only", action="store_true", help="Disable all remote input and window activation")
    parser.add_argument("--software", action="store_true", help="Skip hardware encoding")
    parser.add_argument("--no-audio", action="store_true", help="Disable host playback streaming")
    parser.add_argument("--bind", type=ipaddress.IPv4Address, default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--cert", help="TLS certificate chain (PEM)")
    parser.add_argument("--key", help="TLS private key (PEM)")
    args = parser.parse_args()
    if not 1 <= args.port <= 65535:
        parser.error("Choose a port from 1 to 65535.")
    if bool(args.cert) != bool(args.key) or (not args.cert and not args.bind.is_loopback):
        parser.error("Use --cert and --key together. TLS is required outside loopback.")
    tls = None
    if args.cert:
        tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        tls.load_cert_chain(args.cert, args.key)
    items = asyncio.run(sources(args.window))
    if args.window and not items:
        parser.error("Window not found. Run ./xshare list for available windows.")
    if args.action == "list":
        for item in items.values():
            state = "visible" if item["visible"] else "hidden"
            print(f"{item['id']:<12} {item['width']:>4}×{item['height']:<4}  {state:<7} "
                  f"{item['app']}  {item['name']}".replace("\x1b", ""))
        return
    token = secrets.token_urlsafe(24)
    gateway = Gateway(token, args.window, args.view_only, args.software, not args.no_audio)
    host = socket.gethostname() if args.bind.is_unspecified else args.bind
    url = f"{'https' if tls else 'http'}://{host}:{args.port}/#{token}"
    def ready(_):
        print(f"Open this private link in Chrome\n\n  {url}\n\n"
              "Keep the link private. Ctrl+C stops sharing and invalidates the key.", flush=True)
    web.run_app(gateway.app(), host=str(args.bind), port=args.port, ssl_context=tls,
                print=ready, access_log=None, shutdown_timeout=3)


if __name__ == "__main__":
    try:
        main()
    except web.HTTPServiceUnavailable:
        sys.exit("Unable to read the X11 desktop.")
    except OSError as exc:
        sys.exit(str(exc))

"""Optional password sign-in for a single private HTTPS proxy origin."""
import asyncio
import os
from pathlib import Path
import secrets
import time

from aiohttp import web

HELPER = Path(__file__).resolve().with_name("xshare-pam")
RUNNER = "/usr/bin/systemd-run"
LIFETIME = 8 * 60 * 60


def check_installation():
    if not os.getuid() or os.getuid() != os.geteuid():
        raise ValueError("PAM sign-in requires a normal desktop user.")
    if not all(os.access(path, os.X_OK) for path in (RUNNER, HELPER)):
        raise ValueError("PAM sign-in requires systemd-run and the xshare-pam helper.")
    if not Path("/etc/pam.d/xshare").is_file():
        raise ValueError("Missing /etc/pam.d/xshare PAM policy.")


async def verify(password):
    # Keep NoNewPrivileges on the gateway and capture workers. Only this
    # short-lived user unit needs PAM's normal unix_chkpwd privileges.
    proc = await asyncio.create_subprocess_exec(
        RUNNER, "--user", "--pipe", "--wait", "--collect", "--quiet",
        "-p", "RuntimeMaxSec=15s", "-p", "TimeoutStopSec=1s", "-p", "LimitCORE=0",
        HELPER, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL)
    try:
        output, _ = await asyncio.wait_for(proc.communicate(password), 20)
    finally:
        if proc.returncode is None:
            proc.kill()
            await proc.wait()
    return proc.returncode == 0 and output == b"OK\n"


class PasswordLogin:
    def __init__(self, origin):
        self.origin = origin
        self.sessions = {}
        self.attempts = []
        self.busy = False

    def enabled(self, request):
        return self.origin is not None and request["origin"] == self.origin

    def authorized(self, request, token):
        return self.enabled(request) and token in self.sessions

    def revoke(self, token):
        if token in self.sessions:
            self.sessions.pop(token).set_result(None)

    async def logout(self, request):
        if not self.enabled(request) or request.headers.get("Origin") != self.origin:
            raise web.HTTPForbidden()
        self.revoke(request.headers.get("Authorization", "").removeprefix("Bearer "))
        return web.Response(status=204)

    async def methods(self, request):
        return web.json_response({"pam": self.enabled(request)})

    async def login(self, request):
        if not self.enabled(request):
            raise web.HTTPNotFound()
        if request.headers.get("Origin") != self.origin:
            raise web.HTTPForbidden()
        # A single UTF-8 password. Don't parse, trim or truncate credentials.
        if (request.headers.get("Content-Type") != "application/octet-stream" or
                "Content-Encoding" in request.headers or
                not 1 <= (request.content_length or 0) <= 512):
            raise web.HTTPBadRequest()
        password = await request.read()
        if b"\0" in password:
            raise web.HTTPBadRequest()

        # All clients share the same target account, including behind a proxy.
        now = time.monotonic()
        self.attempts = [t for t in self.attempts if now - t < 60]
        if self.busy or len(self.attempts) >= 5:
            raise web.HTTPTooManyRequests()
        self.attempts.append(now)
        self.busy = True
        try:
            if not await verify(password):
                raise web.HTTPUnauthorized()
        except (OSError, asyncio.TimeoutError):
            raise web.HTTPServiceUnavailable() from None
        finally:
            self.busy = False

        if len(self.sessions) >= 32:
            self.revoke(next(iter(self.sessions)))
        token = secrets.token_urlsafe(24)
        # All streams for this session also wait on this future.
        loop = asyncio.get_running_loop()
        revoked = self.sessions[token] = loop.create_future()
        timer = loop.call_later(LIFETIME, self.revoke, token)
        revoked.add_done_callback(lambda _: timer.cancel())
        return web.json_response({"token": token})

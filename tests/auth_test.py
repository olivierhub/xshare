"""Exercise gateway authorization without touching any host account or display."""
import asyncio
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

from aiohttp.test_utils import TestClient, TestServer

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import auth
import server

MESH = "https://desktop.mesh.example:8765"
OTHER = "https://share.example.org"
HOST = {"Host": MESH.split("//")[1]}
LOGIN = HOST | {"Origin": MESH}
PASSWORD = "  é#example ".encode()


class LoginTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.gateway = server.Gateway("key", proxy_origins=[MESH, OTHER], pam_origin=MESH,
                                      allow_audio=False)
        self.client = TestClient(TestServer(self.gateway.app()))
        self.addAsyncCleanup(self.client.close)
        await self.client.start_server()
        verify = patch.object(auth, "verify", return_value=True)
        sources = patch.object(server, "sources", return_value={"m1": {"id": "m1"}})
        self.verify = verify.start()
        self.addCleanup(verify.stop)
        sources.start()
        self.addCleanup(sources.stop)

    async def login(self):
        response = await self.client.post("/api/login", data=PASSWORD, headers=LOGIN)
        self.assertEqual(response.status, 200)
        self.assertEqual(response.headers["Cache-Control"], "no-store")
        token = (await response.json())["token"]
        self.assertNotEqual(token, self.gateway.token)
        self.verify.assert_awaited_with(PASSWORD)
        return token

    async def sources(self, token, headers=HOST):
        response = await self.client.get("/api/sources", headers=headers | {
            "Authorization": "Bearer " + token})
        return response.status

    async def test_only_selected_proxy(self):
        other = {"Host": OTHER.split("//")[1], "Origin": OTHER}
        for headers, status in (
            ({}, 404), (other, 404), (HOST, 403), (HOST | {"Origin": OTHER}, 403),
            ({"X-Forwarded-Host": HOST["Host"], "X-Forwarded-Proto": "https"}, 404),
            (LOGIN | {"Content-Type": "text/plain"}, 400),
        ):
            response = await self.client.post("/api/login", headers=headers, data=PASSWORD)
            self.assertEqual(response.status, status)
        for data in (b"", b"zero\0byte", b"x" * 513):
            response = await self.client.post("/api/login", headers=LOGIN, data=data)
            self.assertEqual(response.status, 400)
        for headers in ({}, other, HOST):
            response = await self.client.get("/api/auth", headers=headers)
            self.assertEqual(await response.json(), {"pam": headers == HOST})
        self.gateway.password.origin = None
        response = await self.client.post("/api/login", headers=LOGIN, data=PASSWORD)
        self.assertEqual(response.status, 404)
        self.verify.assert_not_awaited()

    async def test_sessions(self):
        first, second = await self.login(), await self.login()
        self.assertNotEqual(first, second)
        self.assertEqual(await self.sources(first), 200)
        other = {"Host": OTHER.split("//")[1]}
        for headers in ({}, other):
            self.assertEqual(await self.sources(first, headers), 401)
            self.assertEqual(await self.sources("key", headers), 200)
        async with self.client.ws_connect("/stream", headers=other, origin=OTHER) as ws:
            await ws.send_json(dict(id="m1", token=first, fps=15, height=720))
            self.assertEqual((await ws.receive()).data, 1008)
        headers = {"Authorization": "Bearer " + first}
        response = await self.client.post("/api/logout", headers=headers | HOST)
        self.assertEqual(response.status, 403)
        self.assertEqual(await self.sources(first), 200)
        response = await self.client.post("/api/logout", headers=headers | LOGIN)
        self.assertEqual(response.status, 204)
        self.assertEqual(await self.sources(first), 401)
        self.assertEqual(await self.sources(second), 200)

    async def test_expiry(self):
        with patch.object(auth, "LIFETIME", .05):
            token = await self.login()
        self.assertEqual(await self.sources(token), 200)
        await asyncio.sleep(.1)
        self.assertEqual(await self.sources(token), 401)
        self.assertEqual(await self.sources("key"), 200)

    async def test_throttle_and_failure(self):
        self.verify.side_effect = [OSError(), TimeoutError(), False, False, False]
        for status in (503, 503, 401, 401, 401, 429):
            response = await self.client.post("/api/login", headers=LOGIN, data=PASSWORD)
            self.assertEqual(response.status, status)
            self.assertNotIn(PASSWORD, await response.read())
        self.assertFalse(self.gateway.password.sessions)
        self.assertEqual(self.verify.await_count, 5)
        self.assertEqual(await self.sources("key"), 200)


if __name__ == "__main__":
    unittest.main()

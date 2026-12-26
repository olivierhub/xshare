"""One private pipe per browser input, published to PipeWire and optional V4L2 outputs."""
import asyncio
import os
from pathlib import Path
import struct

import audio

HELPER = Path(__file__).resolve().with_name("xshare-devices")
PACKETS = {8: ("microphone", 4096), 9: ("camera", 1024 * 1024)}
CAMERA_MODES = {f"vp8 {size} {fps}" for size in ("320x240", "640x480", "1280x720", "1920x1080")
                for fps in (15, 30)}


class Device:
    def __init__(self, ws, name, pool, mode):
        self.ws, self.name, self.pool = ws, name, pool
        self.mode = mode
        self.need_keyframe = bool(mode)
        self.pipe = None
        self.task = asyncio.create_task(self.run())
        self.task.add_done_callback(self.finished)

    def finished(self, task):
        # Also runs if Control was released before the task first ran.
        if self.pool.get(self.name) is self:
            del self.pool[self.name]

    async def run(self):
        proc = None
        try:
            proc = await asyncio.create_subprocess_exec(
                HELPER, self.name, *self.mode.split(), stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.DEVNULL)
            status = await asyncio.wait_for(proc.stdout.readline(), 4)
            if status in (b"ready\n", b"ready-v4l2\n", b"ready-pending\n"):
                self.pipe = proc.stdin
                await self.ws.send_str(self.name + "-" + status.decode().strip())
                await proc.wait()
        except (OSError, asyncio.TimeoutError):
            pass
        finally:
            self.pipe = None
            if proc:
                await audio.finish(proc)
        if not self.ws.closed:
            try:
                await self.ws.send_str(self.name + "-unavailable")
            except ConnectionError:
                pass

    def write(self, payload):
        # Never block keyboard events. After dropping a VP8 reference frame,
        # skip dependent frames until the next keyframe (low bit clear).
        if not self.pipe or self.pipe.is_closing() or self.pipe.transport.get_write_buffer_size() >= 8192:
            self.need_keyframe = bool(self.mode)
            return
        if self.need_keyframe and payload[0] & 1:
            return
        self.need_keyframe = False
        self.pipe.write(struct.pack("!I", len(payload)) + payload)


class Devices:
    def __init__(self, microphone, camera):
        self.allowed = {name for name, enabled in (("microphone", microphone), ("camera", camera))
                        if enabled and os.access(HELPER, os.X_OK)}
        self.active = {}

    async def start(self, ws, name, mode=""):
        if name not in self.allowed or (mode and (name != "camera" or mode not in CAMERA_MODES)):
            await ws.send_str(name + "-unavailable")
        elif name in self.active:
            if self.active[name].ws is not ws:
                await ws.send_str(name + "-busy")
        else:
            self.active[name] = Device(ws, name, self.active, mode)

    def packet(self, ws, data):
        if not data or data[0] not in PACKETS:
            return
        name, limit = PACKETS[data[0]]
        device = self.active.get(name)
        if device and device.ws is ws and 1 < len(data) <= limit + 1:
            device.write(data[1:])

    async def stop(self, ws, name=None):
        tasks = [d.task for d in self.active.values()
                 if d.ws is ws and (name is None or name == d.name)]
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)

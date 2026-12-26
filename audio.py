"""Optional host playback monitoring. Each output gets a small, independent Opus stream."""
import asyncio
import ctypes as c
import json
import os
from pathlib import Path
import shutil
import struct
import subprocess

RATE = 48000
SAMPLES = 960  # 20 ms of stereo PCM
PCM_BYTES = SAMPLES * 2 * 2
MAX_STREAMS = 8

try:
    opus = c.CDLL("libopus.so.0")
    opus.opus_encoder_create.argtypes = [c.c_int, c.c_int, c.c_int, c.POINTER(c.c_int)]
    opus.opus_encoder_create.restype = c.c_void_p
    opus.opus_encode.argtypes = [c.c_void_p, c.c_char_p, c.c_int, c.c_void_p, c.c_int]
    opus.opus_encode.restype = c.c_int
    opus.opus_encoder_destroy.argtypes = [c.c_void_p]
    opus.opus_encoder_destroy.restype = None
except (OSError, AttributeError):
    opus = None


def available():
    return bool(opus and shutil.which("pactl") and shutil.which("parec"))


def belongs(pid, owner):
    # Browsers and games can run audio in a child process.
    for _ in range(32):
        if pid <= 1:
            return False
        if pid == owner:
            return True
        try:
            stat = Path(f"/proc/{pid}/stat").read_bytes()
            pid = int(stat.rsplit(b")", 1)[1].split()[1])
        except (OSError, ValueError, IndexError):
            return False
    return False


def pactl(kind):
    return json.loads(subprocess.check_output(
        ["pactl", "-f", "json", "list", kind], timeout=3, stderr=subprocess.DEVNULL))


def outputs(owner):
    if owner is None:  # Only an explicitly selected monitor can use the full mix.
        return {0: ("@DEFAULT_MONITOR@", None)}
    sinks = None
    result = {}
    for stream in pactl("sink-inputs"):
        pid = stream["properties"].get("application.process.id", "")
        if not str(pid).isdigit() or not belongs(int(pid), owner):
            continue
        if sinks is None:
            sinks = {s["index"]: s["monitor_source"] for s in pactl("sinks")}
        device = sinks.get(stream["sink"])
        if device:
            index = stream["index"]
            result[index] = (device, index)
            if len(result) == MAX_STREAMS:
                break
    return result


async def finish(proc):
    if proc.returncode is None:
        try:
            proc.terminate()
        except ProcessLookupError:
            pass
    try:
        await asyncio.wait_for(proc.communicate(), 1)
    except asyncio.TimeoutError:
        proc.kill()
        await proc.communicate()


async def capture(ws, channel, device, index):
    cmd = ["parec", "--raw", "--format=s16le", "--rate=48000", "--channels=2",
           "--latency-msec=30", "--client-name=Xshare", f"--device={device}"]
    if index is not None:
        cmd.append(f"--monitor-stream={index}")
    proc = await asyncio.create_subprocess_exec(*cmd, stdout=asyncio.subprocess.PIPE,
                                                stderr=asyncio.subprocess.DEVNULL, limit=PCM_BYTES * 3)
    encoder = None
    try:
        encoder = opus.opus_encoder_create(RATE, 2, 2049, None)  # OPUS_APPLICATION_AUDIO
        if not encoder:
            raise OSError("Opus initialization failed")
        buf = c.create_string_buffer(4000)
        prefix = struct.pack("!BI", 5, channel)
        while True:
            pcm = await proc.stdout.readexactly(PCM_BYTES)
            size = opus.opus_encode(encoder, pcm, SAMPLES, buf, len(buf))
            if size < 0:
                raise OSError("Opus encoding failed")
            await ws.send_bytes(prefix + buf[:size])
    finally:
        if encoder:
            opus.opus_encoder_destroy(encoder)
        await finish(proc)


async def wait_for_change(watcher):
    # Wake promptly when an app starts playback, even if it was silent when
    # sound was enabled. Periodically recheck ownership and recorder health.
    if not watcher:
        await asyncio.sleep(1)
        return
    async def changed():
        while line := await watcher.stdout.readline():
            if b"on sink-input " in line:
                return
        raise OSError("Playback subscription closed")

    try:
        await asyncio.wait_for(changed(), 3)
    except asyncio.TimeoutError:
        pass


async def relay(ws, owner):
    tasks = {}
    last = None
    watcher = None
    try:
        if owner is not None:
            watcher = await asyncio.create_subprocess_exec(
                "pactl", "subscribe", stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.DEVNULL, env={**os.environ, "LC_ALL": "C"})
        while True:
            active = await asyncio.to_thread(outputs, owner)
            for channel, (source, task) in list(tasks.items()):
                if source != active.get(channel) or task.done():
                    task.cancel()
                    await asyncio.gather(task, return_exceptions=True)
                    del tasks[channel]
                    await ws.send_bytes(struct.pack("!BI", 5, channel))
                    if source == active.get(channel):
                        raise OSError("Output monitor stopped")
            for channel, source in active.items():
                if channel not in tasks:
                    tasks[channel] = (source, asyncio.create_task(capture(ws, channel, *source)))
            state = "audio-playing" if tasks else "audio-waiting"
            if state != last:
                await ws.send_str(state)
                last = state
            await wait_for_change(watcher)
    except (OSError, subprocess.SubprocessError, ValueError, KeyError, TypeError):
        if not ws.closed:
            await ws.send_str("audio-unavailable")
    finally:
        for _, task in tasks.values():
            task.cancel()
        await asyncio.gather(*(task for _, task in tasks.values()), return_exceptions=True)
        if watcher:
            await finish(watcher)


class Audio:
    def __init__(self, ws, xid, enabled):
        self.ws, self.xid, self.enabled = ws, xid, enabled
        self.task = None

    async def start(self, helper):
        if self.task and not self.task.done():
            return
        if not self.enabled:
            await self.ws.send_str("audio-unavailable")
            return
        owner = None
        if not self.xid.startswith("m"):
            try:
                owner = int(await asyncio.to_thread(subprocess.check_output,
                            [helper, "pid", self.xid], timeout=3))
            except (OSError, subprocess.SubprocessError, ValueError):
                owner = -1
            if owner <= 1:
                await self.ws.send_str("audio-unavailable")
                return
        self.task = asyncio.create_task(relay(self.ws, owner))

    async def stop(self):
        if self.task:
            self.task.cancel()
            await asyncio.gather(self.task, return_exceptions=True)
            self.task = None

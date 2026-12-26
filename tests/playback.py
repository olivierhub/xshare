"""Isolated audio test. Use tests/audio.sh so no output is sent to physical speakers."""
import array
import math
import os
from pathlib import Path
import subprocess as sp
import sys
import tempfile
import time
import tkinter as tk

def signal(hz):
    raw = tempfile.TemporaryFile()
    samples = array.array("h", (int(8000*math.sin(2*math.pi*hz*i/48000)) for i in range(4800)))
    raw.write(samples.tobytes() * 450)
    raw.seek(0)
    return sp.Popen(["paplay", "--device=xshare_sink", "--raw", "--format=s16le",
                     "--rate=48000", "--channels=1"], stdin=raw)

def fixture():
    root = tk.Tk()
    root.title("Sound fixture")
    root.geometry("800x500")
    child = None
    def command(fd, _):
        nonlocal child
        line = sys.stdin.readline().strip()
        if line == "play":
            child = signal(440)
        else:
            if child:
                child.terminate()
                child.wait()
                child = None
            if line == "quit" or not line:
                root.destroy()
    root.tk.createfilehandler(sys.stdin, tk.READABLE, command)
    root.mainloop()

def test(devices=False):
    with tempfile.TemporaryDirectory() as runtime:
        # A private PipeWire server doesn't isolate kernel video devices.
        os.environ["XSHARE_V4L2"] = "1" if os.environ.get("XSHARE_TEST_V4L2") == "1" else "0"
        os.environ.update(XDG_RUNTIME_DIR=runtime, PIPEWIRE_RUNTIME_DIR=runtime,
                          XDG_CONFIG_HOME=runtime, XDG_STATE_HOME=runtime,
                          PULSE_SERVER=f"unix:{runtime}/pulse/native")
        os.environ.pop("PIPEWIRE_REMOTE", None)
        config = Path(runtime) / "wireplumber/wireplumber.conf.d"
        config.mkdir(parents=True)
        (config / "10-test.conf").write_text(
            "wireplumber.profiles = { main = { monitor.alsa = disabled monitor.bluez = disabled "
            "monitor.v4l2 = disabled monitor.libcamera = disabled } }\n")
        processes = []
        def start(*args, **kwargs):
            proc = sp.Popen(args, **kwargs)
            processes.append(proc)
            return proc
        try:
            start("pipewire", stderr=sp.DEVNULL)
            time.sleep(.4)
            start("wireplumber", stderr=sp.DEVNULL)
            start("pipewire-pulse", stderr=sp.DEVNULL)
            start("openbox", stdout=sp.DEVNULL, stderr=sp.DEVNULL)
            time.sleep(1)
            sp.check_call(["pactl", "load-module", "module-null-sink", "sink_name=xshare_sink"])
            sp.check_call(["pactl", "set-default-sink", "xshare_sink"])
            os.environ["PULSE_SINK"] = "xshare_sink"
            selected = start(sys.executable, __file__, "fixture", stdin=sp.PIPE)
            try:
                if not devices:
                    processes.append(signal(1000))  # a sibling, outside the selected app
                time.sleep(.6)
                gateway = start("./xshare", "--port", "18768", "--software", stdout=sp.PIPE)
                url = next(line.decode().strip() for line in gateway.stdout if b"http:" in line)
                script = "tests/devices.cjs" if devices else "tests/audio.cjs"
                browser = start("node", script, env={**os.environ, "XSHARE_URL":url},
                                stdout=sp.PIPE)
                for command in browser.stdout:
                    if command.strip() in (b"play", b"stop"):
                        selected.stdin.write(command)
                        selected.stdin.flush()
                    else:
                        print(command.decode().strip())
                assert browser.wait(timeout=5) == 0
            finally:
                selected.stdin.close()
                selected.wait(timeout=3)
        finally:
            for proc in reversed(processes):
                if proc.poll() is None:
                    proc.terminate()
                    proc.wait(timeout=3)

if __name__ == "__main__":
    assert os.environ["DISPLAY"] == os.environ["XSHARE_TEST"]
    assert not os.environ["DISPLAY"].startswith(":0")
    if sys.argv[1:] == ["fixture"]:
        fixture()
    else:
        test(sys.argv[1:] == ["devices"])

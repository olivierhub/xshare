"""Type on the French client Xvfb only, using real X keycodes."""
import ctypes as c
import os
import time

assert os.environ["DISPLAY"] == os.environ["CLIENT_TEST"] != os.environ["XSHARE_TEST"]
assert not os.environ["DISPLAY"].startswith(":0")
x11 = c.CDLL("libX11.so.6")
xtst = c.CDLL("libXtst.so.6")
x11.XOpenDisplay.restype = c.c_void_p
display = c.c_void_p(x11.XOpenDisplay(None))
assert display


def key(code, down):
    xtst.XTestFakeKeyEvent(display, code, down, 0)
    x11.XFlush(display)
    time.sleep(.025)


def type_keys(*codes):
    for code in codes:
        key(code, True)
        key(code, False)


key(50, True)                          # Shift
type_keys(24, 11)
key(50, False)
type_keys(24, 11, 25, 34, 65, 34, 26)  # aéz, dead circumflex + Space, then + e
key(108, True)                          # AltGr
type_keys(19, 26, 13, 14, 17, 15, 20, 21, 11, 12)
key(108, False)
type_keys(36)
x11.XCloseDisplay(display)

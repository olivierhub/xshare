PKGS = x11 xcomposite xext xdamage xfixes xrandr xtst xkbcommon libavcodec libavutil libswscale libturbojpeg
CFLAGS ?= -O2 -g
xshare-capture: native/capture.c native/video.c native/video.h native/input.c native/input.h
	$(CC) -std=c11 -D_POSIX_C_SOURCE=200809L $(CFLAGS) -Wall -Wextra $(shell pkg-config --cflags $(PKGS)) native/*.c -o $@ $(shell pkg-config --libs $(PKGS))

.PHONY: check
check: xshare-capture
	xvfb-run -a -s '-screen 0 1600x1000x24 -nolisten tcp' sh -c 'XSHARE_TEST="$$DISPLAY" python3 tests/check.py'
	xvfb-run -a -s '-screen 0 7680x2160x24 -nolisten tcp' sh -c 'XSHARE_TEST="$$DISPLAY" python3 tests/displays.py'

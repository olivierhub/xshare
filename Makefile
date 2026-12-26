PKGS = x11 xi xcomposite xext xdamage xfixes xrandr xres xrender xtst xkbcommon libavcodec libavutil libswscale libturbojpeg
DEVICE_PKGS = libpipewire-0.3 opus libturbojpeg libswscale libavcodec libavutil
CAPTURE = $(filter-out native/devices.c,$(wildcard native/*.c))
CFLAGS ?= -O2 -g
VERSION := $(shell awk '/^Version:/ {print $$2}' packaging/xshare.spec)
NAME := xshare-$(VERSION)
SOURCE := dist/$(NAME).tgz
LIBEXEC := $(DESTDIR)/usr/libexec/xshare
DOC := $(DESTDIR)/usr/share/doc/xshare
WEB := web/index.html web/app.js web/mark.svg web/style.css web/manifest.webmanifest web/sw.js web/icon-192.png web/icon-512.png

.PHONY: all
all: xshare-capture $(if $(shell pkg-config --exists $(DEVICE_PKGS) && echo yes),xshare-devices)

xshare-capture: $(CAPTURE) $(wildcard native/*.h)
	$(CC) -std=c11 -D_POSIX_C_SOURCE=200809L $(CPPFLAGS) $(CFLAGS) -Wall -Wextra $(shell pkg-config --cflags $(PKGS)) $(CAPTURE) -o $@ $(LDFLAGS) $(shell pkg-config --libs $(PKGS))

xshare-devices: native/devices.c
	$(CC) -std=gnu11 $(CPPFLAGS) $(CFLAGS) -Wall -Wextra $(shell pkg-config --cflags $(DEVICE_PKGS)) $< -o $@ $(LDFLAGS) $(shell pkg-config --libs $(DEVICE_PKGS))

xshare-pam: packaging/xshare-pam.c
	$(CC) -std=c11 $(CPPFLAGS) $(CFLAGS) -Wall -Wextra $< -o $@ $(LDFLAGS) -lpam

.PHONY: check install dist rpm deb
check: all
	python3 tests/settings_test.py
	python3 tests/auth_test.py
	xvfb-run -a -s '-screen 0 1600x1000x24 -nolisten tcp' sh -c 'XSHARE_TEST="$$DISPLAY" python3 tests/check.py'
	xvfb-run -a -s '-screen 0 7680x2160x24 -nolisten tcp' sh -c 'XSHARE_TEST="$$DISPLAY" python3 tests/displays.py'
	python3 tests/service.py

install: xshare-capture xshare-devices $(if $(PAM_PROFILE),xshare-pam)
	install -Dm755 packaging/xshare $(DESTDIR)/usr/bin/xshare
	install -Dm755 -t $(LIBEXEC) xshare-capture xshare-devices packaging/start-session
	install -m644 -t $(LIBEXEC) server.py settings.py audio.py auth.py devices.py
ifdef PAM_PROFILE
	install -m755 -t $(LIBEXEC) xshare-pam
	install -Dm644 packaging/pam.$(PAM_PROFILE) $(DESTDIR)/etc/pam.d/xshare
endif
	install -Dm644 -t $(LIBEXEC)/web $(WEB)
	install -Dm644 -t $(DESTDIR)/usr/lib/systemd/user packaging/xshare.service
	install -Dm644 -t $(DOC) README.md
	install -Dm644 -t $(DESTDIR)/usr/share/xshare packaging/config.toml packaging/xshare.desktop
	install -Dm644 -t $(DOC)/docs docs/*.md
	install -Dm644 -t $(DOC)/packaging packaging/*.caddyfile packaging/*.yml

dist:
	mkdir -p dist
	tar --sort=name --owner=0 --group=0 --numeric-owner --transform='s,^,$(NAME)/,' \
	    -czf $(SOURCE) Makefile README.md xshare audio.py auth.py devices.py server.py settings.py \
	    native/*.c native/*.h $(WEB) docs/*.md \
	    tests/*.py tests/*.sh tests/*.cjs debian/control debian/changelog debian/rules \
	    packaging/xshare packaging/start-session packaging/xshare.caddyfile packaging/xshare.desktop \
	    packaging/xshare-pam.c packaging/pam.fedora packaging/pam.debian \
	    packaging/xshare.service packaging/xshare.spec packaging/config.toml packaging/cloudflared.yml packaging/ci.sh

rpm: dist
	rpmbuild -ba --define "_topdir $(CURDIR)/dist/rpmbuild" --define "_sourcedir $(CURDIR)/dist" \
	    --define "_rpmdir $(CURDIR)/dist" --define "_srcrpmdir $(CURDIR)/dist" packaging/xshare.spec

deb: dist
	set -eu; build=$$(mktemp -d); tar -xzf $(SOURCE) -C "$$build"; \
	    (cd "$$build/$(NAME)" && dpkg-buildpackage -us -uc -b); \
	    cp "$$build"/*.deb dist/; rm -rf "$$build"

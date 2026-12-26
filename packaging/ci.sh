#!/bin/bash
# Run only inside a disposable build container. Each job tests its own installed package.
set -euo pipefail

case "$1" in
  fedora)
    dnf -y install rpm-build redhat-rpm-config make tar gzip gawk findutils \
      xorg-x11-server-Xvfb xorg-x11-xauth xrandr openbox openssl python3-tkinter python3-pillow
    mapfile -t deps < <(rpmspec -q --buildrequires packaging/xshare.spec | awk '{print $1}')
    dnf -y install "${deps[@]}"
    make check
    make rpm
    dnf -y install ./dist/x86_64/xshare-[0-9]*.rpm
    ;;
  debian|ubuntu-22.04|ubuntu-24.04)
    export DEBIAN_FRONTEND=noninteractive
    apt-get update
    apt-get install -y --no-install-recommends build-essential xvfb xauth openbox \
      x11-xserver-utils python3-tk python3-pil openssl
    apt-get build-dep -y --no-install-recommends .
    make check
    make deb
    apt-get install -y --no-install-recommends ./dist/xshare_*.deb
    ;;
  *) exit 2 ;;
esac
xshare check-config --config /usr/share/xshare/config.toml
xvfb-run -a xshare list >/dev/null
test -f /usr/lib/systemd/user/xshare.service
for asset in index.html manifest.webmanifest sw.js icon-192.png icon-512.png; do
  test -s "/usr/libexec/xshare/web/$asset"
done
test -x /usr/libexec/xshare/xshare-pam
test -x /usr/libexec/xshare/xshare-devices
test -f /etc/pam.d/xshare

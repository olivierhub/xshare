#!/bin/sh
set -eu
exec xvfb-run -a -s '-screen 0 1600x1000x24 -nolisten tcp' dbus-run-session -- sh -c 'XSHARE_TEST="$DISPLAY" python3 tests/playback.py "$@"' sh "$@"

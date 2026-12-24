#!/bin/sh
set -eu
exec xvfb-run -a -s '-screen 0 1600x1000x24 -nolisten tcp' sh -c 'XSHARE_TEST="$DISPLAY" node tests/browser.cjs "$@"' sh "$@"

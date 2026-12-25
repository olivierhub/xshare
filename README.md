# Xshare

Open an existing X11 application window in Chrome. The application keeps running on the host desktop. You can also choose one RandR monitor, including either half of a dual 4K desktop.

## Start

Run this in a terminal in your graphical session as your normal desktop user.

```sh
cd ~/Devel2/xshare
./xshare
```

Open the private link printed in the terminal. The launcher builds the native helper when needed. It starts a foreground service on `127.0.0.1:8765`. **Ctrl+C** closes the service and invalidates the access key. A restart generates a new key.

- Choose **Windows** for a single window or **Displays** for a whole monitor. Refresh to see new windows or update previews. Search by app or title.
- While viewing a display, open **Apps** and search by title, or choose **Pick on display** and click a highlighted window. The picker uses the desktop stacking order. Selection clicks stay in the browser. **Esc** cancels picking. The display button next to the window title returns to the previous monitor. Switching sources starts in view-only mode.
- **Show on desktop** activates a minimized window or switches to its workspace. This changes what someone at the host sees.
- Streams start in **View only**. Press **Control** to bring the window forward, then click inside it to type, drag, scroll or right-click. Press Control again to release input.
- **Client layout** is the default. Type as you would in a local Chrome text field. On French AZERTY, press the dead `^` key followed by Space for `^`, or by `e` for `ê`. Chrome finishes composing text locally. Xshare sends shortcuts and navigation as key events. For games that depend on key positions or holding a letter down, choose **Physical keys**.
- With **Control** on, the **Cursor** menu in the bottom bar changes how the pointer appears. The setting applies immediately. Choose a mode before entering full screen or press **Esc** to show the controls again.
- Choose a maximum resolution and frame rate. The default is 1080p at up to 30 fps. Changing either restarts capture in view-only mode. The stream preserves aspect ratio, so portrait and ultrawide sources may use fewer pixels. Static sources can show 0 fps while connected.
- Use **Sources** to switch, or **Esc** to leave full screen. Disconnect in the picker to forget the key in this browser tab.

### Game cursors

| Cursor mode | What you see |
| --- | --- |
| **Auto** (default) | The app's cursor follows your local mouse at its original pixel size, even when a 4K game is scaled down. A standard arrow takes over when the host image is missing or fully transparent. |
| **Host** | The cursor follows the host position and scales with the video. Use this when an app constrains or moves the pointer itself. A transparent cursor stays hidden. |
| **Arrow** | The browser's standard arrow, even if the host sends an unexpected cursor shape. |
| **Hidden** | No extra pointer. Use this if the game draws its own cursor in the video and you see two pointers. |

The readout next to the menu describes the image received from X11. Hover over it for the hotspot and visible pixel count. The hotspot is the point that clicks. Selecting another source resets the mode to **Auto**. View-only sessions always show the host position.

## Connect from another computer

### Browser only over HTTPS

Use a certificate trusted by your browser for the host name or IP you will open. Bind to the host's address on your private network. For example, replace the address and paths below with your own.

```sh
./xshare --bind 192.168.1.40 --cert /path/to/fullchain.pem --key /path/to/privkey.pem
```

Open the printed HTTPS link in Chrome. If the certificate covers a DNS name, use that name in place of the IP. Only one TCP port is needed for the page, video and input. Change it with `--port`. The launcher requires TLS on non-loopback addresses. It leaves network and firewall configuration alone.

### Through an existing SSH connection

Start `./xshare` with its defaults on the host. On the remote computer, replace HOST and run the following command.

```sh
ssh -N -L 8765:127.0.0.1:8765 olivier@HOST
```

Keep the tunnel open and use the exact link the host printed. You can also open `http://127.0.0.1:8765/` and paste the link or the part after the hash into the access field. No VNC viewer, browser extension or separate desktop session is involved.

## Limit what is available

```sh
./xshare list
./xshare --window 0x123456 --view-only
```

Replace the example ID with a window from the list. Combine these options with either connection method. `--window` filters the picker, thumbnail, activation and video endpoints. X11 can recycle IDs after an app exits, so stop the service when finished. `--view-only` disables remote activation and input on the server. Without it, anyone with the key can turn on Control.

**Use this for your own trusted devices.** Keep the link private. The key authenticates a user to the running server and is kept in the browser tab's session storage. Anyone with an unrestricted link can see the picker, previews and monitors. X11 input is shared across the desktop. Focus and hit testing reduce misdirected input, but shortcuts, focus changes and other applications can still affect the desktop. Treat anyone who can control a window as a trusted desktop user. Keep the service on loopback or a trusted private network. Stop it before leaving your machine unattended.

## How it works

The Python gateway uses aiohttp to serve local HTML, CSS and JavaScript. No external servers, CDNs or browser plugins are required. The picker fetches JPEG previews on demand. A stream uses one native helper and one authenticated WebSocket.

- XComposite provides a named pixmap for the selected window, even while another window covers it. The helper reopens the pixmap after resizing or restoring. Only an explicit monitor selection reads from the root drawable. An unavailable window never falls back to desktop capture.
- XDamage tracks changes. XFixes filters monitor updates to the selected rectangle. MIT-SHM speeds up local pixel transfers where available. The helper allows up to three unacknowledged frames before waiting for the browser to catch up.
- FFmpeg scales and encodes H.264 with NVENC when available, then tries libx264. Use `--software` to skip NVENC. Chrome decodes with [WebCodecs](https://developer.mozilla.org/en-US/docs/Web/API/VideoDecoder) using [Annex B frames](https://www.w3.org/TR/webcodecs-avc-codec-registration/). JPEG is the compatibility fallback. The status bar reports the active encoder, dimensions and measured video traffic.
- XFixes supplies the host cursor image, transparency, position and hotspot independently of video frames. The host image disappears outside the source and when another window covers the pointer. **Auto** moves the overlay locally without waiting for the host to send coordinates back. Changes to the image still travel over the network.
- XTest sends mouse and keyboard events. A covered click or loss of keyboard focus can pause control. Enable **Control** again to raise the source.
- The XTEST virtual keyboard can have a different layout from the physical keyboard. For committed text, Xshare looks up each character on the virtual device, including Shift and AltGr levels. If a symbol is missing, it temporarily assigns an unused keycode on that device. This can be visible on the shared X11 master keyboard. Xshare leaves physical keyboard maps alone and clears its unchanged assignments when control is released, the viewer loses focus or the stream ends. A forced worker kill can prevent cleanup. Support for unusual characters depends on available keycodes and the receiving application. Xshare reports when it cannot map a character.

### Scope

This prototype targets Linux X11, an EWMH window manager and a current desktop Chrome browser. It captures **one top-level window** at a time. A Steam game, popup, file chooser or other dialog can be a different window. Select it separately when listed, or choose its monitor to include every overlay. Minimized windows pause. Some applications stop rendering in the background. Exclusive fullscreen games, captured relative mouse input, browser-reserved shortcuts and gamepads may not work. There is no audio or clipboard forwarding. The WebSocket transport favors simple deployment and can build latency on lossy links.

## Dependencies and checks

The host needs Python 3.11+ with aiohttp, wmctrl, make, a C11 compiler and pkg-config. The native dependencies are listed under `PKGS` in the Makefile. On the development machine they come from Fedora's X11 development packages (including `libXi-devel`), FFmpeg development libraries, libjpeg-turbo and libxkbcommon-devel. To check a new machine, run `make` and `python3 -c 'import aiohttp'`. Confirm that `./xshare list` shows sources before connecting. For missing sources, check `DISPLAY`, `XAUTHORITY` and the window manager from the desktop session.

```sh
make check
tests/browser.sh
tests/browser.sh --software
```

The checks run on isolated Xvfb displays. The first command needs Xvfb, xauth, Openbox, xrandr, OpenSSL, Python Tk and Pillow. It tests authorization, view-only restrictions, capture under occlusion, HTTPS and two 4K monitors. The browser test additionally needs Node.js, xterm, setxkbmap, xinput, xkbcomp, the Playwright module (`npm install --no-save playwright`) and Chrome (override the path with `CHROME`). It covers an actual browser window, focus, clicks, typing, live video, resizing, restore, source switching and closure. A second Xvfb runs a French Linux Chrome client for the dead key and AltGr tests. Windows-style AltGr events are simulated.

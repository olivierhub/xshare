# Xshare

Open an existing X11 application window in Chrome. The application keeps running on the host desktop. You can also choose one RandR monitor, including either half of a dual 4K desktop.

For an installed desktop, see [Packages and the user service](#packages-and-the-user-service).
The [connection guide](docs/remote-access.md) covers private Headscale HTTPS with optional [desktop password sign-in](docs/remote-access.md#desktop-password-sign-in) and a Google-protected Cloudflare Tunnel.

## Start

Run this in a terminal in your graphical session as your normal desktop user.

```sh
cd ~/Devel2/xshare
./xshare
```

Open the private link printed in the terminal. The launcher builds the native helper when needed. It starts a foreground service on `127.0.0.1:8765`. **Ctrl+C** closes the service and invalidates the access key. A restart generates a new key.

- Choose **Windows** for a single window or **Displays** for a whole monitor. Refresh to see new windows or update previews. On a multi-monitor desktop, the picker and **Apps** list show the display containing the largest part of each visible window. Search by app, title or display name.
- While viewing a display, open **Apps** and search by title, or choose **Pick on display** and click a highlighted window. The picker uses the desktop stacking order. Selection clicks stay in the browser. **Esc** cancels picking. The display button next to the window title returns to the previous monitor. Switching sources starts in view-only mode.
- **Show on desktop** activates a minimized window or switches to its workspace. This changes what someone at the host sees.
- Streams start in **View only**. Press **Control** to bring the window forward, then click inside it to type, drag, scroll or right-click. Press Control again to release input.
- For sharper text, enable **Control** and **Auto-resize** on a window. This resizes the actual host app. **1:1** means each video pixel maps to one display pixel. See [Fitting a window](#fitting-a-window).
- Use **Detach** next to Full screen to move the live stream into a floating window. You can also [install Xshare](#install-and-detach) for a standalone app window.
- To transfer text or images, turn on **Control** and **Clipboard** with **Client layout** selected. Use **Ctrl+C**, **Ctrl+X** and **Ctrl+V** in the streamed app. See [Clipboard](#clipboard).
- **Client layout** is the default. Type as you would in a local Chrome text field. On French AZERTY, press the dead `^` key followed by Space for `^`, or by `e` for `ê`. Chrome finishes composing text locally. Xshare sends shortcuts and navigation as key events. For games that depend on key positions or holding a letter down, choose **Physical keys**.
- With **Control** on, use the **Cursor** menu in the top toolbar to change how the pointer appears. The setting applies immediately.
- Use **HUD** to overlay live stream statistics, including in full screen. Click it again to hide the overlay.
- Click **App sound** to hear the selected application, or **Desktop sound** while sharing a monitor. Sound starts off. Click the button again to stop listening.
- For calls, turn on **Control**, then click the [microphone or camera](#client-microphone-and-camera) in the top toolbar. Choose **Xshare Microphone** and **Xshare V4L2** or **Xshare Camera** in the host app.
- Choose a maximum resolution and frame rate. The default is 1080p at up to 30 fps. Changing either restarts capture in view-only mode. The stream preserves aspect ratio, so portrait and ultrawide sources may use fewer pixels. Static sources can show 0 fps while connected.
- Use **Sources** to switch, or **Esc** to leave full screen (hold it when keys are locked). Disconnect in the picker to forget the key in this browser tab.

### Sending browser and desktop shortcuts

With **Control** on, use **Send keys** in the top toolbar to send **Esc**, **Alt+Tab**, **Ctrl+Tab** and other shortcuts directly to the host. This works in the browser, installed app and detached window, even if the client OS reserves the physical shortcut.

To switch host windows with **Alt+Tab**, share a **Display**. A single-window stream stays on the selected window after another app takes focus. Use **Sources** to change which window you see.

For repeated shortcuts in Chrome, enter **Full screen** using Xshare's button, open the top tab and click **Lock keys**. Allow keyboard access if prompted. Tap **Esc** to send it to the app. Hold **Esc** to leave full screen. **Unlock keys**, leaving full screen or turning off **Control** releases the lock. The [Keyboard Lock API](https://developer.chrome.com/docs/capabilities/web-apis/keyboard-lock) only captures keys the client OS makes available. Use **Send keys** for any others.

### Fitting a window

By default the browser scales the video to fit and preserves the source's proportions. For a single window, **Auto-resize** asks X11 to match the available viewer area as you resize the browser or detached window. It accounts for zoom and display density. The encoder uses even dimensions, so an odd spare pixel may remain at the edge. Monitors always keep their desktop resolution.

**Scaled** means the video still needs scaling. Choose a higher maximum resolution if the viewer exceeds the current limit. For example, 1080p allows up to 1920 × 1080 physical pixels. Changing resolution starts a new stream, so enable Control and Auto-resize again. Maximized, fixed-size or tiled windows can ignore resize requests. Terminals may round to whole character cells. Menus can temporarily expand the capture area.

If Chrome stops decoding frames during a resize, Xshare requests a fresh frame and retries H.264 with a preference for software decoding. If decoding stalls again, the stream switches to JPEG at up to 15 fps. Both steps keep the connection, controls and audio session open.

The change is visible on the host. Turning off Auto-resize or releasing Control stops further requests and leaves the window at its last size.

### Install and detach

Open Xshare over trusted HTTPS or on a loopback address, including through an SSH tunnel. Choose **Install Xshare** when offered, or use Chrome's install command. The installed app starts at the site's root without an access key in the shortcut. Sign in or paste your private link when prompted. Streaming still requires a connection to the host.

**Detach** uses Chrome's Document Picture-in-Picture window when available. Other browsers can open a separate pop-up. Keep the original page open. Close the floating window or choose **Bring back here** on the original page to return without reconnecting. The browser controls the outer window frame and may show the site address.

In an installed app, a detached window or full screen, click the small arrow tab at the top to open or close the toolbar. Drag the tab left or right to move it out of the way, or use the arrow keys while the tab has focus. The browser remembers the position. All controls are at the top. The bottom strip shows the control mode, cursor details and stream statistics. Both overlay the video without resizing the host window.

### Clipboard

Clipboard transfer starts off. With **Clipboard** on, copy or cut a selection in the focused app to put it on the browser device's clipboard. Paste sends the browser clipboard contents to X11 and presses Ctrl+V in the app. Each transfer can contain up to **32 MiB** of UTF-8 text or one PNG image. If both formats are available, Xshare uses the image. For example, copy a screenshot on one device and paste it into an image editor on the other. The receiving app must support image paste. Files, rich text and the X11 middle-click selection are unsupported. Apps with different shortcuts, including some terminals, may not support these actions.

Xshare listens for a new X11 clipboard selection briefly after a copy or cut. The clipboard is shared across the whole desktop, even for a pinned window. Pasting replaces its contents. Browser clipboard permissions and focus can affect transfers. Switching keyboard modes or releasing Control turns transfer off. To prevent clients from requesting transfers, use `--no-clipboard` or set `clipboard = false` under `[stream]`.

### Menus and dialogs

Window streams automatically include attached menus, submenus and dialogs. Xshare checks the X11 client that owns the window and follows its `WM_TRANSIENT_FOR` chain to the selected source. Up to 24 extra windows can be included. The video expands to fit menus that extend past the edges. Gaps stay black, and mouse and keyboard events can reach the attached windows.

Separate windows without this relationship remain independent sources. For example, GNOME Terminal may open its About dialog on another monitor without identifying a parent. Search for the dialog in **Windows** or **Apps** to open it directly. Chrome can also open a dropdown without identifying its parent. If the menu is invisible, click the field and use the arrow keys and **Enter**, or share the whole display if appropriate.

### Sound

App and desktop sound travel from the host to Chrome. Playback continues on the host. Listening does not turn on the microphone. Changing sources, restarting capture or minimizing a shared window stops the audio session.

- When sound is on, use the **volume slider** in the top toolbar. In full screen, click the top tab to reveal it. Chrome remembers the level for this site. The slider changes only this browser's playback. At **0%** audio continues streaming silently. Click the sound button to stop receiving audio.
- **App sound** uses the X11 client's local process ID and monitors up to eight playback streams from that process or its children. The client mixes them. Several browser tabs or windows can share the same audio process, so this is application-level isolation. A separate process outside that tree may be missed. **Waiting for audio** means no matching output is available yet. Xshare never substitutes desktop audio for missing app audio.
- **Desktop sound** plays the host's default output mix, including apps on other monitors.
- Use `./xshare --no-audio` to prevent clients from requesting sound. Otherwise even a view-only client can enable it. For a link limited to a particular window, consider whether audio from other windows of that app should be shared.

### Client microphone and camera

1. Open Xshare in Chrome over trusted HTTPS or localhost. Open the host app and turn on **Control**.
2. Click the microphone or camera icon in the top toolbar and allow access on the client. Each device starts off and can be shared independently. The active button turns red. A red dot on the small toolbar tab reminds you when a device is enabled.
3. In the host app, select **Xshare Microphone** and a camera from the options below. If the device list is stale, reopen the settings. Use **App sound** separately to hear the call.
4. Click either icon again to stop that device. Releasing Control, changing sources, minimizing the host window or disconnecting stops both. Detaching and reattaching keeps them running.

The virtual devices are available to **other apps on the host desktop** while enabled, even when sharing a single window. Xshare uses the browser's selected devices and does not record them to disk. One viewer at a time can supply each device. On the host, use `--no-microphone` or `--no-camera`, or set `microphone = false` or `camera = false` under `[stream]`, to disallow forwarding. View-only servers disable both.

The host needs PipeWire and a session manager such as WirePlumber. The microphone supplies mono audio at 48 kHz and works with PulseAudio clients through `pipewire-pulse`. Apps that only scan `/dev/video*` need the optional V4L2 cameras below.

#### Camera quality

With **Control** on, click the arrow beside the camera in the top toolbar. Opening the menu leaves the camera off. Chrome remembers your selections for this site, including in detached mode.

- **Resolution** offers 320 × 240, 640 × 480 (default), 1280 × 720 and 1920 × 1080. All host outputs use the selected size. If the camera supplies a different size, Xshare fits the picture without stretching it.
- **Frame rate** requests up to 15 fps (default) or 30 fps. Actual capture depends on the camera and client. Turn off camera sharing before changing resolution or frame rate, then turn it back on.
- **Target bitrate** changes live. Choose **Auto** for a target based on size and frame rate, or select 0.25–12 Mbps. Try **1280 × 720**, **30 fps** and **Auto** for calls. The actual upload varies with motion and network conditions. The menu shows measured fps and bitrate. **Camera ↑** in the HUD shows camera upload separately from the incoming screen stream.

If a host app holds the previous V4L2 resolution open, release its camera source. Xshare retries while sharing remains on. Reopen the source to use the new resolution. Some apps also save a specific video format in their settings.

#### Google Meet and multiple apps

In Meet on the Linux host, select **Settings → Audio → Xshare Microphone** and **Settings → Video → Xshare V4L2**. With the optional virtual cameras below, Chrome can discover the camera while running with its default settings. Stopping sharing ends Chrome's video track. After resuming sharing, you may need to turn video back on in Meet.

For two apps at once, use **Xshare V4L2** in Chrome and **Xshare Video** in OBS. If both apps need V4L2, select **Xshare V4L2 (2)** in the second app. Some loopback drivers allow only one capture stream per device. Two PipeWire apps using the same **Xshare Camera** node also need to agree on a pixel format. Keep the supplying viewer connected with **Control** on, even if a different host app is using the camera.

Without V4L2, use **Xshare Camera** in a PipeWire-aware app. For Chrome versions that require it, enable **PipeWire Camera support** at `chrome://flags/#enable-webrtc-pipewire-camera` on the host, relaunch Chrome and allow desktop camera access. The client Chromebook needs no launch flags.

#### Optional V4L2 cameras

Install [v4l2loopback](https://github.com/v4l2loopback/v4l2loopback) for the running Linux kernel. On Fedora with RPM Fusion, install `akmod-v4l2loopback v4l2loopback v4l-utils` and let akmods build the module. To add both cameras to an already loaded driver for this boot, run these commands once. Skip any devices that already exist.

```sh
sudo v4l2loopback-ctl add -x 1 -n 'Xshare V4L2'
sudo v4l2loopback-ctl add -x 1 -n 'Xshare V4L2 (2)'
```

For persistent setup, include these labels in the module options and load `v4l2loopback` at boot. Fedora's RPM Fusion package already loads it. On a stock installation, the following line in `/etc/modprobe.d/98-v4l2loopback.conf` preserves Fedora's OBS Virtual Camera and adds both Xshare devices on the next boot. Merge any existing custom options first.

```text
options v4l2loopback devices=3 exclusive_caps=1,1,1 card_label="OBS Virtual Camera,Xshare V4L2,Xshare V4L2 (2)"
```

The desktop user needs write access to the loopback devices. Xshare finds them by exact label and verifies the driver each time sharing starts. It keeps both PipeWire outputs available if a loopback is missing or busy. With `exclusive_caps=1`, the device files remain present while idle and advertise capture only during sharing. Any process with access to these devices can read the shared camera. Set `XSHARE_V4L2=0` in the host process environment to use PipeWire alone.

#### OBS Studio

For sound, add **Audio Input Capture (PulseAudio)** and select **Xshare Microphone**. Choose one of these sources for video.

| OBS source | Selection |
| --- | --- |
| **PipeWire Video** (`obs-studio-plugin-pwvideo` on Fedora) | Set **Source** to **Xshare Video** (`xshare.video`) in place of **(No autoconnect)**. This plugin uses the host PipeWire session directly. |
| **Video Capture Device (V4L2)** | Select **Xshare V4L2 (2)** if Chrome is using the first card. This source uses the Linux video device directly. |
| **Video Capture Device (PipeWire) (BETA)** | Allow the host's camera permission prompt. Select **Xshare Camera** (`xshare.camera`) and the **YUYV422** format matching the chosen resolution and frame rate. |

You can start OBS before or after Xshare. Enable camera sharing for the first selection. The PipeWire outputs disappear when you stop sharing or release **Control**. To resume, turn on **Control** and the camera again. OBS can reconnect to the saved name without a manual link. OBS may continue displaying the last frame while disconnected.

After changing resolution, a saved OBS source may still request the previous size. If OBS logs `no more input formats`, reopen that source's properties and select the current format. For the beta camera source, choose **Xshare Camera**. Reserve **Xshare Video** for the **PipeWire Video** plugin. A rejected connection leaves the other camera outputs running.

If the beta list stays empty, check the OBS log for `[camera-portal]` messages. A portal can report that a camera exists even if OBS was denied access. Removing a stored denial allows a new prompt. Look for it on the host desktop when starting OBS, as it can appear outside the shared window. For a portal startup failure, check `systemctl --user status xdg-desktop-portal.service`. On LXDE the portal may require an active `graphical-session.target`.

On Fedora, a blank application ID in `flatpak permissions devices camera` can apply to multiple unidentified desktop apps. To request permission specifically for the Fedora OBS package, close OBS, run `systemd-run --user --scope --unit=app-com.obsproject.Studio-$$.scope /usr/bin/obs` in a host terminal and look for **Allow OBS Studio to Use the Camera?** This uses the installed desktop ID and leaves the shared permission alone.

### Reading the HUD

The overlay updates once a second. Bandwidth is received binary payload for video, cursor and audio, excluding transport overhead. Displayed fps counts canvas updates across browser repaint cycles. The drop count is cumulative for this stream. **Host** counts changed samples replaced while three frames were awaiting acknowledgement. **Browser** counts frames skipped during decoding or overwritten before a browser repaint. Idle time adds no drops. These are application-level measurements. The WebSocket transport does not expose a network packet-loss count.

### Game cursors

| Cursor mode | What you see |
| --- | --- |
| **Auto** (default) | The app's cursor follows your local mouse at its original pixel size, even when a 4K game is scaled down. A standard arrow takes over when the host image is missing or fully transparent. |
| **Host** | The cursor follows the host position and scales with the video. Use this when an app constrains or moves the pointer itself. A transparent cursor stays hidden. |
| **Arrow** | The browser's standard arrow, even if the host sends an unexpected cursor shape. |
| **Hidden** | No extra pointer. Use this if the game draws its own cursor in the video and you see two pointers. |

The readout next to the menu describes the image received from X11. Hover over it for the hotspot and visible pixel count. The hotspot is the point that clicks. Selecting another source resets the mode to **Auto**. View-only sessions always show the host position.

## Packages and the user service

The packages include the compiled helper, web client and an opt-in systemd user unit. Installing a package leaves sharing disabled. Use one of the following commands with a package from your distribution.

```sh
# Fedora 44
sudo dnf install ./dist/x86_64/xshare-0.2.0-1.fc44.x86_64.rpm
# Debian 13
sudo apt install ./dist/xshare_0.2.0-1_amd64.deb
# Ubuntu 22.04 or 24.04, using the matching release download
sudo apt install ./dist/xshare_0.2.0-1_amd64-ubuntu-22.04.deb
sudo apt install ./dist/xshare_0.2.0-1_amd64-ubuntu-24.04.deb
```

Run the next steps as the desktop user in an X11 terminal. Stop any foreground Xshare process on the same port before starting the service. This invalidates its previous link.

```sh
mkdir -p ~/.config/xshare
cp -n /usr/share/xshare/config.toml ~/.config/xshare/config.toml
xshare check-config
systemctl --user daemon-reload
systemctl --user start xshare.service
xshare link
```

The service listens on `127.0.0.1:8765` by default. It writes the private link to `$XDG_RUNTIME_DIR/xshare/link` with mode 0600. Use `xshare link` locally or in a private SSH session. Restarting generates a fresh key. Stopping the service or closing the X server removes the link. Locking the desktop does not stop sharing.

On a private Headscale HTTPS proxy, you can [enable PAM](docs/remote-access.md#desktop-password-sign-in) to open the bare URL and enter your Linux desktop password. The default configuration still requires a key.

To start automatically, choose **one** option for the desktop session.

- If `systemctl --user is-active graphical-session.target` reports active, run `systemctl --user enable xshare.service`.
- On LXDE or another X11 desktop without that target, run `mkdir -p ~/.config/autostart` and `cp -n /usr/share/xshare/xshare.desktop ~/.config/autostart/`. At login the launcher imports the desktop's X11 environment and restarts the user unit. No system account or lingering user manager is needed.

Edit `~/.config/xshare/config.toml` (or `$XDG_CONFIG_HOME/xshare/config.toml`). Set `allow_control = false` for server-enforced view-only access or `audio = false` to prevent sound capture. The resolution and frame rate are starting choices for the viewer. Validate changes with `xshare check-config`, then use `systemctl --user restart xshare.service` and `xshare link`. The [sample](packaging/config.toml) lists all options. An absent service config uses loopback defaults. An invalid file stops startup. A foreground `xshare` retains its temporary defaults unless given `--config PATH`. Explicit command-line switches take precedence.

For diagnostics, check `systemctl --user status xshare.service` and `journalctl --user -u xshare.service`. To stop and disable the service use `systemctl --user disable --now xshare.service` and remove the Xshare entry from desktop autostart if you copied it. Stop sharing before removing the package.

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

- XComposite provides a named pixmap for the selected window, even while another window covers it. XRender composites attached popups on a separate pixmap when needed. The helper reopens the pixmap after resizing or restoring. Only an explicit monitor selection reads from the root drawable. An unavailable window never falls back to desktop capture.
- XDamage tracks changes. XFixes filters monitor updates to the selected rectangle. MIT-SHM speeds up local pixel transfers where available. The helper allows up to three unacknowledged frames before waiting for the browser to catch up.
- FFmpeg scales and encodes H.264 with NVENC when available, then tries libx264. Use `--software` to skip NVENC. Chrome decodes with [WebCodecs](https://developer.mozilla.org/en-US/docs/Web/API/VideoDecoder) using [Annex B frames](https://www.w3.org/TR/webcodecs-avc-codec-registration/). JPEG is the compatibility fallback. The status bar reports the active encoder, dimensions and measured bandwidth.
- Optional sound uses PulseAudio playback monitors and 20 ms stereo Opus packets at 48 kHz on the authenticated WebSocket. WebCodecs decodes the audio and Web Audio schedules playback with a bounded queue.
- Client microphone and camera packets travel back over the same authenticated WebSocket as Opus and VP8. Older viewers can still send 640 × 480 JPEG at 15 fps. Each device has its own short-lived `xshare-devices` process. All PipeWire and V4L2 outputs share one decode and at most one conversion per requested pixel format. After congestion, VP8 resumes on a fresh keyframe.
- XFixes supplies the host cursor image, transparency, position and hotspot independently of video frames. The host image disappears outside the source and when another window covers the pointer. **Auto** moves the overlay locally without waiting for the host to send coordinates back. Changes to the image still travel over the network.
- XTest sends mouse and keyboard events. A covered click or loss of keyboard focus can pause control. Enable **Control** again to raise the source.
- The XTEST virtual keyboard can have a different layout from the physical keyboard. For committed text, Xshare looks up each character on the virtual device, including Shift and AltGr levels. If a symbol is missing, it temporarily assigns an unused keycode on that device. This can be visible on the shared X11 master keyboard. Xshare leaves physical keyboard maps alone and clears its unchanged assignments when control is released, the viewer loses focus or the stream ends. A forced worker kill can prevent cleanup. Support for unusual characters depends on available keycodes and the receiving application. Xshare reports when it cannot map a character.

### Scope

This prototype targets Linux X11, an EWMH window manager and a current desktop Chrome browser. Steam games, external file choosers and overlays can belong to a different X11 client. Select them separately when listed or share the corresponding monitor. Minimized windows pause. Some applications stop rendering in the background. Exclusive fullscreen games, captured relative mouse input, browser-reserved shortcuts and gamepads may not work. The WebSocket transport can build latency on lossy links.

## Dependencies and checks

### Building packages

`make dist` produces a source tarball in `dist/`. Use `make rpm` on Fedora or `make deb` on Debian. See [the container build script](packaging/ci.sh) for distribution dependencies and installation checks. The Fedora RPM links against the system FFmpeg libraries. If those lack both H.264 encoders the viewer falls back to JPEG.

The [GitHub Actions workflow](.github/workflows/packages.yml) builds and tests x86-64 packages for Fedora 44, Debian 13, Ubuntu 22.04 and Ubuntu 24.04 on pull requests, pushes to main and manual runs. A matching version tag such as `v0.2.0` prepares a draft release with the source archive, source and binary RPMs, three distribution-specific DEBs and checksums. Keep the spec and Debian changelog versions aligned before tagging. These packages are unsigned.

### Running from source

The host needs Python 3.10+ with aiohttp, wmctrl, make, a C11 compiler and pkg-config. Python 3.10 also needs tomli (`python3-tomli` on Ubuntu 22.04). The native dependencies are listed under `PKGS` in the Makefile. On the development machine they come from Fedora's X11 development packages (including `libXi-devel`, `libXres-devel` and `libXrender-devel`), FFmpeg development libraries, libjpeg-turbo and libxkbcommon-devel. To check a new machine, run `make` and `python3 -c 'import aiohttp'`. Confirm that `./xshare list` shows sources before connecting. For missing sources, check `DISPLAY`, `XAUTHORITY` and the window manager from the desktop session.

Audio requires `pactl` with JSON support, `parec` with stream monitoring, `libopus.so.0`, a PulseAudio server or PipeWire's PulseAudio compatibility service, and Chrome with WebCodecs. Per-app matching uses XRes 1.2 and Linux procfs. The optional audio test runs its own PipeWire server and null sink. It also needs WirePlumber, `pipewire-pulse`, `dbus-run-session` and `paplay`.

The launcher builds the client device helper when the PipeWire and Opus development packages are installed (`pipewire-devel opus-devel` on Fedora, `libpipewire-0.3-dev libopus-dev` on Debian and Ubuntu). The packaged builds include the helper. The device test uses Chrome's simulated inputs, an isolated PipeWire server, `pw-dump`, `parec` and GStreamer's `gst-launch-1.0` with the PipeWire plugin.

```sh
make check
tests/browser.sh
tests/browser.sh --software
tests/audio.sh
tests/audio.sh devices
```

The device test disables V4L2 by default. To test both configured loopbacks alongside PipeWire, run `XSHARE_TEST_V4L2=1 tests/audio.sh devices` with both cards idle. This requires v4l2loopback with sysfs state reporting, `v4l2-ctl` and GStreamer's `v4l2src`. The simulated camera will be visible to local apps during the test.

The checks run on isolated Xvfb displays. The first command needs Xvfb, xauth, Openbox, xrandr, OpenSSL, Python Tk and Pillow. It tests authorization, view-only restrictions, capture under occlusion, HTTPS and two 4K monitors. The browser test additionally needs Node.js, xterm, xprop, setxkbmap, xinput, xkbcomp, the Playwright module (`npm install --no-save playwright`) and Chrome (override the path with `CHROME`). It covers an actual browser window, focus, clicks, typing, live video, resizing, restore, source switching and closure. A second Xvfb runs a French Linux Chrome client for the dead key and AltGr tests. Windows-style AltGr events are simulated.

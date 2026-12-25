# International input and game cursors in Xshare

Research notes for Xshare at `4cced39` • 25 December 2026

**Follow-up on the French keyboard.** A device-specific inspection explained the apparent mismatch. The Logitech keyboard had French and US layouts, including `é` on keycode 11. The XTEST virtual keyboard had only US symbols, with `2` and `@` on that key. The master can reflect whichever device was last used. A single core map reading cannot tell us what the physical keyboard produces.

The observations and recommendations below describe the earlier revision. Xshare now uses the browser's committed text by default and looks up symbols on the XTEST device. [The keyboard worker](../native/keyboard.c) borrows empty virtual keycodes for missing symbols. The [browser tests](../tests/browser.cjs) reproduce the split between device layouts and check cleanup. In the [French Chrome client test](../tests/client-keyboard.cjs), the keydown following a dead circumflex reported Space or `e` while the subsequent text input contained `^` or `ê`.

The test host had 14 empty keycodes available. A burst of 78 accented characters exposed two timing issues. Xterm could still be processing a previous key when its code was reused, and Chrome could still be reading a new mapping when the corresponding key arrived. Xshare now waits 25 ms after assigning a symbol and gives used slots 200 ms before reuse or cleanup. It checks focus again after waiting. These delays are empirical. A stalled application can still miss a map update, and a long commit containing many new symbols can briefly slow the stream.

## Why the xterm test missed the bug

The desktop's `setxkbmap -query` reported `fr,us`. During this investigation, the effective map from `xkbcomp -xkb "$DISPLAY" -` had a single English (US) group, with `2` and `@` on keycode 11. A read-only probe tried the same symbol lookup and modifier combinations as Xshare and found no way to type `é`. These readings establish the state at inspection time. They do not identify what set it.

[Typed keys](../web/app.js) sends a code point alongside the physical key. [The native worker](../native/input.c) searches the active XKB group with variants of Shift and AltGr. It reports `unmapped` when the search fails. The standard [XTEST injection call](https://xorg.freedesktop.org/archive/current/doc/libXtst/xtestlib.html) requires a keycode. The [existing browser test](../tests/browser.cjs) switches the host to French **before** testing `é`.

I sent the same three key commands for `aéz` through the unmodified native Xshare worker to a UTF-8 xterm running inside Xvfb. All map changes below applied only to that disposable X server.

| Effective test map | What xterm received | Observation |
| --- | --- | --- |
| US | `az` | Worker reported `unmapped` |
| US with `é` and `É` on an unused keycode | `aéz` | Existing lookup succeeded |
| US after removing that assignment | `az` | Failure returned |
| French | `aéz` | Existing lookup succeeded |

This tests the host half of the problem. A direct French `é` and a sequence such as a dead circumflex followed by `e` to produce `ê` need different browser handling.

## What Kasm does

These findings describe the linked KasmVNC and kasmtech/noVNC source revisions. A deployed Kasm Workspaces version may bundle a different revision.

1. **Represent both the symbol and the physical position.** Kasm's [browser RFB sender](https://github.com/kasmtech/noVNC/blob/fa18a555e4f75ee4254f5da1098e0b8ba57ce48d/core/rfb.js#L1091-L1129) can send the X key symbol and an XT scan code together when the extension is negotiated. Standard key events carry the symbol. By default the [server ignores the scan code](https://github.com/kasmtech/KasmVNC/blob/680256ead9d24b429529c22d63879bd96ead8e43/unix/xserver/hw/vnc/XserverDesktop.cc#L671-L677). [RawKeyboard](https://www.kasmweb.com/kasmvnc/docs/1.3.4/man/Xvnc.html) lets the server layout determine the result.
2. **Handle modifiers and composition separately.** The [browser keyboard handler](https://github.com/kasmtech/noVNC/blob/fa18a555e4f75ee4254f5da1098e0b8ba57ce48d/core/input/keyboard.js#L265-L314) can use a layout map for Ctrl shortcuts and recognizes a Windows Ctrl/Alt sequence as AltGr. In [IME mode](https://www.kasmweb.com/docs/latest/how_to/ime.html), it [tracks composition and input events](https://github.com/kasmtech/noVNC/blob/fa18a555e4f75ee4254f5da1098e0b8ba57ce48d/core/input/keyboard.js#L197-L271), including sending backspaces and replacement symbols as pre-edit text changes. A reported [nested RDP AltGr issue](https://github.com/kasmtech/KasmVNC/issues/370) illustrates why the physical position still matters for modifiers.
3. **Create missing symbols.** The [server key event path](https://github.com/kasmtech/KasmVNC/blob/680256ead9d24b429529c22d63879bd96ead8e43/unix/xserver/hw/vnc/Input.c#L747-L839) searches the map, tries equivalent symbols, then invokes [vncAddKeysym](https://github.com/kasmtech/KasmVNC/blob/680256ead9d24b429529c22d63879bd96ead8e43/unix/xserver/hw/vnc/InputXKB.c#L632-L699). That code assigns a spare keycode, accounts for case and can recycle older additions when the pool runs low. [FreeKeyMappings](https://github.com/kasmtech/KasmVNC/blob/680256ead9d24b429529c22d63879bd96ead8e43/unix/xserver/hw/vnc/XserverDesktop.cc#L65-L72) controls recycling. Xshare currently stops before this step.

Kasm can implement the last step inside its X server. Xshare attaches to the user's existing desktop. The [X11 ICCCM section on keyboard mapping](https://xorg.freedesktop.org/archive/current/doc/xorg-docs/icccm/icccm.html#the_keyboard_mapping) treats the keyboard map as a shared resource and discourages clients from changing it. The experiment demonstrates feasibility, not isolation.

## What Amazon documents

- [WorkSpaces over DCV](https://docs.aws.amazon.com/workspaces/latest/userguide/language_keyboard.html) defaults to the local layout and targets the same final UTF-8 character even when the sequence differs. AWS treats French as a regular client layout. It gives separate setup instructions for IME languages. The WorkSpaces server-layout option has a narrower support matrix, specifically Windows or macOS clients connecting to Windows WorkSpaces.
- [Standalone DCV](https://docs.aws.amazon.com/dcv/latest/adminguide/config-param-ref.html) exposes the `use-server-keyboard-layout` policy. The [web SDK](https://docs.aws.amazon.com/dcv/latest/websdkguide/connection-class.html) distinguishes keyboard events, modifier events, shortcuts and platform-specific remapping. The public documentation reviewed does not establish how a Linux DCV server injects an otherwise unavailable character. It would be speculation to attribute Kasm's spare-keycode technique or a clipboard mechanism to DCV.
- [DCV release notes](https://docs.aws.amazon.com/dcv/latest/userguide/doc-history-release-notes.html) document fixes for dead keys, web layouts, modifier handling and applications that hide cursors. [Web SDK release notes](https://docs.aws.amazon.com/dcv/latest/websdkguide/doc-history-release-notes.html) separately cover keyboard locking, cursor resizing and animation.

## What happened to the Backpack Battles cursor

**Follow-up after implementing the cursor modes.** A live 3840 × 2160 Backpack Battles window streamed at 1080p to a 1366 × 768 Chrome viewport. The original host-position overlay displayed the glove at about 10.5 × 15.4 CSS pixels. Auto displayed it at 34 × 50 with the hotspot at (10, 10), including in full screen. The test browser forwarded the handshake and video acknowledgements only. Local pointer movement exercised the overlay without sending any input into the game. A separate Xvfb test checked the automatic arrow fallback and restoration of a visible cursor when the host changed shapes without moving.

With the pointer over the running game, a read-only probe called [Xshare's cursor code](../native/cursor.c). It returned a 34 × 50 image, hotspot (10, 10), with 905 nontransparent pixels including 580 fully opaque pixels. I replayed that cursor packet through [the actual viewer code](../web/app.js) in Chrome against a plain background. It was visible but only about 11 × 16 CSS pixels when fitting the 3840 × 2160 source into a 1250 × 800 browser viewport. The replay did not exercise a live game stream or reproduce total disappearance. It also cannot tell us whether the game sends a different cursor during dragging or a particular game state.

Xshare hides the browser pointer when the remote canvas takes over. A valid but fully transparent bitmap can then leave no pointer at all if the game does not draw one in the video. A hidden hardware cursor is also legitimate when the game draws its own. These cases look identical to a client inspecting only the cursor pixels.

- [KasmVNC sends shape, hotspot and position separately](https://github.com/kasmtech/KasmVNC/blob/680256ead9d24b429529c22d63879bd96ead8e43/unix/xserver/hw/vnc/XserverDesktop.cc#L256-L299). Its [web client](https://github.com/kasmtech/noVNC/blob/fa18a555e4f75ee4254f5da1098e0b8ba57ce48d/core/util/cursor.js#L173-L246) can use the bitmap as a local CSS cursor or draw a canvas overlay for pointer lock and other emulated modes. [showDotCursor](https://github.com/kasmtech/noVNC/blob/fa18a555e4f75ee4254f5da1098e0b8ba57ce48d/core/rfb.js#L4888-L4920) optionally substitutes a visible marker for a fully transparent image.
- [DCV permissions](https://docs.aws.amazon.com/dcv/latest/adminguide/security-authorization-file-create-permission.html) distinguish mouse input from host pointer shape and position feedback. Its [relative mouse mode](https://docs.aws.amazon.com/dcv/latest/userguide/doc-history-release-notes.html) uses both. Relative motion solves a different problem from losing a visible pointer over a game board.

## Recommended implementation order

1. **Reproduce the exact missing-character case in CI.** Send AZERTY `Digit2` with `key="é"` to a US-only host before switching layouts. Verify the resulting text in xterm and Chrome, including `éèàçùÉ`, AltGr punctuation, a dead-key sequence, Ctrl shortcuts, repeats and disconnects with modifiers held.
2. **Keep typed and physical input.** Use a focused editable browser input for composition. Deliver committed text once, suppress duplicate key events during composition and preserve real key transitions for commands and games. Avoid replaying tentative text and backspaces into a terminal.
3. **Handle missing symbols deliberately.** Prefer a usable existing host layout for regular typing. Expose a diagnostic for a missing symbol. For a personal X11 workstation, make dynamic mapping opt-in. If implemented, manage unused nonmodifier slots centrally across workers, cache mappings, check ownership before restoring, handle layout changes and recover after disconnects. Avoid repeatedly replacing the entire keymap or overwriting clipboard contents. A spare slot cannot guarantee arbitrary Unicode, and shortcuts still need real modifier keys.
4. **Give the viewer a cursor override.** Offer a native-size local image for normal control, a forced visible pointer for troubleshooting and a hidden option for games that draw their own. Retain the host-position overlay for view-only sessions. Show shape size, nonzero alpha count, hotspot, displayed size and render mode in optional diagnostics. Check these while dragging an item and when the problem first appears.

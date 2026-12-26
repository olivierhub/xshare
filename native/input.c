#include "input.h"
#include "clipboard.h"
#include "popups.h"
#include "timing.h"
#include "video.h"
#include "keyboard.h"
#include <X11/extensions/XTest.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

// Browser physical key -> actual host key. Keyup must release the same code
// even if Shift, the XKB group, or the client layout changed in the meantime.
static KeyCode keys[256];
static bool buttons[10];

void release_inputs(Display *d) {
    clipboard_cancel();
    for (int i = 1; i < 10; ++i) {
        if (buttons[i])
            XTestFakeButtonEvent(d, i, False, 0);
        buttons[i] = false;
    }
    for (int i = 8; i < 256; ++i) {
        if (keys[i])
            XTestFakeKeyEvent(d, keys[i], False, 0);
        keys[i] = 0;
    }
    XFlush(d);
    restore_text_keys(d);
}

static bool focused(Source *s) {
    if (s->win == s->root)
        return true;
    Window w;
    int revert;
    XGetInputFocus(s->d, &w, &revert);
    for (int i = 0; i < 32 && w > PointerRoot && w != s->root; ++i) {
        if (w == s->win || popups_include(w))
            return true;
        Window root, parent, *children;
        unsigned n;
        if (!XQueryTree(s->d, w, &root, &parent, &children, &n))
            break;
        XFree(children);
        w = parent;
    }
    return false;
}

// Walk down the actual stacking order, including window manager frames.
// Never intentionally click through a covering window to reach a captured one.
bool source_visible_at(Source *s, int root_x, int root_y) {
    if (s->win == s->root)
        return true;
    Window child, w = s->root;
    for (int i = 0; i < 32 && w; ++i) {
        int dx, dy;
        if (w == s->win || popups_include(w))
            return true;
        if (!XTranslateCoordinates(s->d, s->root, w, root_x, root_y, &dx, &dy, &child))
            break;
        w = child;
    }
    return false;
}

static void request_focus(Source *s) {
    if (s->win == s->root)
        return;
    XEvent msg = {0};
    msg.xclient.type = ClientMessage;
    msg.xclient.window = s->win;
    msg.xclient.message_type = XInternAtom(s->d, "_NET_ACTIVE_WINDOW", False);
    msg.xclient.format = 32;
    msg.xclient.data.l[0] = 2;
    msg.xclient.data.l[1] = CurrentTime;
    XSendEvent(s->d, s->root, False, SubstructureRedirectMask | SubstructureNotifyMask, &msg);
}

static void key_event(Source *s, KeyCode code, bool down, unsigned character) {
    enum { TAB = 23, ALT_LEFT = 64 };
    static int64_t tab_release;
    if (!down) {
        if (keys[code]) {
            // Openbox needs time to grab the keyboard before Alt is released.
            // Menu shortcuts and batched keystrokes can arrive in one read.
            int64_t delay = code == TAB && keys[ALT_LEFT] ? tab_release - now_ms() : 0;
            XTestFakeKeyEvent(s->d, keys[code], False, delay > 0 ? delay : 0);
        }
        keys[code] = 0;
    } else if (!focused(s)) {
        release_inputs(s->d);
        record(STATUS, "blocked", 7);
    } else if (!keys[code]) {
        if (character)
            press_character(s->d, code, character, keys);
        else {
            XTestFakeKeyEvent(s->d, code, True, 0);
            keys[code] = code;
            if (code == TAB)
                tab_release = now_ms() + 50;
        }
    }
}

void handle_paste(Source *s, bool image, unsigned char *data, size_t size) {
    if (!focused(s)) {
        free(data);
        release_inputs(s->d);
        record(STATUS, "blocked", 7);
        return;
    }
    if (!clipboard_set(s->d, image, data, size)) {
        free(data);
        record(STATUS, "clipboard-unavailable", 21);
        return;
    }
    // Use the ordinary focus-checked shortcut path, including layout mapping.
    enum { CTRL_LEFT = 37, CTRL_RIGHT = 105, KEY_V = 55 };
    bool ctrl = keys[CTRL_LEFT] || keys[CTRL_RIGHT];
    if (!ctrl)
        key_event(s, CTRL_LEFT, true, 0);
    key_event(s, KEY_V, true, 'v');
    key_event(s, KEY_V, false, 0);
    if (!ctrl)
        key_event(s, CTRL_LEFT, false, 0);
    XFlush(s->d);
}

void handle_input(Source *s, const char *line) {
    int a, b, btn, down;
    unsigned character = 0;
    if (!strcmp(line, "focus")) {
        request_focus(s);
    } else if (!strcmp(line, "copy")) {
        if (focused(s))
            clipboard_watch(s->d);
    } else if (sscanf(line, "resize %d %d", &a, &b) == 2 && s->win != s->root &&
               a >= 64 && a <= 3840 && b >= 64 && b <= 2160) {
        // The WM applies size hints. ConfigureNotify drives capture reinitialization.
        XResizeWindow(s->d, s->win, a, b);
    } else if (sscanf(line, "text %u", &character) == 1 && character >= 32 &&
               character <= 0x10ffff) {
        for (int attempt = 0;; ++attempt) {
            if (!focused(s)) {
                release_inputs(s->d);
                record(STATUS, "blocked", 7);
                return;
            }
            int delay = press_character(s->d, 0, character, keys);
            if (!delay)
                break;
            if (attempt >= 3) {
                record(STATUS, "unmapped", 8);
                break;
            }
            // Wait outside the server grab, then recheck focus and ownership.
            nanosleep(&(struct timespec){0, delay * 1000000L}, NULL);
        }
    } else if (sscanf(line, "key %d %d %u", &a, &down, &character) >= 2 && a >= 8 && a <= 255) {
        key_event(s, a, down, character);
    } else if (sscanf(line, "ptr %d %d %d %d", &a, &b, &btn, &down) == 4 && a >= 0 && a < 65536 &&
               b >= 0 && b < 65536 && btn >= 0 && btn < 10) {
        int x = s->x + (a * s->width) / 65536;
        int y = s->y + (b * s->height) / 65536;
        Window child;
        if ((s->win != s->root &&
             !XTranslateCoordinates(s->d, s->win, s->root, x, y, &x, &y, &child)) ||
            !source_visible_at(s, x, y)) {
            if (btn && !down && buttons[btn]) {
                // A popup can disappear on press. Release the held button in
                // place without moving onto the newly exposed window.
                XTestFakeButtonEvent(s->d, btn, False, 0);
                buttons[btn] = false;
                XFlush(s->d);
            } else if (btn) {
                release_inputs(s->d);
                record(STATUS, "blocked", 7);
            }
            return;
        }
        XTestFakeMotionEvent(s->d, DefaultScreen(s->d), x, y, 0);
        if (btn && (down || buttons[btn])) {
            XTestFakeButtonEvent(s->d, btn, down, 0);
            buttons[btn] = down;
            if (btn >= 4 && btn <= 7) {
                XTestFakeButtonEvent(s->d, btn, False, 0);
                buttons[btn] = false;
            }
        }
    }
    XFlush(s->d);
}

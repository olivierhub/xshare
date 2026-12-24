#include "input.h"
#include "video.h"
#include <X11/extensions/XTest.h>
#include <stdio.h>
#include <string.h>

static bool keys[256], buttons[10];

void release_inputs(Display *d) {
    for (int i = 1; i < 10; ++i) {
        if (buttons[i])
            XTestFakeButtonEvent(d, i, False, 0);
        buttons[i] = false;
    }
    for (int i = 8; i < 256; ++i) {
        if (keys[i])
            XTestFakeKeyEvent(d, i, False, 0);
        keys[i] = false;
    }
    XFlush(d);
}

static bool focused(Source *s) {
    if (s->win == s->root)
        return true;
    Window w;
    int revert;
    XGetInputFocus(s->d, &w, &revert);
    for (int i = 0; i < 32 && w > PointerRoot && w != s->root; ++i) {
        if (w == s->win)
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
static bool visible_at(Source *s, int *x, int *y) {
    if (s->win == s->root)
        return true;
    Window child, w = s->root;
    if (!XTranslateCoordinates(s->d, s->win, s->root, *x, *y, x, y, &child))
        return false;
    for (int i = 0; i < 32 && w; ++i) {
        int dx, dy;
        if (w == s->win)
            return true;
        if (!XTranslateCoordinates(s->d, s->root, w, *x, *y, &dx, &dy, &child))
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

void handle_input(Source *s, const char *line) {
    int a, b, btn, down;
    if (!strcmp(line, "focus")) {
        request_focus(s);
    } else if (sscanf(line, "key %d %d", &a, &down) == 2 && a >= 8 && a <= 255) {
        if (down && !focused(s)) {
            release_inputs(s->d);
            record(STATUS, "blocked", 7);
            return;
        }
        if (down || keys[a])
            XTestFakeKeyEvent(s->d, a, down, 0);
        keys[a] = down;
    } else if (sscanf(line, "ptr %d %d %d %d", &a, &b, &btn, &down) == 4 && a >= 0 && a < 65536 &&
               b >= 0 && b < 65536 && btn >= 0 && btn < 10) {
        int x = s->x + (a * s->width) / 65536;
        int y = s->y + (b * s->height) / 65536;
        if (!visible_at(s, &x, &y)) {
            if (btn) {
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

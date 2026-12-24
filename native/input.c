#include "input.h"
#include "video.h"
#include <X11/XKBlib.h>
#include <X11/extensions/XTest.h>
#include <X11/keysym.h>
#include <stdio.h>
#include <string.h>
#include <xkbcommon/xkbcommon.h>

// Browser physical key -> actual host key. Keyup must release the same code
// even if Shift, the XKB group, or the client layout changed in the meantime.
static KeyCode keys[256];
static bool buttons[10];

void release_inputs(Display *d) {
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
}

static bool produces(Display *d, KeyCode code, unsigned state, unsigned character) {
    KeySym sym;
    unsigned consumed;
    return XkbLookupKeySym(d, code, state, &consumed, &sym) &&
           xkb_keysym_to_utf32(sym) == character;
}

static KeyCode find_character(Display *d, KeyCode physical, unsigned state, unsigned character) {
    if (produces(d, physical, state, character))
        return physical;
    int lo, hi;
    XDisplayKeycodes(d, &lo, &hi);
    for (int i = lo; i <= hi; ++i) {
        KeySym base = XkbKeycodeToKeysym(d, i, 0, 0);
        // Avoid remapping punctuation onto the numeric keypad.
        if (base >= XK_KP_Space && base <= XK_KP_Equal)
            continue;
        if (produces(d, i, state, character))
            return i;
    }
    return 0;
}

// For example, AZERTY "1" needs Shift on a French host and no Shift on a
// US host. Temporarily adjust only modifiers owned by this connection.
static void press_character(Display *d, KeyCode physical, unsigned character) {
    XkbStateRec state;
    if (XkbGetState(d, XkbUseCoreKbd, &state) != Success)
        return;
    unsigned mods = XkbBuildCoreState(state.mods, state.group);
    unsigned level3 = XkbKeysymToModifiers(d, XK_ISO_Level3_Shift);
    KeyCode altgr = XKeysymToKeycode(d, XK_ISO_Level3_Shift);
    unsigned changes[] = {0, ShiftMask, level3, ShiftMask | level3};
    for (unsigned i = 0; i < 4; ++i) {
        unsigned toggle = changes[i];
        if (i >= 2 && (!level3 || !altgr || (mods & level3)))
            continue;
        if ((toggle & ShiftMask) && (mods & ShiftMask) && !keys[50] && !keys[62])
            continue;
        KeyCode code = find_character(d, physical, mods ^ toggle, character);
        if (!code)
            continue;
        if (!toggle) {
            XTestFakeKeyEvent(d, code, True, 0);
            keys[physical] = code;
            return;
        }
        bool shift = mods & ShiftMask;
        if (toggle & ShiftMask) {
            if (!shift || keys[50])
                XTestFakeKeyEvent(d, 50, !shift, 0);
            if (keys[62])
                XTestFakeKeyEvent(d, 62, False, 0);
        }
        if (toggle & level3)
            XTestFakeKeyEvent(d, altgr, True, 0);
        // Tap when the host needs different modifiers. Browser repeat events
        // replay this combination without leaving temporary modifiers held.
        XTestFakeKeyEvent(d, code, True, 0);
        XTestFakeKeyEvent(d, code, False, 0);
        if (toggle & level3)
            XTestFakeKeyEvent(d, altgr, False, 0);
        if (toggle & ShiftMask) {
            if (keys[62])
                XTestFakeKeyEvent(d, 62, True, 0);
            if (!shift || keys[50])
                XTestFakeKeyEvent(d, 50, shift, 0);
        }
        return;
    }
    record(STATUS, "unmapped", 8);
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
bool source_visible_at(Source *s, int root_x, int root_y) {
    if (s->win == s->root)
        return true;
    Window child, w = s->root;
    for (int i = 0; i < 32 && w; ++i) {
        int dx, dy;
        if (w == s->win)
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

void handle_input(Source *s, const char *line) {
    int a, b, btn, down;
    unsigned character = 0;
    if (!strcmp(line, "focus")) {
        request_focus(s);
    } else if (sscanf(line, "key %d %d %u", &a, &down, &character) >= 2 && a >= 8 && a <= 255) {
        if (down && !focused(s)) {
            release_inputs(s->d);
            record(STATUS, "blocked", 7);
            return;
        }
        if (!down) {
            if (keys[a])
                XTestFakeKeyEvent(s->d, keys[a], False, 0);
            keys[a] = 0;
        } else if (!keys[a]) {
            if (character)
                press_character(s->d, a, character);
            else {
                XTestFakeKeyEvent(s->d, a, True, 0);
                keys[a] = a;
            }
        }
    } else if (sscanf(line, "ptr %d %d %d %d", &a, &b, &btn, &down) == 4 && a >= 0 && a < 65536 &&
               b >= 0 && b < 65536 && btn >= 0 && btn < 10) {
        int x = s->x + (a * s->width) / 65536;
        int y = s->y + (b * s->height) / 65536;
        Window child;
        if ((s->win != s->root &&
             !XTranslateCoordinates(s->d, s->win, s->root, x, y, &x, &y, &child)) ||
            !source_visible_at(s, x, y)) {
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

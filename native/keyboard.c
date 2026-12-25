#include "keyboard.h"
#include "video.h"
#include <X11/XKBlib.h>
#include <X11/extensions/XInput2.h>
#include <X11/extensions/XTest.h>
#include <X11/keysym.h>
#include <stdbool.h>
#include <stdint.h>
#include <time.h>
#include <xkbcommon/xkbcommon.h>

// While an input device is active its layout can be reflected on the master.
// The physical keyboard and the virtual XTEST keyboard can have different maps.
static int virtual_keyboard(Display *d) {
    Atom flag = XInternAtom(d, "XTEST Device", True);
    int pointer, n;
    if (!flag || !XIGetClientPointer(d, None, &pointer))
        return 0;
    XIDeviceInfo *list = XIQueryDevice(d, XIAllDevices, &n);
    if (!list)
        return 0;
    int master = 0, id = 0;
    for (int i = 0; i < n; ++i)
        if (list[i].deviceid == pointer && list[i].use == XIMasterPointer)
            master = list[i].attachment;
    for (int i = 0; master && !id && i < n; ++i) {
        XIDeviceInfo *dev = &list[i];
        if (!dev->enabled || dev->use != XISlaveKeyboard || dev->attachment != master)
            continue;
        Atom type;
        int format;
        unsigned long count, after;
        unsigned char *data = NULL;
        if (XIGetProperty(d, dev->deviceid, flag, 0, 1, False, AnyPropertyType, &type, &format,
                          &count, &after, &data) == Success &&
            count == 1 && format == 8 && data && data[0])
            id = dev->deviceid;
        XFree(data);
    }
    XIFreeDeviceInfo(list);
    return id;
}

// Only borrow empty, unmodified slots on the XTEST slave. Never replace a
// configured symbol, switch the active group or write to the physical device.
static KeySym borrowed[256];
static int owner;

// X11 clients translate queued keycodes against the map they read when they
// process the event. Give them time to drain a burst before recycling a slot.
static int64_t last_use[256];
static int64_t now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return ts.tv_sec * 1000LL + ts.tv_nsec / 1000000;
}

static int grace_ms(int k) {
    int64_t remaining = last_use[k] + 200 - now_ms();
    return remaining > 0 ? (int)remaining : 0;
}

static bool simple_slot(XkbDescPtr map, int k) {
    return !map->map->modmap[k] && !map->server->vmodmap[k] && !map->server->explicit[k] &&
           !XkbKeyHasActions(map, k) && !map->server->behaviors[k].type;
}

static bool still_owned(XkbDescPtr map, int k) {
    return borrowed[k] && simple_slot(map, k) && XkbKeyNumGroups(map, k) == 1 &&
           XkbKeyKeyTypeIndex(map, k, 0) == XkbOneLevelIndex && XkbKeyNumSyms(map, k) == 1 &&
           XkbKeySym(map, k, 0) == borrowed[k];
}

static bool set_slot(Display *d, XkbDescPtr map, KeyCode k, KeySym sym) {
    int type = XkbOneLevelIndex;
    XkbMapChangesRec change = {0};
    if (XkbChangeTypesOfKey(map, k, sym ? 1 : 0, XkbGroup1Mask, &type, &change) != Success)
        return false;
    if (sym)
        XkbKeySym(map, k, 0) = sym;
    // Explicit range is needed even when removing the final group.
    change.changed = XkbKeySymsMask;
    change.first_key_sym = k;
    change.num_key_syms = 1;
    return XkbChangeMap(d, map, &change);
}

static int borrow_slot(Display *d, KeySym sym) {
    if (!sym)
        return 0;
    int wait_ms = 0;
    // Serialize the read/modify/write with other workers. No input, encoding
    // or network writes while the X server is grabbed.
    XGrabServer(d);
    int id = virtual_keyboard(d);
    XkbDescPtr map = id ? XkbGetMap(d, XkbAllMapComponentsMask, id) : NULL;
    KeyCode chosen = 0, recycle = 0;
    if (map && (!owner || id == owner)) {
        for (int k = map->min_key_code; k <= map->max_key_code; ++k) {
            if (!simple_slot(map, k))
                continue;
            if (!XkbKeyNumGroups(map, k)) {
                chosen = k;
                break;
            }
            if (still_owned(map, k) && (!recycle || last_use[k] < last_use[recycle]))
                recycle = k;
        }
        if (!chosen && recycle) {
            wait_ms = grace_ms(recycle);
            if (!wait_ms)
                chosen = recycle;
        }
        if (chosen && set_slot(d, map, chosen, sym)) {
            borrowed[chosen] = sym;
            owner = id;
            // Let the application refresh its keymap BEFORE delivering the
            // key event. The caller rechecks focus and looks up the new code.
            wait_ms = 25;
        }
    }
    if (map)
        XkbFreeKeyboard(map, XkbAllComponentsMask, True);
    XUngrabServer(d);
    XFlush(d);
    return wait_ms;
}

void restore_text_keys(Display *d) {
    if (!owner)
        return;
    int delay = 0;
    for (int k = 0; k < 256; ++k) {
        int remaining = borrowed[k] ? grace_ms(k) : 0;
        if (remaining > delay)
            delay = remaining;
    }
    if (delay)
        nanosleep(&(struct timespec){0, delay * 1000000L}, NULL);
    XGrabServer(d);
    XkbDescPtr map =
        virtual_keyboard(d) == owner ? XkbGetMap(d, XkbAllMapComponentsMask, owner) : NULL;
    if (map) {
        for (int k = map->min_key_code; k <= map->max_key_code; ++k)
            if (still_owned(map, k))
                set_slot(d, map, k, NoSymbol);
        XkbFreeKeyboard(map, XkbAllComponentsMask, True);
    }
    XUngrabServer(d);
    XFlush(d);
    for (int k = 0; k < 256; ++k)
        borrowed[k] = NoSymbol;
    owner = 0;
}

static bool produces(XkbDescPtr map, KeyCode code, unsigned state, unsigned character) {
    KeySym sym;
    unsigned consumed;
    return XkbTranslateKeyCode(map, code, state, &consumed, &sym) &&
           xkb_keysym_to_utf32(sym) == character;
}

static KeyCode find_character(XkbDescPtr map, KeyCode physical, unsigned state,
                              unsigned character) {
    if (physical && produces(map, physical, state, character))
        return physical;
    for (int i = map->min_key_code; i <= map->max_key_code; ++i) {
        if (!XkbKeyNumSyms(map, i))
            continue;
        KeySym base = XkbKeySym(map, i, 0);
        if (base >= XK_KP_Space && base <= XK_KP_Equal)
            continue;
        if (produces(map, i, state, character))
            return i;
    }
    return 0;
}

int press_character(Display *d, KeyCode physical, unsigned character, KeyCode held[256]) {
    XkbStateRec state;
    if (XkbGetState(d, XkbUseCoreKbd, &state) != Success)
        return 0;
    int id = virtual_keyboard(d);
    XkbDescPtr map = XkbGetMap(d, XkbAllClientInfoMask, id ? id : XkbUseCoreKbd);
    if (!map) {
        record(STATUS, "unmapped", 8);
        return 0;
    }
    unsigned mods = XkbBuildCoreState(state.mods, state.group);
    // Look up the modifier on the same device as the character. The core
    // keyboard may still be showing the last physical keyboard's layout.
    unsigned level3 = 0;
    KeyCode altgr = 0;
    for (int k = map->min_key_code; k <= map->max_key_code; ++k) {
        if (map->map->modmap[k] && XkbKeyNumSyms(map, k) &&
            XkbKeySym(map, k, 0) == XK_ISO_Level3_Shift) {
            level3 = map->map->modmap[k];
            altgr = k;
            break;
        }
    }
    unsigned changes[] = {0, ShiftMask, level3, ShiftMask | level3};
    KeyCode code = 0;
    unsigned toggle = 0;
    for (unsigned i = 0; i < 4; ++i) {
        unsigned candidate = changes[i];
        if (i >= 2 && (!level3 || !altgr || (mods & level3)))
            continue;
        if ((candidate & ShiftMask) && (mods & ShiftMask) && !held[50] && !held[62])
            continue;
        code = find_character(map, physical, mods ^ candidate, character);
        if (code) {
            toggle = candidate;
            break;
        }
    }
    XkbFreeKeyboard(map, XkbAllComponentsMask, True);
    if (!code && !physical && id) {
        int delay = borrow_slot(d, xkb_utf32_to_keysym(character));
        if (delay)
            return delay;
    }
    if (!code) {
        record(STATUS, "unmapped", 8);
        return 0;
    }

    bool shift = mods & ShiftMask;
    if (toggle & ShiftMask) {
        if (!shift || held[50])
            XTestFakeKeyEvent(d, 50, !shift, 0);
        if (held[62])
            XTestFakeKeyEvent(d, 62, False, 0);
    }
    if (toggle & level3)
        XTestFakeKeyEvent(d, altgr, True, 0);
    XTestFakeKeyEvent(d, code, True, 0);
    if (borrowed[code])
        last_use[code] = now_ms();
    if (physical && !toggle) {
        held[physical] = code;
        return 0;
    }
    XTestFakeKeyEvent(d, code, False, 0);
    if (toggle & level3)
        XTestFakeKeyEvent(d, altgr, False, 0);
    if (toggle & ShiftMask) {
        if (held[62])
            XTestFakeKeyEvent(d, 62, True, 0);
        if (!shift || held[50])
            XTestFakeKeyEvent(d, 50, shift, 0);
    }
    return 0;
}

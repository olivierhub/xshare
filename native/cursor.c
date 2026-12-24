#include "cursor.h"
#include "video.h"
#include <X11/extensions/Xfixes.h>
#include <arpa/inet.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

void cursor_start(CursorTracker *cursor, Display *d) {
    int base, error;
    if (XFixesQueryExtension(d, &base, &error)) {
        XFixesSelectCursorInput(d, DefaultRootWindow(d), XFixesDisplayCursorNotifyMask);
        cursor->event = base + XFixesCursorNotify;
        cursor->enabled = cursor->changed = true;
    }
}

// XFixes returns premultiplied ARGB in unsigned longs. Canvas ImageData
// expects straight RGBA bytes, regardless of the host's word size.
static uint8_t channel(unsigned value, unsigned alpha) {
    unsigned c = alpha ? ((value & 255) * 255 + alpha / 2) / alpha : 0;
    return c > 255 ? 255 : c;
}

static bool send_shape(const uint16_t *position, const XFixesCursorImage *img) {
    if (!img || !img->width || !img->height || img->width > 512 || img->height > 512)
        return record(CURSOR_IMAGE, "", 1);
    size_t count = (size_t)img->width * img->height;
    uint16_t *packet = malloc(16 + count * 4);
    if (!packet)
        return false;
    memcpy(packet, position, 8);
    packet[4] = htons(img->width);
    packet[5] = htons(img->height);
    packet[6] = htons(img->xhot);
    packet[7] = htons(img->yhot);
    uint8_t *rgba = (uint8_t *)(packet + 8);
    for (size_t i = 0; i < count; ++i) {
        uint32_t argb = img->pixels[i];
        unsigned a = argb >> 24;
        *rgba++ = channel(argb >> 16, a);
        *rgba++ = channel(argb >> 8, a);
        *rgba++ = channel(argb, a);
        *rgba++ = a;
    }
    bool ok = record(CURSOR_IMAGE, packet, 16 + count * 4);
    free(packet);
    return ok;
}

// Cursor motion does not cause XDamage. Send only coordinates on motion,
// and the larger bitmap on entry or a cursor change, independently of video.
bool cursor_update(CursorTracker *cursor, Source *s) {
    Window root, child;
    int rx, ry, x, y;
    unsigned mask;
    bool visible = XQueryPointer(s->d, s->win, &root, &child, &rx, &ry, &x, &y, &mask);
    if (visible) {
        x -= s->x;
        y -= s->y;
        visible = x >= 0 && y >= 0 && x < s->width && y < s->height && source_visible_at(s, rx, ry);
    }
    if (!visible) {
        bool hide = cursor->visible;
        cursor->visible = false;
        return !hide || record(CURSOR_IMAGE, "", 1);
    }
    bool shape = cursor->changed || !cursor->visible;
    if (!shape && x == cursor->x && y == cursor->y && s->width == cursor->width &&
        s->height == cursor->height)
        return true;
    cursor->x = x;
    cursor->y = y;
    cursor->width = s->width;
    cursor->height = s->height;
    cursor->visible = true;
    cursor->changed = false;
    uint16_t position[] = {htons(x), htons(y), htons(s->width), htons(s->height)};
    if (!shape)
        return record(CURSOR_IMAGE, position, sizeof(position));
    XFixesCursorImage *img = XFixesGetCursorImage(s->d);
    bool ok = send_shape(position, img);
    XFree(img);
    return ok;
}

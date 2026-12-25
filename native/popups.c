#include <stdint.h>
#include "popups.h"
#include <X11/Xatom.h>
#include <X11/Xutil.h>
#include <X11/extensions/XRes.h>
#include <X11/extensions/Xcomposite.h>
#include <X11/extensions/Xdamage.h>
#include <X11/extensions/Xrender.h>
#include <string.h>

// The X server supplies the local client PID. Do not select an audio source
// based on a title, WM_CLASS or an arbitrary PID sent by the browser.
long window_pid(Display *d, Window win) {
    int major, minor;
    if (!XResQueryVersion(d, &major, &minor) || major < 1 || (major == 1 && minor < 2))
        return -1;
    XResClientIdSpec spec = {win, XRES_CLIENT_ID_PID_MASK};
    XResClientIdValue *values = NULL;
    long n = 0, pid = -1;
    if (XResQueryClientIds(d, 1, &spec, &n, &values) == Success) {
        for (long i = 0; i < n; ++i)
            if (XResGetClientIdType(values + i) == XRES_CLIENT_ID_PID)
                pid = XResGetClientPid(values + i);
        XResClientIdsDestroy(n, values);
    }
    return pid;
}

// One worker owns one source. Only admit visible WM_TRANSIENT_FOR descendants
// created on the selected X connection. Ordinary children are in its pixmap.
#define MAX_POPUPS 24
typedef struct {
    Window win;
    int x, y, w, h, border;
    Visual *visual;
    Damage damage;
} Popup;
static Popup layers[MAX_POPUPS];
static int count;
static XResClient owner;
static Atom stacking;
static bool watch_damage;
static int main_width, main_height;
static Pixmap composite;
static int composite_w, composite_h;

static bool same_client(Window win) {
    return owner.resource_mask && (win & ~owner.resource_mask) == owner.resource_base;
}

bool popups_include(Window w) {
    for (int i = 0; i < count; ++i)
        if (layers[i].win == w)
            return true;
    return false;
}

void popups_start(Source *s, bool damage) {
    int n, event, error;
    XResClient *clients = NULL;
    if (!XRenderQueryExtension(s->d, &event, &error) || !XResQueryClients(s->d, &n, &clients))
        return;
    for (int i = 0; i < n; ++i)
        if ((s->win & ~clients[i].resource_mask) == clients[i].resource_base)
            owner = clients[i];
    XFree(clients);
    if (!same_client(s->win))
        return;
    watch_damage = damage;
    stacking = XInternAtom(s->d, "_NET_CLIENT_LIST_STACKING", False);
    XSelectInput(s->d, s->root, SubstructureNotifyMask | PropertyChangeMask);
}

bool popups_event(Source *s, XEvent *event) {
    if (!owner.resource_mask)
        return false;
    switch (event->type) {
    case PropertyNotify:
        return (event->xproperty.window == s->root && event->xproperty.atom == stacking) ||
               event->xproperty.atom == XA_WM_TRANSIENT_FOR;
    case MapNotify:
    case UnmapNotify:
    case DestroyNotify:
    case ConfigureNotify:
    case ReparentNotify:
        // These structure events share the same event/window fields.
        return same_client(event->xany.window) || same_client(event->xmap.window);
    default:
        return false;
    }
}

static bool descendant(Source *s, Window w) {
    for (int depth = 0; depth < MAX_POPUPS && same_client(w); ++depth) {
        Window parent;
        if (!XGetTransientForHint(s->d, w, &parent) || parent == w)
            return false;
        if (parent == s->win)
            return true;
        w = parent;
    }
    return false;
}

static void candidate(Source *s, Popup *next, int *n, Window w) {
    if (*n == MAX_POPUPS || w == s->win || !same_client(w) || !descendant(s, w))
        return;
    for (int i = 0; i < *n; ++i)
        if (next[i].win == w)
            return;
    XWindowAttributes attr;
    Window child;
    int x, y;
    if (!XGetWindowAttributes(s->d, w, &attr) || attr.map_state != IsViewable ||
        attr.class != InputOutput || attr.width < 2 || attr.height < 2 ||
        !XTranslateCoordinates(s->d, w, s->win, 0, 0, &x, &y, &child))
        return;
    Popup *p = &next[(*n)++];
    *p = (Popup){w, x, y, attr.width, attr.height, attr.border_width, attr.visual, None};
    for (int i = 0; i < count; ++i) {
        if (layers[i].win == w) {
            p->damage = layers[i].damage;
            return;
        }
    }
    XSelectInput(s->d, w, StructureNotifyMask | PropertyChangeMask);
    XCompositeRedirectWindow(s->d, w, CompositeRedirectAutomatic);
    if (watch_damage)
        p->damage = XDamageCreate(s->d, w, XDamageReportNonEmpty);
}

bool popups_refresh(Source *s) {
    if (!owner.resource_mask)
        return false;
    Popup next[MAX_POPUPS] = {0};
    int n = 0, bits;
    unsigned long size, after;
    Atom type;
    unsigned char *data = NULL;
    // Managed dialogs are reparented under WM frames. Menus are typically
    // override-redirect windows directly under root, above those dialogs.
    if (XGetWindowProperty(s->d, s->root, stacking, 0, 4096, False, XA_WINDOW, &type, &bits, &size,
                           &after, &data) == Success &&
        bits == 32)
        for (unsigned long i = 0; i < size; ++i)
            candidate(s, next, &n, ((Window *)data)[i]);
    XFree(data);
    Window root, parent, *children;
    unsigned nc;
    if (XQueryTree(s->d, s->root, &root, &parent, &children, &nc)) {
        for (unsigned i = 0; i < nc; ++i)
            candidate(s, next, &n, children[i]);
        XFree(children);
    }
    bool changed = count != n;
    for (int i = 0; i < count; ++i) {
        Popup *p = &layers[i];
        if (p->win != next[i].win || p->x != next[i].x || p->y != next[i].y || p->w != next[i].w ||
            p->h != next[i].h)
            changed = true;
        int j = 0;
        while (j < n && next[j].win != p->win)
            ++j;
        if (j == n) {
            if (p->damage)
                XDamageDestroy(s->d, p->damage);
            XCompositeUnredirectWindow(s->d, p->win, CompositeRedirectAutomatic);
            XSelectInput(s->d, p->win, NoEventMask);
        }
    }
    count = n;
    memcpy(layers, next, sizeof(next));
    return changed;
}

void popups_bounds(Source *s, int width, int height) {
    main_width = width;
    main_height = height;
    int x = 0, y = 0, right = width, bottom = height;
    for (int i = 0; i < count; ++i) {
        Popup *p = &layers[i];
        int l = p->x < x ? p->x : x, t = p->y < y ? p->y : y;
        int r = p->x + p->w > right ? p->x + p->w : right;
        int b = p->y + p->h > bottom ? p->y + p->h : bottom;
        if (r - l > 16384 || b - t > 16384 || (int64_t)(b - t) * (r - l) > 64000000)
            continue;
        x = l;
        y = t;
        right = r;
        bottom = b;
    }
    s->x = x;
    s->y = y;
    s->width = right - x;
    s->height = bottom - y;
    if (composite && (!count || composite_w != s->width || composite_h != s->height)) {
        XFreePixmap(s->d, composite);
        composite = None;
    }
}

static void draw(Display *d, Picture dst, Pixmap src, Visual *v, int border, int x, int y,
                 int width, int height, int op) {
    XRenderPictFormat *format = XRenderFindVisualFormat(d, v);
    if (!format)
        return;
    Picture pic = XRenderCreatePicture(d, src, format, 0, NULL);
    XRenderComposite(d, op, pic, None, dst, border, border, 0, 0, x, y, width, height);
    XRenderFreePicture(d, pic);
}

Drawable popups_draw(Source *s, Pixmap main, int border, int *x, int *y) {
    if (!count)
        return main;
    Display *d = s->d;
    XWindowAttributes a;
    if (!XGetWindowAttributes(d, s->win, &a))
        return None;
    if (!composite) {
        composite_w = s->width;
        composite_h = s->height;
        composite = XCreatePixmap(d, s->win, composite_w, composite_h, a.depth);
    }
    XRenderPictFormat *format = XRenderFindVisualFormat(d, a.visual);
    if (!format)
        return None;
    Picture dst = XRenderCreatePicture(d, composite, format, 0, NULL);
    // Gaps outside the window are opaque black. Never copy pixels from root.
    XRenderColor black = {0, 0, 0, 65535};
    XRenderFillRectangle(d, PictOpSrc, dst, &black, 0, 0, s->width, s->height);
    draw(d, dst, main, a.visual, border, -s->x, -s->y, main_width, main_height, PictOpSrc);
    for (int i = 0; i < count; ++i) {
        Popup *p = &layers[i];
        if (p->damage)
            XDamageSubtract(d, p->damage, None, None);
        Pixmap pix = XCompositeNameWindowPixmap(d, p->win);
        draw(d, dst, pix, p->visual, p->border, p->x - s->x, p->y - s->y, p->w, p->h, PictOpOver);
        XFreePixmap(d, pix);
    }
    XRenderFreePicture(d, dst);
    *x = *y = 0;
    return composite;
}

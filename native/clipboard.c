#include "clipboard.h"
#include "timing.h"
#include "video.h"
#include <X11/Xatom.h>
#include <X11/extensions/Xfixes.h>
#include <string.h>

// One unmapped selection owner per capture worker, created on first use.
static Window window;
static Atom clipboard, targets, utf8;
static int changed;
static unsigned char text[CLIPBOARD_LIMIT];
static size_t length;
static bool watching, reading;
static int64_t deadline;

static void init(Display *d) {
    if (window)
        return;
    window = XCreateSimpleWindow(d, DefaultRootWindow(d), 0, 0, 1, 1, 0, 0, 0);
    clipboard = XInternAtom(d, "CLIPBOARD", False);
    targets = XInternAtom(d, "TARGETS", False);
    utf8 = XInternAtom(d, "UTF8_STRING", False);
    int base, error;
    if (XFixesQueryExtension(d, &base, &error)) {
        changed = base + XFixesSelectionNotify;
        XFixesSelectSelectionInput(d, window, clipboard, XFixesSetSelectionOwnerNotifyMask);
    }
}

void clipboard_cancel(void) {
    watching = reading = false;
}

// Arm before forwarding Ctrl+C/X. Only fetch a fresh selection, never an old
// password or other clipboard contents when the application ignores Copy.
void clipboard_watch(Display *d) {
    init(d);
    watching = changed != 0;
    reading = false;
    deadline = now_ms() + 1500;
    if (!watching)
        record(STATUS, "clipboard-unavailable", 21);
}

bool clipboard_set(Display *d, const char *hex) {
    static const char digits[] = "0123456789abcdef";
    size_t n = strlen(hex);
    if (!n || n % 2 || n > sizeof(text) * 2)
        return false;
    init(d);
    clipboard_cancel();
    for (size_t i = 0; i < n; i += 2) {
        const char *hi = strchr(digits, hex[i]), *lo = strchr(digits, hex[i + 1]);
        if (!hi || !lo)
            return false;
        text[i / 2] = (hi - digits) * 16 + (lo - digits);
    }
    length = n / 2;
    XSetSelectionOwner(d, clipboard, window, CurrentTime);
    return XGetSelectionOwner(d, clipboard) == window;
}

static void serve(Display *d, XSelectionRequestEvent *r) {
    Atom property = r->property ? r->property : r->target;
    XEvent reply = {0};
    reply.xselection = (XSelectionEvent){.type = SelectionNotify, .requestor = r->requestor,
        .selection = r->selection, .target = r->target, .time = r->time, .property = property};
    if (r->target == targets) {
        Atom types[] = {targets, utf8};
        XChangeProperty(d, r->requestor, property, XA_ATOM, 32, PropModeReplace,
                        (unsigned char *)types, 2);
    } else if (r->target == utf8) {
        XChangeProperty(d, r->requestor, property, utf8, 8, PropModeReplace, text, length);
    } else {
        reply.xselection.property = None;
    }
    XSendEvent(d, r->requestor, False, 0, &reply);
    XFlush(d);
}

void clipboard_event(Display *d, XEvent *e) {
    if (!window)
        return;
    if (e->type == SelectionRequest && e->xselectionrequest.owner == window &&
        e->xselectionrequest.selection == clipboard) {
        serve(d, &e->xselectionrequest);
    } else if (e->type == SelectionClear && e->xselectionclear.selection == clipboard) {
        memset(text, 0, length);
        length = 0;
    } else if (watching && e->type == changed && now_ms() < deadline) {
        XFixesSelectionNotifyEvent *change = (XFixesSelectionNotifyEvent *)e;
        if (!change->owner || change->owner == window || change->selection != clipboard)
            return;
        watching = false;
        reading = true;
        XConvertSelection(d, clipboard, utf8, clipboard, window, change->timestamp);
        XFlush(d);
    } else if (reading && e->type == SelectionNotify && e->xselection.requestor == window &&
               e->xselection.selection == clipboard && e->xselection.target == utf8) {
        reading = false;
        Atom type;
        int format;
        unsigned long n, after;
        unsigned char *data = NULL;
        if (now_ms() < deadline && e->xselection.property == clipboard &&
            XGetWindowProperty(d, window, clipboard, 0, CLIPBOARD_LIMIT / 4, True, utf8,
                               &type, &format, &n, &after, &data) == Success &&
            type == utf8 && format == 8 && !after && n && !memchr(data, 0, n))
            record(CLIPBOARD_TEXT, data, n);
        else
            record(STATUS, "clipboard-unavailable", 21);
        XFree(data);
        XDeleteProperty(d, window, clipboard);
    }
}

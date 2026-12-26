#include "clipboard.h"
#include "timing.h"
#include "video.h"
#include <X11/Xatom.h>
#include <X11/extensions/Xfixes.h>
#include <stdlib.h>
#include <string.h>

// The X11 selection can outlive a paste. Serve it from one unmapped window
// until another application takes ownership or this capture worker exits.
static Window window;
static Atom clipboard, targets, utf8, png, incr;
static int changed;
static unsigned char *owned;
static size_t length;
static Atom format;

static bool watching, incremental;
static Atom requested;
static Time timestamp;
static int64_t deadline;
static unsigned char *incoming;
static size_t received, capacity;

static void init(Display *d) {
    if (window)
        return;
    window = XCreateSimpleWindow(d, DefaultRootWindow(d), 0, 0, 1, 1, 0, 0, 0);
    XSelectInput(d, window, PropertyChangeMask);
    clipboard = XInternAtom(d, "CLIPBOARD", False);
    targets = XInternAtom(d, "TARGETS", False);
    utf8 = XInternAtom(d, "UTF8_STRING", False);
    png = XInternAtom(d, "image/png", False);
    incr = XInternAtom(d, "INCR", False);
    int base, error;
    if (XFixesQueryExtension(d, &base, &error)) {
        changed = base + XFixesSelectionNotify;
        XFixesSelectSelectionInput(d, window, clipboard, XFixesSetSelectionOwnerNotifyMask);
    }
}

void clipboard_cancel(void) {
    watching = incremental = false;
    requested = None;
    free(incoming);
    incoming = NULL;
    received = capacity = 0;
}

static void failed(void) {
    clipboard_cancel();
    record(STATUS, "clipboard-unavailable", 21);
}

// Only ask for data after a fresh owner notification following Ctrl+C/X.
void clipboard_watch(Display *d) {
    init(d);
    clipboard_cancel();
    if (!changed) {
        failed();
        return;
    }
    watching = true;
    deadline = now_ms() + 1500;
}

// ICCCM INCR: send one chunk per property deletion and finish with an
// empty property. A clipboard manager may read concurrently with the app.
#define CHUNK (64 * 1024)
#define MAX_READERS 8
typedef struct {
    Window requestor;
    Atom property;
    size_t offset;
    long mask;
    int64_t deadline;
} Reader;
static Reader readers[MAX_READERS];

static void finish_reader(Display *d, Reader *r) {
    XSelectInput(d, r->requestor, r->mask);
    r->requestor = None;
}

static void clear_owned(Display *d) {
    for (int i = 0; i < MAX_READERS; i++)
        if (readers[i].requestor)
            finish_reader(d, &readers[i]);
    free(owned);
    owned = NULL;
    length = 0;
}

bool clipboard_set(Display *d, bool image, unsigned char *data, size_t size) {
    init(d);
    clipboard_cancel();
    XSetSelectionOwner(d, clipboard, window, CurrentTime);
    if (XGetSelectionOwner(d, clipboard) != window)
        return false;
    clear_owned(d);
    owned = data;
    length = size;
    format = image ? png : utf8;
    return true;
}

static bool start_reader(Display *d, Window requestor, Atom property) {
    Reader *slot = NULL;
    for (int i = 0; i < MAX_READERS; i++) {
        Reader *r = &readers[i];
        if (r->requestor && now_ms() >= r->deadline)
            finish_reader(d, r);
        if (r->requestor == requestor)
            return false;
        if (!r->requestor)
            slot = r;
    }
    XWindowAttributes attr;
    if (!slot || !XGetWindowAttributes(d, requestor, &attr))
        return false;
    *slot = (Reader){requestor, property, 0, attr.your_event_mask, now_ms() + 10000};
    XSelectInput(d, requestor, attr.your_event_mask | PropertyChangeMask);
    unsigned long bytes = length;
    XChangeProperty(d, requestor, property, incr, 32, PropModeReplace, (unsigned char *)&bytes, 1);
    return true;
}

static void send_chunk(Display *d, XPropertyEvent *event) {
    for (int i = 0; i < MAX_READERS; i++) {
        Reader *r = &readers[i];
        if (r->requestor != event->window || r->property != event->atom)
            continue;
        size_t n = length - r->offset;
        if (n > CHUNK)
            n = CHUNK;
        XChangeProperty(d, r->requestor, r->property, format, 8, PropModeReplace,
                        owned + r->offset, n);
        r->offset += n;
        r->deadline = now_ms() + 10000;
        if (!n)
            finish_reader(d, r);
        XFlush(d);
        return;
    }
}

static void serve(Display *d, XSelectionRequestEvent *r) {
    Atom property = r->property ? r->property : r->target;
    XEvent reply = {0};
    reply.xselection = (XSelectionEvent){.type = SelectionNotify, .requestor = r->requestor,
        .selection = r->selection, .target = r->target, .time = r->time, .property = property};
    if (!owned) {
        reply.xselection.property = None;
    } else if (r->target == targets) {
        Atom types[] = {targets, format};
        XChangeProperty(d, r->requestor, property, XA_ATOM, 32, PropModeReplace,
                        (unsigned char *)types, 2);
    } else if (r->target == format && length <= CHUNK) {
        XChangeProperty(d, r->requestor, property, format, 8, PropModeReplace, owned, length);
    } else if (r->target != format || !start_reader(d, r->requestor, property)) {
        reply.xselection.property = None;
    }
    XSendEvent(d, r->requestor, False, 0, &reply);
    XFlush(d);
}

static void request(Display *d, Atom target) {
    requested = target;
    XConvertSelection(d, clipboard, target, clipboard, window, timestamp);
    XFlush(d);
}

static void deliver(const unsigned char *data, size_t n) {
    if (!n || (requested == utf8 && memchr(data, 0, n)) ||
        (requested == png && (n < 8 || memcmp(data, "\x89PNG\r\n\x1a\n", 8)))) {
        failed();
        return;
    }
    record(requested == png ? CLIPBOARD_PNG : CLIPBOARD_TEXT, data, n);
    clipboard_cancel();
}

static void receive_property(Display *d) {
    Atom type;
    int bits;
    unsigned long n, after;
    unsigned char *data = NULL;
    // Deleting the property acknowledges each chunk to the selection owner.
    long limit = requested == targets ? 4096 : (CLIPBOARD_LIMIT - received + 3) / 4;
    if (XGetWindowProperty(d, window, clipboard, 0, limit, True, AnyPropertyType,
                           &type, &bits, &n, &after, &data) != Success || after) {
        XDeleteProperty(d, window, clipboard);
        failed();
    } else if (requested == targets) {
        Atom preferred = utf8;
        if (type == XA_ATOM && bits == 32)
            for (unsigned long i = 0; i < n; ++i)
                if (((Atom *)data)[i] == png)
                    preferred = png;
        request(d, preferred);
    } else if (!incremental && type == incr && bits == 32 && n) {
        if (*(unsigned long *)data > CLIPBOARD_LIMIT)
            failed();
        else
            incremental = true;
    } else if (type != requested || bits != 8 || n > CLIPBOARD_LIMIT - received) {
        failed();
    } else if (!incremental) {
        deliver(data, n);
    } else if (!n) {
        deliver(incoming, received);
    } else {
        if (received + n > capacity) {
            capacity = 2 * (received + n);
            if (capacity > CLIPBOARD_LIMIT)
                capacity = CLIPBOARD_LIMIT;
            unsigned char *next = realloc(incoming, capacity);
            if (!next) {
                failed();
                XFree(data);
                return;
            }
            incoming = next;
        }
        memcpy(incoming + received, data, n);
        received += n;
    }
    XFree(data);
}

void clipboard_event(Display *d, XEvent *e) {
    if (!window)
        return;
    if ((watching || requested) && now_ms() > deadline)
        clipboard_cancel();
    if (e->type == SelectionRequest && e->xselectionrequest.owner == window &&
        e->xselectionrequest.selection == clipboard) {
        serve(d, &e->xselectionrequest);
    } else if (e->type == SelectionClear && e->xselectionclear.selection == clipboard &&
               XGetSelectionOwner(d, clipboard) != window) {
        clear_owned(d);
    } else if (e->type == PropertyNotify && e->xproperty.state == PropertyDelete && owned) {
        send_chunk(d, &e->xproperty);
    } else if (watching && e->type == changed) {
        XFixesSelectionNotifyEvent *change = (XFixesSelectionNotifyEvent *)e;
        if (!change->owner || change->owner == window || change->selection != clipboard)
            return;
        watching = false;
        timestamp = change->timestamp;
        deadline = now_ms() + 10000;
        request(d, targets);
    } else if (requested && e->type == SelectionNotify && e->xselection.requestor == window &&
               e->xselection.selection == clipboard && e->xselection.target == requested) {
        if (e->xselection.property == clipboard)
            receive_property(d);
        else if (requested == targets)
            request(d, utf8);
        else
            failed();
    } else if (incremental && e->type == PropertyNotify && e->xproperty.window == window &&
               e->xproperty.atom == clipboard && e->xproperty.state == PropertyNewValue) {
        receive_property(d);
    }
}

#include "input.h"
#include "clipboard.h"
#include "timing.h"
#include "cursor.h"
#include "popups.h"
#include "video.h"
#include <X11/Xatom.h>
#include <X11/Xutil.h>
#include <X11/extensions/XShm.h>
#include <X11/extensions/Xcomposite.h>
#include <X11/extensions/Xdamage.h>
#include <X11/extensions/Xfixes.h>
#include <X11/extensions/Xrandr.h>
#include <errno.h>
#include <poll.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/shm.h>
#include <time.h>
#include <unistd.h>

static Display *d;
static Window root;
static int xerror;
static volatile sig_atomic_t stopped;

static void stop(int sig) {
    (void)sig;
    stopped = 1;
}

static int on_error(Display *display, XErrorEvent *e) {
    (void)display;
    xerror = e->error_code;
    return 0;
}

// Use the window manager's top-level client list. Hex-encode untrusted X
// properties so titles cannot affect record boundaries or introduce IDs.
static unsigned char *property(Window win, const char *name, int bits, unsigned long *n) {
    Atom actual;
    int format;
    unsigned long after;
    unsigned char *data = NULL;
    int rc = XGetWindowProperty(d, win, XInternAtom(d, name, False), 0, 4096, False,
                                AnyPropertyType, &actual, &format, n, &after, &data);
    if (rc == Success && format == bits && *n)
        return data;
    XFree(data);
    return NULL;
}

static void field(const char *text) {
    putchar('\t');
    if (text) {
        for (int i = 0; i < 2048 && text[i]; ++i)
            printf("%02x", (unsigned char)text[i]);
    }
}

static void list_sources(bool bounds) {
    int count = 0;
    XRRMonitorInfo *monitors = XRRGetMonitors(d, root, True, &count);
    for (int i = 0; i < count; ++i) {
        XRRMonitorInfo m = monitors[i];
        char *name = XGetAtomName(d, m.name);
        printf("m%lu\t%d\t%d\t1", m.name, m.width, m.height);
        field("Display");
        field(name);
        if (bounds)
            printf("\t%d\t%d", m.x, m.y);
        putchar('\n');
        XFree(name);
    }
    if (monitors)
        XRRFreeMonitors(monitors);
    unsigned long count_windows;
    Window *list = (Window *)property(root, "_NET_CLIENT_LIST_STACKING", 32, &count_windows);
    if (!list)
        list = (Window *)property(root, "_NET_CLIENT_LIST", 32, &count_windows);
    if (!list)
        return;
    Atom type = XInternAtom(d, "_NET_WM_WINDOW_TYPE_NORMAL", False);
    Atom dialog = XInternAtom(d, "_NET_WM_WINDOW_TYPE_DIALOG", False);
    Atom utility = XInternAtom(d, "_NET_WM_WINDOW_TYPE_UTILITY", False);
    for (unsigned long i = count_windows; i; --i) {
        Window w = list[i - 1];
        XWindowAttributes attr;
        if (!w || w == root || !XGetWindowAttributes(d, w, &attr) || attr.override_redirect ||
            attr.class != InputOutput || attr.width < 2 || attr.height < 2)
            continue;
        unsigned long n;
        Atom *types = (Atom *)property(w, "_NET_WM_WINDOW_TYPE", 32, &n);
        if (types) {
            bool include = types[0] == type || types[0] == dialog || types[0] == utility;
            XFree(types);
            if (!include)
                continue;
        }
        char *title = (char *)property(w, "_NET_WM_NAME", 8, &n);
        if (!title)
            title = (char *)property(w, "WM_NAME", 8, &n);
        XClassHint hint = {0};
        XGetClassHint(d, w, &hint);
        int x = 0, y = 0;
        Window child;
        if (bounds)
            XTranslateCoordinates(d, w, root, 0, 0, &x, &y, &child);
        printf("0x%lx\t%d\t%d\t%d", w, attr.width, attr.height, attr.map_state == IsViewable);
        field(hint.res_class ? hint.res_class : hint.res_name);
        field(title);
        if (bounds)
            printf("\t%d\t%d", x, y);
        putchar('\n');
        XFree(hint.res_name);
        XFree(hint.res_class);
        XFree(title);
    }
    XFree(list);
}

static bool monitor(Source *s, Atom name, bool check) {
    int count = 0;
    bool ok = false;
    XRRMonitorInfo *monitors = XRRGetMonitors(d, root, True, &count);
    for (int i = 0; i < count; ++i) {
        XRRMonitorInfo m = monitors[i];
        if (m.name == name) {
            ok = !check ||
                 (s->x == m.x && s->y == m.y && s->width == m.width && s->height == m.height);
            s->x = m.x;
            s->y = m.y;
            s->width = m.width;
            s->height = m.height;
            break;
        }
    }
    if (monitors)
        XRRFreeMonitors(monitors);
    return ok;
}

static XShmSegmentInfo shm;
static XImage *shared_image;
static Pixmap pixmap;
static int border, main_width, main_height;

static void close_source(bool resizing) {
    close_video(resizing);
    if (shared_image) {
        XShmDetach(d, &shm);
        XDestroyImage(shared_image);
        shmdt(shm.shmaddr);
        shared_image = NULL;
    }
    if (pixmap)
        XFreePixmap(d, pixmap);
    pixmap = None;
}

static XImage *new_shared_image(Source *s, XWindowAttributes *attr) {
    if (!XShmQueryExtension(d))
        return NULL;
    XImage *img =
        XShmCreateImage(d, attr->visual, attr->depth, ZPixmap, NULL, &shm, s->width, s->height);
    if (!img)
        return NULL;
    shm.shmid = shmget(IPC_PRIVATE, (size_t)img->bytes_per_line * img->height, IPC_CREAT | 0600);
    if (shm.shmid >= 0) {
        shm.shmaddr = shmat(shm.shmid, NULL, 0);
        if (shm.shmaddr != (char *)-1) {
            img->data = shm.shmaddr;
            shm.readOnly = False;
            XSync(d, False);
            xerror = 0;
            bool attached = XShmAttach(d, &shm);
            XSync(d, False);
            shmctl(shm.shmid, IPC_RMID, NULL);
            if (attached && !xerror)
                return img;
            shmdt(shm.shmaddr);
        } else {
            shmctl(shm.shmid, IPC_RMID, NULL);
        }
    }
    XDestroyImage(img);
    return NULL;
}

static bool prepare(Source *s) {
    XWindowAttributes attr;
    if (!XGetWindowAttributes(d, s->win, &attr) || attr.map_state != IsViewable)
        return false;
    if (s->win != root) {
        main_width = attr.width;
        main_height = attr.height;
        popups_bounds(s, main_width, main_height);
        border = attr.border_width;
        xerror = 0;
        pixmap = XCompositeNameWindowPixmap(d, s->win);
        XSync(d, False);
        if (!pixmap || xerror)
            return false;
    }
    if (s->width < 2 || s->height < 2 || s->width > 16384 || s->height > 16384 ||
        s->height * s->width > 64000000 || attr.visual->red_mask != 0xff0000)
        return false;
    shared_image = new_shared_image(s, &attr);
    return true;
}

static bool grab(Source *s, int fps, int limit, const char *codec) {
    // The root drawable is used exclusively for an explicit monitor selection.
    int x = s->x + border, y = s->y + border;
    Drawable src = s->win == root ? root : popups_draw(s, pixmap, border, &x, &y);
    if (!src)
        return false;
    XImage *img = shared_image;
    if (img) {
        if (!XShmGetImage(d, src, img, x, y, AllPlanes))
            return false;
    } else {
        img = XGetImage(d, src, x, y, s->width, s->height, AllPlanes, ZPixmap);
    }
    bool ok = img && img->bits_per_pixel == 32 && img->byte_order == LSBFirst &&
              video(img, fps, limit, codec);
    if (img && !shared_image)
        XDestroyImage(img);
    return ok;
}

static bool commands(Source *s, int *pending, bool paused, bool *restart, const char **codec) {
    static char buf[16384];
    static size_t used, size, received;
    static unsigned char *payload;
    static bool image;
    ssize_t n = read(STDIN_FILENO, buf + used, sizeof(buf) - used);
    if (n <= 0) {
        free(payload);
        return false;
    }
    used += n;
    size_t start = 0;
    while (start < used) {
        // Clipboard bytes can include any command delimiter. Even when paused,
        // consume the entire announced length before interpreting more lines.
        if (payload) {
            size_t count = used - start;
            if (count > size - received)
                count = size - received;
            memcpy(payload + received, buf + start, count);
            start += count;
            received += count;
            if (received == size) {
                if (paused)
                    free(payload);
                else
                    handle_paste(s, image, payload, size);
                payload = NULL;
            }
            continue;
        }
        char *line = buf + start;
        char *end = memchr(line, '\n', used - start);
        if (!end)
            break;
        *end = 0;
        start = end - buf + 1;
        if (!strncmp(line, "paste ", 6)) {
            char type[5];
            if (sscanf(line, "paste %4s %zu", type, &size) != 2 || !size ||
                size > CLIPBOARD_LIMIT || (strcmp(type, "text") && strcmp(type, "png")))
                return false;
            image = !strcmp(type, "png");
            received = 0;
            payload = malloc(size);
            if (!payload)
                return false;
        } else if (!strcmp(line, "ack")) {
            if (*pending > 0)
                --*pending;
        } else if (!strcmp(line, "video-refresh") || !strcmp(line, "video-jpeg")) {
            if (!strcmp(line, "video-jpeg"))
                *codec = "jpeg";
            *restart = true;
        } else if (!strcmp(line, "release")) {
            release_inputs(d);
        } else if (!paused) {
            handle_input(s, line);
        }
    }
    used -= start;
    if (start)
        memmove(buf, buf + start, used);
    return used < sizeof(buf);
}

// Damage on root includes every monitor. Only download the selected rectangle
// if the changed region intersects it.
static bool consume_damage(Damage damage, XserverRegion area, XserverRegion changes) {
    if (!damage)
        return true;
    XDamageSubtract(d, damage, None, changes);
    if (!area)
        return true;
    XFixesIntersectRegion(d, changes, changes, area);
    int n = 0;
    XRectangle *rects = XFixesFetchRegion(d, changes, &n);
    XFree(rects);
    return n > 0;
}

static int stream(Source *s, Atom output, int fps, int limit, const char *codec, bool with_cursor,
                  bool metrics) {
    bool preview = !strcmp(codec, "preview");
    if (output) {
        if (!monitor(s, output, false))
            return 1;
        XRRSelectInput(
            d, root, RRScreenChangeNotifyMask | RRCrtcChangeNotifyMask | RROutputChangeNotifyMask);
    } else {
        int event, error, major, minor;
        if (s->win == root || !s->win || !XCompositeQueryExtension(d, &event, &error) ||
            !XCompositeQueryVersion(d, &major, &minor))
            return 1;
        XSelectInput(d, s->win, StructureNotifyMask);
        XCompositeRedirectWindow(d, s->win, CompositeRedirectAutomatic);
        XSync(d, False);
        if (xerror)
            return 1;
    }
    if (preview) {
        // Give a newly redirected, previously obscured application time to repaint.
        struct timespec wait = {0, 80000000};
        nanosleep(&wait, NULL);
        return prepare(s) && grab(s, fps, limit, codec) ? 0 : 1;
    }
    int damage_event = -1, rr_event = -1, error;
    Damage damage = None;
    if (XDamageQueryExtension(d, &damage_event, &error))
        damage = XDamageCreate(d, s->win, XDamageReportNonEmpty);
    if (!output)
        popups_start(s, damage != None);
    XserverRegion area = None, changes = None;
    int fixes_event;
    if (damage && output && XFixesQueryExtension(d, &fixes_event, &error)) {
        XRectangle rect = {s->x, s->y, s->width, s->height};
        area = XFixesCreateRegion(d, &rect, 1);
        changes = XFixesCreateRegion(d, NULL, 0);
    }
    XRRQueryExtension(d, &rr_event, &error);
    CursorTracker cursor = {0};
    if (with_cursor)
        cursor_start(&cursor, d);
    struct pollfd fds[] = {{ConnectionNumber(d), POLLIN, 0}, {STDIN_FILENO, POLLIN, 0}};
    int pending = 0;
    bool paused = false, reset = true, dirty = true, refresh = !output;
    bool deferred = false;
    unsigned skipped = 0, reported = 0;
    int64_t next = 0, next_cursor = 0;
    while (!stopped) {
        while (XPending(d)) {
            XEvent e;
            XNextEvent(d, &e);
            clipboard_event(d, &e);
            if (e.type == DestroyNotify && e.xdestroywindow.window == s->win)
                return 0;
            if (!output && popups_event(s, &e))
                refresh = true;
            if (damage && e.type == damage_event + XDamageNotify)
                dirty = true;
            if (cursor.enabled && e.type == cursor.event)
                cursor.changed = true;
            if (output &&
                (e.type == rr_event + RRScreenChangeNotify || e.type == rr_event + RRNotify)) {
                if (!monitor(s, output, true))
                    return 1;
            }
            if (e.type == UnmapNotify && e.xunmap.window == s->win && !paused) {
                release_inputs(d);
                close_source(false);
                paused = true;
                deferred = false;
                cursor.visible = false;
                if (!record(STATUS, "paused", 6))
                    return 1;
            } else if (e.type == MapNotify && e.xmap.window == s->win) {
                paused = false;
                dirty = reset = true;
            } else if (e.type == ConfigureNotify && e.xconfigure.window == s->win && !output &&
                       (main_width != e.xconfigure.width || main_height != e.xconfigure.height ||
                        border != e.xconfigure.border_width)) {
                dirty = reset = true;
            }
        }
        if (refresh && !paused) {
            refresh = false;
            if (popups_refresh(s)) {
                dirty = true;
                if (!reset) {
                    int w = s->width, h = s->height;
                    popups_bounds(s, main_width, main_height);
                    reset = s->width != w || s->height != h;
                }
            }
        }
        // Sample damage at the configured rate. With three outstanding frames,
        // keep only the latest dirty sample. Count a skip only when another
        // update supersedes it, never for a static or minimized source.
        int timeout = -1;
        bool sample = metrics && damage && dirty && !reset;
        if (!paused && ((pending < 3 && (dirty || deferred || !damage)) || sample)) {
            int64_t delay = next - now_ms();
            if (delay <= 0) {
                next = now_ms() + 1000 / fps;
                bool changed = (dirty || !damage) && consume_damage(damage, area, changes);
                dirty = false;
                if (changed && deferred)
                    ++skipped;
                if (pending >= 3) {
                    deferred |= changed;
                    continue;
                }
                if (!changed && !deferred && !reset)
                    continue;
                deferred = false;
                if (reset) {
                    close_source(true);
                    if (!prepare(s))
                        return 1;
                    reset = false;
                }
                if (reported != skipped) {
                    char status[48];
                    int len = snprintf(status, sizeof(status), "skipped %u", skipped);
                    if (!record(STATUS, status, len))
                        return 1;
                    reported = skipped;
                }
                if (!grab(s, fps, limit, codec))
                    return 1;
                ++pending;
                continue;
            }
            timeout = (int)delay;
        }
        if (cursor.enabled && !paused && !reset) {
            int64_t now = now_ms();
            if (next_cursor <= now) {
                if (!cursor_update(&cursor, s))
                    return 1;
                next_cursor = now + 16;
            }
            if (timeout < 0 || timeout > next_cursor - now)
                timeout = (int)(next_cursor - now);
        }
        if (poll(fds, 2, timeout) < 0 && errno != EINTR)
            return 1;
        if (fds[1].revents) {
            bool restart = false;
            if (!commands(s, &pending, paused, &restart, &codec))
                break;
            if (restart) {
                // Refresh even a static window. Outstanding frames still
                // count until the viewer acknowledges each one.
                dirty = reset = true;
                if (!strcmp(codec, "jpeg") && fps > 15)
                    fps = 15;
            }
        }
    }
    return 0;
}

int main(int argc, char **argv) {
    signal(SIGPIPE, SIG_IGN);
    signal(SIGTERM, stop);
    d = XOpenDisplay(NULL);
    if (!d) {
        fprintf(stderr, "Cannot open the X11 display. Run xshare inside your desktop session.\n");
        return 2;
    }
    XSetErrorHandler(on_error);
    root = DefaultRootWindow(d);
    if (argc == 2 && !strcmp(argv[1], "watch")) {
        // Keep this session's X connection open until the server goes away.
        // No event selection or capture. poll still reports POLLHUP/POLLERR.
        struct pollfd fd = {.fd = ConnectionNumber(d)};
        signal(SIGTERM, SIG_DFL);
        puts("ready");
        fflush(stdout);
        while (poll(&fd, 1, -1) < 0 && errno == EINTR) {}
        return 0;
    }
    if (argc == 3 && !strcmp(argv[1], "pid")) {
        printf("%ld\n", window_pid(d, strtoul(argv[2], NULL, 0)));
        XCloseDisplay(d);
        return 0;
    }
    if ((argc == 2 || argc == 3) && !strcmp(argv[1], "list")) {
        list_sources(argc == 3 && !strcmp(argv[2], "bounds"));
        XCloseDisplay(d);
        return 0;
    }
    if (argc < 5 || argc > 7)
        return 2;
    Atom output = argv[1][0] == 'm' ? strtoul(argv[1] + 1, NULL, 10) : 0;
    Source source = {.d = d, .root = root, .win = output ? root : strtoul(argv[1], NULL, 0)};
    int fps = atoi(argv[2]), height = atoi(argv[3]);
    if (fps < 1 || fps > 60 || height < 90 || height > 2160)
        return 2;
    bool cursor = false, metrics = false;
    for (int i = 5; i < argc; ++i) {
        cursor |= !strcmp(argv[i], "cursor");
        metrics |= !strcmp(argv[i], "metrics");
    }
    int result = stream(&source, output, fps, height, argv[4], cursor, metrics);
    release_inputs(d);
    close_source(false);
    XCloseDisplay(d);
    return result;
}

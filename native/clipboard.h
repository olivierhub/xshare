#pragma once
#include <X11/Xlib.h>
#include <stdbool.h>

#define CLIPBOARD_LIMIT (64 * 1024)

void clipboard_watch(Display *d);
void clipboard_cancel(void);
bool clipboard_set(Display *d, const char *hex);
void clipboard_event(Display *d, XEvent *event);

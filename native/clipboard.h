#pragma once
#include <X11/Xlib.h>
#include <stdbool.h>
#include <stddef.h>

#define CLIPBOARD_LIMIT (32 * 1024 * 1024)

void clipboard_watch(Display *d);
void clipboard_cancel(void);
bool clipboard_set(Display *d, bool image, unsigned char *data, size_t size);
void clipboard_event(Display *d, XEvent *event);

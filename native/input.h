#pragma once
#include <X11/Xlib.h>
#include <stdbool.h>
#include <stddef.h>

// Coordinates are relative to the window, or to the chosen monitor within root.
typedef struct {
    Display *d;
    Window root, win;
    int x, y, width, height;
} Source;

void release_inputs(Display *d);
void handle_paste(Source *s, bool image, unsigned char *data, size_t size);
void handle_input(Source *s, const char *line);
bool source_visible_at(Source *s, int root_x, int root_y);

#pragma once
#include "input.h"

typedef struct {
    int event;
    bool enabled, changed, visible;
    int x, y, width, height;
} CursorTracker;

void cursor_start(CursorTracker *cursor, Display *d);
bool cursor_update(CursorTracker *cursor, Source *s);

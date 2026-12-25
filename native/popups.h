#pragma once
#include "input.h"

long window_pid(Display *d, Window win);
void popups_start(Source *s, bool damage);
bool popups_event(Source *s, XEvent *event);
bool popups_refresh(Source *s);
void popups_bounds(Source *s, int width, int height);
bool popups_include(Window w);
Drawable popups_draw(Source *s, Pixmap main, int border, int *x, int *y);

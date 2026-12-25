#pragma once
#include <X11/Xlib.h>

// A zero physical code means a committed character, with no subsequent keyup.
// A positive result requests a retry after this many milliseconds.
int press_character(Display *d, KeyCode physical, unsigned character, KeyCode held[256]);
void restore_text_keys(Display *d);

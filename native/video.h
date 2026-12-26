#pragma once
#include <X11/Xlib.h>
#include <stdbool.h>

// Each stdout record is a big-endian size followed by a tag and payload.
// The browser receives the tag and payload together as one WebSocket message.
enum { STATUS = 0, NVENC = 1, X264 = 2, JPEG = 3, CURSOR_IMAGE = 4, CLIPBOARD_TEXT = 6, CLIPBOARD_PNG = 7, KEY = 128 };
bool record(unsigned char tag, const void *payload, int size);
bool video(XImage *img, int fps, int height, const char *codec);
void close_video(bool resizing);

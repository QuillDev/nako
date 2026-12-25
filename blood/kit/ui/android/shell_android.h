// Between the Android window and the activity around it.
#pragma once
#include <stdbool.h>
#include <stdint.h>
struct ANativeWindow;

// From the activity. `scale` is pixels a point. A NULL window waits until the app has let the last one go.
void ui_android_window(struct ANativeWindow *win, uint32_t w, uint32_t h, float scale);
void ui_android_event(uint32_t kind, uint32_t mods, int32_t a, int32_t b);

// To the activity, from the app's thread.
void ui_android_on_field(bool active);
void ui_android_on_theme(bool light);
void ui_android_on_raise(void);
uint64_t ui_android_clipboard_read(uint8_t *out, uint64_t cap);
bool ui_android_clipboard_write(const uint8_t *text, uint64_t n);

// The Android window for ui: one ANativeWindow drawn with the Linux renderer (../linux/wgpu_linux.c).
// The activity's thread hands over windows and input. The app's thread owns the renderer.
#include "shell_android.h"
#include "../linux/ui_linux.h"
#include <android/native_window.h>
#include <math.h>
#include <pthread.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#define EV_TICK 1u
#define EV_RESIZE 2u
#define EV_MOVE 3u
#define EV_SCROLL 6u
#define EV_BLUR 12u
#define EV_FOCUS 13u
#define HOST 1uLL
#define TICK_NS 8333333uLL
// With nothing on the screen the app only keeps its connection.
#define HIDDEN_WAIT_MS 500uLL

static pthread_mutex_t mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t wake;
static pthread_once_t once = PTHREAD_ONCE_INIT;

static struct {
    // Under mu.
    HostEvent *q;
    size_t len, cap;
    ANativeWindow *next;   // The window to draw on from now, with next_w by next_h pixels.
    uint32_t next_w, next_h;
    float next_scale;
    bool moved;            // next isn't in use yet.
    // The app's thread.
    UiGpu *gpu;
    ANativeWindow *win;
    uint32_t w_pt, h_pt;
    float scale;
    bool animating;
    uint64_t tick_at;
} s;

static void setup(void) {
    pthread_condattr_t a;
    pthread_condattr_init(&a);
    pthread_condattr_setclock(&a, CLOCK_MONOTONIC);
    pthread_cond_init(&wake, &a);
    pthread_condattr_destroy(&a);
}

static uint64_t now_ns(void) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return (uint64_t)t.tv_sec * 1000000000uLL + (uint64_t)t.tv_nsec;
}

static void wait_until(uint64_t at) {
    struct timespec t = { (time_t)(at / 1000000000uLL), (long)(at % 1000000000uLL) };
    pthread_cond_timedwait(&wake, &mu, &t);
}

// Caller holds mu. Nothing is dropped: a long paste is thousands of these.
static void push(HostEvent ev) {
    HostEvent *last = s.len ? &s.q[s.len - 1] : NULL;
    if (last && last->kind == ev.kind && last->mods == ev.mods) {
        if (ev.kind == EV_MOVE || ev.kind == EV_RESIZE || ev.kind == EV_TICK) { *last = ev; return; }
        if (ev.kind == EV_SCROLL) { last->a += ev.a; last->b += ev.b; last->t_ns = ev.t_ns; return; }
    }
    if (s.len == s.cap) {
        size_t cap = s.cap ? s.cap * 2 : 64;
        HostEvent *q = realloc(s.q, cap * sizeof *q);
        if (!q) return;
        s.q = q;
        s.cap = cap;
    }
    s.q[s.len++] = ev;
}

void ui_android_event(uint32_t kind, uint32_t mods, int32_t a, int32_t b) {
    pthread_once(&once, setup);
    pthread_mutex_lock(&mu);
    push((HostEvent){ .kind = kind, .mods = mods, .a = a, .b = b, .t_ns = now_ns() });
    pthread_cond_broadcast(&wake);
    pthread_mutex_unlock(&mu);
}

void ui_android_window(ANativeWindow *win, uint32_t w, uint32_t h, float scale) {
    pthread_once(&once, setup);
    pthread_mutex_lock(&mu);
    if (win) ANativeWindow_acquire(win);
    if (s.next && s.moved) ANativeWindow_release(s.next);
    s.next = win;
    s.next_w = w;
    s.next_h = h;
    s.next_scale = scale;
    s.moved = true;
    pthread_cond_broadcast(&wake);
    // Android takes the window back as soon as this returns.
    if (!win) for (uint64_t until = now_ns() + 1500000000uLL; s.moved && s.gpu && now_ns() < until;) wait_until(until);
    pthread_mutex_unlock(&mu);
}

// Caller holds mu.
static void measure(void) {
    s.w_pt = (uint32_t)lroundf((float)s.next_w / s.next_scale);
    if (s.w_pt < 1u) s.w_pt = 1u;
    // Text stays sharp only when a point is the same number of pixels everywhere.
    s.scale = (float)s.next_w / (float)s.w_pt;
    // Up to a point of the bottom is off the screen, rather than a strip left undrawn.
    s.h_pt = (uint32_t)ceilf((float)s.next_h / s.scale - 0.01f);
    if (s.h_pt < 1u) s.h_pt = 1u;
}

// Caller holds mu, on the app's thread.
static void take_window(void) {
    if (!s.moved) return;
    ANativeWindow *old = s.win;
    s.win = s.next;
    s.moved = false;
    if (s.win) {
        measure();
        if (s.gpu) {
            (void)ui_gpu_set_window(s.gpu, s.win, s.next_w, s.next_h);
            ui_gpu_resize(s.gpu, s.w_pt, s.h_pt, s.scale);
        }
        push((HostEvent){ .kind = EV_RESIZE, .a = (int32_t)(s.w_pt * 16u), .b = (int32_t)(s.h_pt * 16u), .t_ns = now_ns() });
        if (!old) push((HostEvent){ .kind = EV_FOCUS, .t_ns = now_ns() });
    } else {
        if (s.gpu) (void)ui_gpu_set_window(s.gpu, NULL, 0, 0);
        push((HostEvent){ .kind = EV_BLUR, .t_ns = now_ns() });
    }
    if (old) ANativeWindow_release(old);
    pthread_cond_broadcast(&wake);
}

uint64_t blood_ui_capabilities(void) { return UI_CAP_UI_SCALE | UI_CAP_IME; }
uint64_t blood_ui_now_ns(void) { return now_ns(); }

// Waits for the activity's first window. The size asked for doesn't matter here.
uint64_t blood_ui_open(uint64_t w, uint64_t h, const uint8_t *title, uint64_t title_len, uint64_t kind) {
    (void)w; (void)h; (void)title; (void)title_len; (void)kind;
    pthread_once(&once, setup);
    if (s.gpu) return 0;
    pthread_mutex_lock(&mu);
    while (!s.win) {
        if (s.moved) take_window(); else pthread_cond_wait(&wake, &mu);
    }
    UiSurface at = { .kind = UI_SURFACE_ANDROID, .wl_surface = s.win };
    s.gpu = ui_gpu_create(&at, s.w_pt, s.h_pt, s.scale);
    if (s.gpu) (void)ui_gpu_set_window(s.gpu, s.win, s.next_w, s.next_h);
    pthread_mutex_unlock(&mu);
    return s.gpu ? HOST : 0;
}

uint64_t blood_ui_close(uint64_t host) {
    if (host != HOST || !s.gpu) return 0;
    pthread_mutex_lock(&mu);
    ui_gpu_destroy(s.gpu);
    s.gpu = NULL;
    if (s.win) ANativeWindow_release(s.win);
    s.win = NULL;
    pthread_cond_broadcast(&wake);
    pthread_mutex_unlock(&mu);
    return 0;
}

uint64_t blood_ui_poll(uint64_t host, uint64_t wait_ms, HostEvent *out, uint64_t cap) {
    if (host != HOST || !s.gpu || !out || !cap) return 0;
    pthread_mutex_lock(&mu);
    take_window();
    uint64_t now = now_ns();
    if (!s.win && wait_ms) wait_ms = HIDDEN_WAIT_MS;
    bool ticks = s.animating && s.win;
    uint64_t until = now + (wait_ms > 2000uLL ? 2000uLL : wait_ms) * 1000000uLL;
    if (ticks && s.tick_at < until) until = s.tick_at;
    while (!s.len && !s.moved && now < until) { wait_until(until); now = now_ns(); }
    take_window();
    if (ticks && now >= s.tick_at) {
        push((HostEvent){ .kind = EV_TICK, .t_ns = now });
        s.tick_at = now + TICK_NS;
    }
    uint64_t n = s.len < cap ? s.len : cap;
    memcpy(out, s.q, n * sizeof *out);
    s.len -= n;
    memmove(s.q, s.q + n, s.len * sizeof *out);
    pthread_mutex_unlock(&mu);
    return n;
}

// Android has no resize loop of its own to call back from.
uint64_t blood_ui_poll_live(uint64_t host, uint64_t wait_ms, HostEvent *out, uint64_t cap, UiLiveEventFn on_live, uint64_t ctx) {
    (void)on_live; (void)ctx;
    return blood_ui_poll(host, wait_ms, out, cap);
}

void blood_ui_wait(uint64_t wait_ms) {
    pthread_mutex_lock(&mu);
    if (wait_ms) wait_until(now_ns() + (wait_ms > 2000uLL ? 2000uLL : wait_ms) * 1000000uLL);
    pthread_mutex_unlock(&mu);
}

uint64_t blood_ui_post_event(uint64_t host, uint64_t kind, uint64_t mods, int64_t a, int64_t b) {
    if (host != HOST) return 0;
    ui_android_event((uint32_t)kind, (uint32_t)mods, (int32_t)a, (int32_t)b);
    return 1;
}

uint64_t blood_ui_present_frame(
    uint64_t host, const QuadInst *quads, uint64_t quad_n, const TriInst *tris, uint64_t tri_n, const IconRun *icons, uint64_t icon_n,
    const TextRun *runs, uint64_t run_n, const uint8_t *text, uint64_t text_n, const StrokeInst *strokes, uint64_t stroke_n,
    const ImageInst *images, uint64_t image_n, const ClipRect *clips, uint64_t clip_n, uint64_t flags, uint64_t side_milli
) {
    // The app draws its icons as images.
    (void)icons; (void)icon_n;
    if (host != HOST || !s.gpu || (flags & UI_PRESENT_OFFSCREEN)) return 0;
    bool active = (flags & 1uLL) != 0;
    if (active && !s.animating) s.tick_at = now_ns() + TICK_NS;
    s.animating = active;
    pthread_mutex_lock(&mu);
    bool gone = s.moved || !s.win;
    pthread_mutex_unlock(&mu);
    // The next poll takes the new window and asks for a redraw.
    if (gone) return 0;
    return ui_gpu_render_scene(s.gpu, tris, (uint32_t)tri_n, quads, (uint32_t)quad_n, runs, (uint32_t)run_n, text, text_n,
        strokes, (uint32_t)stroke_n, images, (uint32_t)image_n, clips, (uint32_t)clip_n, (float)side_milli / 256.0f);
}

uint64_t blood_ui_font(uint64_t host, uint64_t face, const uint8_t *spec, uint64_t n, uint64_t weight) {
    return host == HOST && s.gpu && face <= 255u && ui_gpu_register_face(s.gpu, (uint32_t)face, spec, n, (uint32_t)(weight > 3u ? 3u : weight));
}
float blood_ui_measure_text(uint64_t host, const uint8_t *text, uint64_t n, float size, uint64_t weight, const uint8_t *family, uint64_t family_n) {
    if (host != HOST || !s.gpu) return 0.0f;
    return ui_text_measure(ui_gpu_text(s.gpu), s.scale, text, n, size, (uint32_t)(weight < UI_FACE_SLOTS ? weight : 0u), family, family_n);
}
uint64_t blood_ui_font_metrics(uint64_t host, float size, uint64_t face, float *out, uint64_t cap) {
    if (host != HOST || !s.gpu || !out || cap < 4uLL || face >= UI_FACE_SLOTS) return 0;
    return ui_text_font_metrics(ui_gpu_text(s.gpu), size, (uint32_t)face, out) ? 4u : 0u;
}
uint64_t blood_ui_image(uint64_t host, uint64_t id, const uint8_t *rgba, uint64_t n, uint64_t w, uint64_t h) {
    if (host != HOST || !s.gpu || id > UINT32_MAX || w > UINT32_MAX || h > UINT32_MAX) return 0;
    return ui_gpu_upload_image(s.gpu, (uint32_t)id, rgba, n, (uint32_t)w, (uint32_t)h);
}
uint64_t blood_ui_image_release(uint64_t host, uint64_t id) {
    if (host != HOST || !s.gpu || !id || id > UINT32_MAX) return 0;
    ui_gpu_release_image(s.gpu, (uint32_t)id);
    return 1;
}

uint64_t blood_ui_adopt(uint64_t host) {
    if (host != HOST || !s.gpu) return 0;
    ui_android_event(EV_RESIZE, 0, (int32_t)(s.w_pt * 16u), (int32_t)(s.h_pt * 16u));
    ui_android_event(s.win ? EV_FOCUS : EV_BLUR, 0, 0, 0);
    return host;
}
uint64_t blood_ui_set_ime_cursor(uint64_t host, const UiImeCursor *c, uint64_t n) {
    if (host != HOST || !c || !n) return 0;
    ui_android_on_field(c->active != 0u);
    return 1;
}
uint64_t blood_ui_set_theme(uint64_t host, uint64_t light) { if (host != HOST) return 0; ui_android_on_theme(light != 0); return 1; }
uint64_t blood_ui_raise(uint64_t host, const uint8_t *t, uint64_t n) { (void)t; (void)n; if (host != HOST) return 0; ui_android_on_raise(); return 1; }
uint64_t blood_ui_clipboard_read(uint64_t host, uint8_t *out, uint64_t cap) { return host == HOST ? ui_android_clipboard_read(out, cap) : 0; }
uint64_t blood_ui_clipboard_write(uint64_t host, const uint8_t *text, uint64_t n) { return host == HOST && ui_android_clipboard_write(text, n); }
// It always fills the screen, so its size is never saved and its edges never resize it.
uint64_t blood_ui_window_state(uint64_t host) { (void)host; return UI_WINDOW_MAXIMIZED; }
float blood_ui_ui_scale(uint64_t host) { (void)host; return 1.0f; }
uint64_t blood_ui_set_ui_scale(uint64_t host, uint64_t milli) { (void)host; return milli == 1000uLL; }

// What a phone's window doesn't have.
uint64_t blood_ui_set_visible(uint64_t h, uint64_t v) { (void)h; (void)v; return 0; }
uint64_t blood_ui_set_title(uint64_t h, const uint8_t *t, uint64_t n) { (void)h; (void)t; (void)n; return 1; }
uint64_t blood_ui_set_window_level(uint64_t h, uint64_t l) { (void)h; (void)l; return 0; }
void blood_ui_set_logical_size(uint64_t h, uint32_t w, uint32_t t) { (void)h; (void)w; (void)t; }
uint64_t blood_ui_set_min_size(uint64_t h, float w, float t) { (void)h; (void)w; (void)t; return 1; }
uint64_t blood_ui_set_cursor(uint64_t h, uint32_t k) { (void)h; (void)k; return 0; }
uint64_t blood_ui_set_overlay_hits(uint64_t h, const ClipRect *r, uint64_t n, uint64_t b) { (void)h; (void)r; (void)n; (void)b; return 1; }
uint64_t blood_ui_toggle_fullscreen(uint64_t h) { (void)h; return 0; }
uint64_t blood_ui_window_act(uint64_t h, uint64_t a, uint64_t e) { (void)h; (void)a; (void)e; return 0; }
uint64_t blood_ui_gpu_fence(uint64_t h, uint64_t t) { (void)h; (void)t; return 0; }
uint64_t blood_ui_field_offsets(uint64_t h, const uint8_t *t, uint64_t n, float z, uint64_t f, const uint64_t *b, uint64_t bn, float *o, uint64_t on) {
    (void)h; (void)t; (void)n; (void)z; (void)f; (void)b; (void)bn; (void)o; (void)on; return 0;
}
uint64_t blood_ui_drop_point(uint64_t h, float *o, uint64_t n) { (void)h; (void)o; (void)n; return 0; }
uint64_t blood_ui_pinch(uint64_t h, float *o, uint64_t n) { (void)h; (void)o; (void)n; return 0; }
uint64_t blood_ui_drop_read(uint64_t h, uint8_t *o, uint64_t n) { (void)h; (void)o; (void)n; return 0; }
uint64_t blood_ui_screenshot(uint64_t h, const uint8_t *p, uint64_t n) { (void)h; (void)p; (void)n; return 0; }
uint64_t blood_ui_read_pixels(uint64_t h, uint8_t *o, uint64_t n) { (void)h; (void)o; (void)n; return 0; }
uint64_t blood_ui_display_at_pointer(uint64_t h, UiDisplayMetrics *o, uint64_t n) { (void)h; (void)o; (void)n; return 0; }
uint64_t blood_ui_window_display(uint64_t h, UiDisplayMetrics *o, uint64_t n) { (void)h; (void)o; (void)n; return 0; }
uint64_t blood_ui_register_hotkey(uint64_t h, uint64_t i, uint64_t k, uint64_t m) { (void)h; (void)i; (void)k; (void)m; return 0; }
uint64_t blood_ui_unregister_hotkey(uint64_t h, uint64_t i) { (void)h; (void)i; return 0; }
uint64_t blood_ui_set_glass(uint64_t h, const GlassKnobs *k, uint64_t n) { (void)h; (void)k; (void)n; return 0; }
uint64_t blood_ui_upload_external_pixels(uint64_t h, uint64_t s1, const uint8_t *p, uint64_t n, uint64_t w, uint64_t t, uint64_t r, uint64_t o) {
    (void)h; (void)s1; (void)p; (void)n; (void)w; (void)t; (void)r; (void)o; return 0;
}
uint64_t blood_ui_clear_external_texture(uint64_t h, uint64_t s1) { (void)h; (void)s1; return 0; }
uint64_t blood_ui_evict_icon(uint64_t h, const uint8_t *k, uint64_t n) { (void)h; (void)k; (void)n; return 0; }
uint64_t blood_ui_haptic(uint64_t h, uint64_t k) { (void)h; (void)k; return 0; }
uint64_t blood_ui_set_screen_share_private(uint64_t h, uint64_t v) { (void)h; (void)v; return 0; }
uint64_t blood_ui_set_dock_icon_visible(uint64_t h, uint64_t v) { (void)h; (void)v; return 0; }
uint64_t blood_ui_panel_has_key_focus(uint64_t h) { (void)h; return 0; }
uint64_t blood_ui_panel_origin(uint64_t h, float *o, uint64_t n) { (void)h; (void)o; (void)n; return 0; }
uint64_t blood_ui_set_panel_origin(uint64_t h, float x, float y) { (void)h; (void)x; (void)y; return 0; }
uint64_t blood_ui_hide_to_app(uint64_t h, int32_t p) { (void)h; (void)p; return 0; }
int32_t blood_ui_launch_prev_pid(uint64_t h) { (void)h; return 0; }
uint64_t blood_ui_reload_shaders(uint64_t h, const uint8_t *p, uint64_t n) { (void)h; (void)p; (void)n; return 0; }
uint64_t blood_ui_shader_reload_status(uint64_t h, uint8_t *o, uint64_t n) { (void)h; (void)o; (void)n; return 0; }
uint64_t blood_ui_a11y_update(uint64_t h, const UiA11yNode *a, uint64_t an, const uint64_t *r, uint64_t rn, const uint8_t *t, uint64_t tn, uint64_t f, uint64_t c) {
    (void)h; (void)a; (void)an; (void)r; (void)rn; (void)t; (void)tn; (void)f; (void)c; return 0;
}
uint64_t blood_ui_a11y_announce(uint64_t h, const uint8_t *t, uint64_t n, uint64_t p) { (void)h; (void)t; (void)n; (void)p; return 0; }
uint64_t blood_ui_ime_preedit(uint64_t h, uint8_t *o, uint64_t n) { (void)h; (void)o; (void)n; return 0; }
uint64_t blood_ui_ime_commit(uint64_t h, uint8_t *o, uint64_t n) { (void)h; (void)o; (void)n; return 0; }
uint64_t blood_ui_watch_fd(uint64_t h, int32_t f, uint32_t k) { (void)h; (void)f; (void)k; return 0; }
uint64_t blood_ui_rearm_fd(uint64_t w) { (void)w; return 0; }
uint64_t blood_ui_unwatch_fd(uint64_t w) { (void)w; return 0; }
uint64_t blood_ui_font_features(uint64_t h, uint64_t f, const uint8_t *p, uint64_t n) { (void)h; (void)f; (void)p; (void)n; return 0; }

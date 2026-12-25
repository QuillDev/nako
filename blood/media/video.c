// Decodes a hosted desktop's H.264 with the system's libavcodec, loaded on first use so the app starts without it.
// Only the H.264 decoder is opened, and it is only handed frames: nothing here reads an address or a file.
#include <dlfcn.h>
#include <pthread.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

enum { H264 = 27, YUV420P = 0, YUVJ420P = 12, MOST_SIDE = 4096, MOST_FRAME = 4 * 1024 * 1024 };

// The first fields of AVPacket and AVFrame, which have not moved from libavcodec 58 to 62.
typedef struct { void *buf; int64_t pts, dts; uint8_t *data; int size; } Packet;
typedef struct { uint8_t *data[8]; int linesize[8]; uint8_t **extended; int width, height, samples, format; } Frame;

#define FUNCS(X) \
    X(const void *, avcodec_find_decoder, (int)) \
    X(void *, avcodec_alloc_context3, (const void *)) \
    X(int, avcodec_open2, (void *, const void *, void **)) \
    X(void, avcodec_free_context, (void **)) \
    X(int, avcodec_send_packet, (void *, const Packet *)) \
    X(int, avcodec_receive_frame, (void *, Frame *)) \
    X(Packet *, av_packet_alloc, (void)) \
    X(int, av_new_packet, (Packet *, int)) \
    X(void, av_packet_unref, (Packet *)) \
    X(void, av_packet_free, (Packet **)) \
    X(Frame *, av_frame_alloc, (void)) \
    X(void, av_frame_free, (Frame **)) \
    X(int, av_opt_set, (void *, const char *, const char *, int)) \
    X(void, av_log_set_level, (int))

#define DECLARE(ret, name, args) static ret (*p_##name) args;
FUNCS(DECLARE)

static pthread_mutex_t one = PTHREAD_MUTEX_INITIALIZER;
static int ready;
static void *ctx;
static Packet *packet;
static Frame *frame;

static int start(void) {
    if (ready) return ready;
    ready = -1;
    void *codec = NULL, *util = NULL;
    // Each libavcodec goes with the libavutil two below it.
    for (int v = 62; v >= 58 && !codec; v--) {
        char name[32];
        snprintf(name, sizeof name, "libavcodec.so.%d", v);
        if (!(codec = dlopen(name, RTLD_NOW | RTLD_LOCAL))) continue;
        snprintf(name, sizeof name, "libavutil.so.%d", v - 2);
        if (!(util = dlopen(name, RTLD_NOW | RTLD_LOCAL))) return ready;
    }
    if (!codec) return ready;
#define FIND(ret, name, args) \
    { void *f = dlsym(codec, #name); if (!f) f = dlsym(util, #name); if (!f) return ready; memcpy(&p_##name, &f, sizeof f); }
    FUNCS(FIND)
    if (!p_avcodec_find_decoder(H264)) return ready;
    p_av_log_set_level(-8);
    return ready = 1;
}

static void drop(void) {
    if (ctx) p_avcodec_free_context(&ctx);
    if (packet) p_av_packet_free(&packet);
    if (frame) p_av_frame_free(&frame);
}

int nako_media_video_ready(void) {
    pthread_mutex_lock(&one);
    int got = start() == 1;
    pthread_mutex_unlock(&one);
    return got;
}

int nako_media_video_open(void) {
    pthread_mutex_lock(&one);
    int got = -1;
    if (start() == 1) {
        drop();
        const void *codec = p_avcodec_find_decoder(H264);
        ctx = p_avcodec_alloc_context3(codec);
        packet = p_av_packet_alloc();
        frame = p_av_frame_alloc();
        // Without this it holds frames back in case later ones come before them.
        if (ctx) p_av_opt_set(ctx, "flags", "low_delay", 0);
        if (ctx && packet && frame && p_avcodec_open2(ctx, codec, NULL) == 0) got = 0; else drop();
    }
    pthread_mutex_unlock(&one);
    return got;
}

int nako_media_video_close(void) {
    pthread_mutex_lock(&one);
    if (ready == 1) drop();
    pthread_mutex_unlock(&one);
    return 0;
}

// Takes one frame. Returns 1 when there is a picture, whose size goes in `size`, 0 when there is none yet, and less when it can't be decoded.
int nako_media_video_take(const uint8_t *data, size_t n, int32_t *size, size_t sizes) {
    pthread_mutex_lock(&one);
    int got = -1;
    if (!ctx || n == 0 || n > MOST_FRAME || sizes < 2 || p_av_new_packet(packet, (int)n) != 0) goto done;
    memcpy(packet->data, data, n);
    int sent = p_avcodec_send_packet(ctx, packet);
    p_av_packet_unref(packet);
    if (sent < 0) goto done;
    got = 0;
    // Asking for a frame lets go of the last one, so the newest is only kept once it is the last.
    while (got == 0 && p_avcodec_receive_frame(ctx, frame) == 0) {
        got = (frame->format == YUV420P || frame->format == YUVJ420P) && frame->width > 0 && frame->height > 0 && frame->width <= MOST_SIDE && frame->height <= MOST_SIDE ? 1 : -1;
        size[0] = frame->width; size[1] = frame->height;
    }
done:
    pthread_mutex_unlock(&one);
    return got;
}

static uint8_t byte(int v) { v >>= 8; return v < 0 ? 0 : v > 255 ? 255 : (uint8_t)v; }

// Writes the picture `take` found, as RGBA. The stream is limited-range BT.601, as the Rust app reads it.
int nako_media_video_picture(uint8_t *into, size_t n) {
    pthread_mutex_lock(&one);
    int got = -1;
    if (frame && frame->data[0] && frame->data[1] && frame->data[2] && n == (size_t)frame->width * (size_t)frame->height * 4) {
        for (int row = 0; row < frame->height; row++) {
            const uint8_t *y = frame->data[0] + (ptrdiff_t)row * frame->linesize[0], *u = frame->data[1] + (ptrdiff_t)(row / 2) * frame->linesize[1], *v = frame->data[2] + (ptrdiff_t)(row / 2) * frame->linesize[2];
            for (int x = 0; x < frame->width; x++, into += 4) {
                int l = 298 * (y[x] - 16) + 128, cb = u[x / 2] - 128, cr = v[x / 2] - 128;
                into[0] = byte(l + 409 * cr); into[1] = byte(l - 100 * cb - 208 * cr); into[2] = byte(l + 516 * cb); into[3] = 255;
            }
        }
        got = 0;
    }
    pthread_mutex_unlock(&one);
    return got;
}

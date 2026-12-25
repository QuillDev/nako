// A player over the system's GStreamer, loaded on first use so the app starts without it.
// Media is not trusted. GStreamer reads only the bytes it is handed: the source is an appsrc, and every plugin
// that is not needed to decode them is taken out first, so a file or playlist can't open an address or a path.
#include <dlfcn.h>
#include <pthread.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

typedef struct List { void *data; struct List *next, *prev; } List;
typedef void (*Fn)(void);

enum { NULL_STATE = 1, PAUSED = 3, PLAYING = 4 };
enum { TIME = 3, FLUSH = 1, EXACT = 2, KEY = 4, SET = 1, NONE = 0 };
enum { MSG_EOS = 1 << 0, MSG_ERROR = 1 << 1 };
enum { MESSAGE_KIND = 64 };  // Where GstMessage keeps its type, part of the 1.0 ABI on 64-bit.
enum { LOADING, S_PAUSED, S_PLAYING, ENDED, FAILED };

#define FUNCS(X) \
    X(int, gst_init_check, (int *, char ***, void **)) \
    X(void *, gst_registry_get, (void)) \
    X(List *, gst_registry_get_plugin_list, (void *)) \
    X(void, gst_registry_remove_plugin, (void *, void *)) \
    X(List *, gst_registry_get_feature_list_by_plugin, (void *, const char *)) \
    X(void, gst_plugin_list_free, (List *)) \
    X(void, gst_plugin_feature_list_free, (List *)) \
    X(const char *, gst_plugin_get_name, (void *)) \
    X(char *, gst_object_get_name, (void *)) \
    X(void, gst_plugin_feature_set_rank, (void *, unsigned)) \
    X(void *, gst_element_factory_make, (const char *, const char *)) \
    X(void *, gst_parse_bin_from_description, (const char *, int, void **)) \
    X(void *, gst_bin_get_by_name, (void *, const char *)) \
    X(int, gst_element_set_state, (void *, int)) \
    X(int, gst_element_get_state, (void *, int *, int *, uint64_t)) \
    X(int, gst_element_query_position, (void *, int, int64_t *)) \
    X(int, gst_element_query_duration, (void *, int, int64_t *)) \
    X(int, gst_element_seek, (void *, double, int, int, int, int64_t, int, int64_t)) \
    X(void *, gst_element_get_bus, (void *)) \
    X(void *, gst_bus_pop_filtered, (void *, int)) \
    X(void, gst_mini_object_unref, (void *)) \
    X(void, gst_object_unref, (void *)) \
    X(void *, gst_buffer_new_memdup, (const void *, size_t)) \
    X(size_t, gst_buffer_extract, (void *, size_t, void *, size_t)) \
    X(size_t, gst_buffer_get_size, (void *)) \
    X(void *, gst_sample_get_buffer, (void *)) \
    X(void *, gst_sample_get_caps, (void *)) \
    X(void *, gst_caps_get_structure, (void *, unsigned)) \
    X(int, gst_structure_get_int, (void *, const char *, int *)) \
    X(void, g_object_set, (void *, const char *, ...)) \
    X(void, g_object_get, (void *, const char *, ...)) \
    X(void, g_signal_emit_by_name, (void *, const char *, ...)) \
    X(unsigned long, g_signal_connect_data, (void *, const char *, Fn, void *, void *, int)) \
    X(void, g_free, (void *))

#define DECLARE(ret, name, args) static ret (*p_##name) args;
FUNCS(DECLARE)

typedef struct {
    uint64_t id;
    void *play, *out, *bus, *sample;
    uint8_t *data;
    size_t size, at;
    pthread_mutex_t lock;
    double rate;
    int64_t pos, len, wanted;
    int w, h, state;
    bool video, on;
    time_t since;
} Player;

static pthread_mutex_t one = PTHREAD_MUTEX_INITIALIZER;
static Player *now;
static int ready;

// What decodes a file and plays it. Nothing here reads an address, a path or a list of them.
static const char *const KEEP[] = {
    "staticelements", "coreelements", "typefindfunctions", "playback", "app", "audioconvert", "audioresample", "audiofx", "volume", "autodetect",
    "pulseaudio", "pipewire", "alsa", "wavparse", "aiff", "ogg", "vorbis", "opus", "opusparse", "flac", "mpg123", "id3demux", "apetag",
    "audioparsers", "isomp4", "faad", "fdkaac", "libav", "openh264", "vpx", "dav1d", "de265", "videoparsersbad", "va", "nvcodec",
    "videoconvertscale", "videoconvert", "videoscale", "videofilter", "jpeg", "theora", "speex",
};

static bool keeps(const char *name) {
    for (size_t i = 0; i < sizeof KEEP / sizeof *KEEP; i++) if (!strcmp(KEEP[i], name)) return true;
    return false;
}

static int start(void) {
    if (ready) return ready;
    ready = -1;
    void *gst = dlopen("libgstreamer-1.0.so.0", RTLD_NOW | RTLD_LOCAL), *obj = dlopen("libgobject-2.0.so.0", RTLD_NOW | RTLD_LOCAL), *glib = dlopen("libglib-2.0.so.0", RTLD_NOW | RTLD_LOCAL);
    if (!gst || !obj || !glib) return ready;
#define FIND(ret, name, args) \
    { void *f = dlsym(gst, #name); if (!f) f = dlsym(obj, #name); if (!f) f = dlsym(glib, #name); if (!f) return ready; memcpy(&p_##name, &f, sizeof f); }
    FUNCS(FIND)
    if (!p_gst_init_check(NULL, NULL, NULL)) return ready;
    void *reg = p_gst_registry_get();
    List *all = p_gst_registry_get_plugin_list(reg);
    for (List *l = all; l; l = l->next) if (!keeps(p_gst_plugin_get_name(l->data))) p_gst_registry_remove_plugin(reg, l->data);
    p_gst_plugin_list_free(all);
    // FFmpeg's own file readers include playlist ones. Its decoders are all that is wanted.
    List *av = p_gst_registry_get_feature_list_by_plugin(reg, "libav");
    for (List *l = av; l; l = l->next) {
        char *name = p_gst_object_get_name(l->data);
        if (name && !strncmp(name, "avdemux", 7)) p_gst_plugin_feature_set_rank(l->data, 0);
        p_g_free(name);
    }
    p_gst_plugin_feature_list_free(av);
    return ready = 1;
}

static void need_data(void *src, unsigned want, void *user) {
    Player *p = user;
    int flow = 0;
    pthread_mutex_lock(&p->lock);
    size_t n = p->size - p->at;
    // Reading out of order, it wants exactly this much. -1 leaves it to us.
    size_t most = want && want != (unsigned)-1 ? want : 262144;
    if (n > most) n = most;
    void *buf = n ? p_gst_buffer_new_memdup(p->data + p->at, n) : NULL;
    p->at += n;
    pthread_mutex_unlock(&p->lock);
    if (buf) { p_g_signal_emit_by_name(src, "push-buffer", buf, &flow); p_gst_mini_object_unref(buf); }
    else p_g_signal_emit_by_name(src, "end-of-stream", &flow);
}

static int seek_data(void *src, uint64_t at, void *user) {
    (void)src;
    Player *p = user;
    pthread_mutex_lock(&p->lock);
    bool fits = at <= p->size;
    if (fits) p->at = (size_t)at;
    pthread_mutex_unlock(&p->lock);
    return fits;
}

static void source_made(void *play, void *src, void *user) {
    (void)play;
    Player *p = user;
    p_g_object_set(src, "size", (int64_t)p->size, "stream-type", 2, "format", 2, NULL);
    p_g_signal_connect_data(src, "need-data", (Fn)need_data, p, NULL, 0);
    p_g_signal_connect_data(src, "seek-data", (Fn)seek_data, p, NULL, 0);
}

static time_t seconds(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return t.tv_sec; }

static void drop(void) {
    Player *p = now;
    now = NULL;
    if (!p) return;
    if (p->sample) p_gst_mini_object_unref(p->sample);
    if (p->play) {
        p_gst_element_set_state(p->play, NULL_STATE);
        if (p->bus) p_gst_object_unref(p->bus);
        if (p->out) p_gst_object_unref(p->out);
        p_gst_object_unref(p->play);
    }
    pthread_mutex_destroy(&p->lock);
    free(p->data);
    free(p);
}

int nako_media_open(uint64_t id, const uint8_t *data, size_t size, int video) {
    pthread_mutex_lock(&one);
    int got = -1;
    drop();
    if (size == 0 || start() != 1) goto done;
    Player *p = calloc(1, sizeof *p);
    if (!p) goto done;
    pthread_mutex_init(&p->lock, NULL);
    now = p;
    p->since = seconds();
    p->id = id; p->video = video; p->rate = 1; p->len = -1; p->wanted = -1; p->size = size;
    p->data = malloc(size);
    p->play = p_gst_element_factory_make("playbin", NULL);
    if (!p->data || !p->play) { drop(); goto done; }
    memcpy(p->data, data, size);
    // Video, sound and its own volume. No subtitles, visualizations or buffering to disk.
    p_g_object_set(p->play, "uri", "appsrc://", "flags", (video ? 1 : 0) | 2 | 16, NULL);
    void *tempo = p_gst_element_factory_make("scaletempo", NULL);
    if (tempo) p_g_object_set(p->play, "audio-filter", tempo, NULL);
    if (video) {
        void *bin = p_gst_parse_bin_from_description("videoflip video-direction=auto ! videoscale ! videoconvert ! video/x-raw,format=RGBA,pixel-aspect-ratio=1/1,width=[1,1920],height=[1,1920] ! appsink name=out max-buffers=2 drop=true", 1, NULL);
        if (!bin) { drop(); goto done; }
        p->out = p_gst_bin_get_by_name(bin, "out");
        p_g_object_set(p->play, "video-sink", bin, NULL);
    }
    p_g_signal_connect_data(p->play, "source-setup", (Fn)source_made, p, NULL, 0);
    p->bus = p_gst_element_get_bus(p->play);
    got = p_gst_element_set_state(p->play, PAUSED) == 0 ? -1 : 0;
    if (got) drop();
done:
    pthread_mutex_unlock(&one);
    return got;
}

static Player *take(uint64_t id) {
    pthread_mutex_lock(&one);
    if (now && now->id == id) return now;
    pthread_mutex_unlock(&one);
    return NULL;
}

int nako_media_close(uint64_t id) {
    if (!take(id)) return 0;
    drop();
    pthread_mutex_unlock(&one);
    return 0;
}

// Before the first frame there is nothing to seek, so the place waits.
static void go(Player *p, int64_t at, int how) {
    if (p->state == LOADING) { p->wanted = at; return; }
    p->wanted = -1;
    p->pos = at;
    if (p->state == ENDED) p->state = p->on ? S_PLAYING : S_PAUSED;
    p_gst_element_seek(p->play, p->rate, TIME, FLUSH | how, SET, at, NONE, -1);
}

int nako_media_play(uint64_t id, int on) {
    Player *p = take(id);
    if (!p) return 0;
    p->on = on;
    if (on && p->state == ENDED) go(p, 0, EXACT);
    p_gst_element_set_state(p->play, on ? PLAYING : PAUSED);
    pthread_mutex_unlock(&one);
    return 0;
}

int nako_media_seek(uint64_t id, int64_t at, int exact) {
    Player *p = take(id);
    if (!p) return 0;
    go(p, at, exact ? EXACT : KEY);
    pthread_mutex_unlock(&one);
    return 0;
}

int nako_media_rate(uint64_t id, int thousandths) {
    Player *p = take(id);
    if (!p) return 0;
    p->rate = thousandths / 1000.0;
    if (p->state != ENDED) go(p, p->pos, EXACT);
    pthread_mutex_unlock(&one);
    return 0;
}

int nako_media_volume(uint64_t id, int thousandths, int muted) {
    Player *p = take(id);
    if (!p) return 0;
    p_g_object_set(p->play, "volume", thousandths / 1000.0, "mute", muted, NULL);
    pthread_mutex_unlock(&one);
    return 0;
}

static void find_frame(Player *p) {
    void *s = NULL;
    for (;;) {
        void *next = NULL;
        p_g_signal_emit_by_name(p->out, "try-pull-sample", (uint64_t)0, &next);
        if (!next) break;
        if (s) p_gst_mini_object_unref(s);
        s = next;
    }
    if (!s) p_g_signal_emit_by_name(p->out, "try-pull-preroll", (uint64_t)0, &s);
    if (!s) return;
    if (p->sample) p_gst_mini_object_unref(p->sample);
    p->sample = s;
    void *caps = p_gst_sample_get_caps(s), *st = caps ? p_gst_caps_get_structure(caps, 0) : NULL;
    p->w = p->h = 0;
    if (st) { p_gst_structure_get_int(st, "width", &p->w); p_gst_structure_get_int(st, "height", &p->h); }
}

int nako_media_look(uint64_t id, int64_t *into, size_t n) {
    if (n < 5) return -1;
    memset(into, 0, n * sizeof *into);
    Player *p = take(id);
    if (!p) { into[0] = FAILED; return 0; }
    // Taking one kind of message throws the others away, so take both and tell them apart.
    bool ended = false;
    void *m;
    while ((m = p_gst_bus_pop_filtered(p->bus, MSG_ERROR | MSG_EOS))) {
        int kind;
        memcpy(&kind, (char *)m + MESSAGE_KIND, sizeof kind);
        p_gst_mini_object_unref(m);
        if (kind == MSG_EOS) ended = true;
        else { p->state = FAILED; p_gst_element_set_state(p->play, NULL_STATE); break; }
    }
    if (p->state != FAILED) {
        int cur = 0;
        int how = p_gst_element_get_state(p->play, &cur, NULL, 0);
        if (p->state == LOADING && how != 2 && cur >= PAUSED) {
            int kinds = 1;
            p_g_object_get(p->play, p->video ? "n-video" : "n-audio", &kinds, NULL);
            if (kinds == 0) { p->state = FAILED; p_gst_element_set_state(p->play, NULL_STATE); }
            else { p->state = S_PAUSED; if (p->wanted >= 0 || p->rate != 1) go(p, p->wanted >= 0 ? p->wanted : 0, EXACT); }
        }
    }
    // A broken stream can go on forever without a frame or an error.
    if (p->state == LOADING && seconds() - p->since > 10) { p->state = FAILED; p_gst_element_set_state(p->play, NULL_STATE); }
    if (p->state != FAILED && p->state != LOADING) {
        if (ended) p->state = ENDED;
        if (p->state != ENDED) p->state = p->on ? S_PLAYING : S_PAUSED;
        int64_t t;
        if (p_gst_element_query_position(p->play, TIME, &t) && t >= 0) p->pos = t;
        if (p_gst_element_query_duration(p->play, TIME, &t) && t > 0) p->len = t;
        if (p->state == ENDED && p->len > 0) p->pos = p->len;
        if (p->out) find_frame(p);
    }
    into[0] = p->state; into[1] = p->pos; into[2] = p->len;
    if (p->sample) { into[3] = p->w; into[4] = p->h; }
    pthread_mutex_unlock(&one);
    return 0;
}

int nako_media_frame(uint64_t id, uint8_t *into, size_t n) {
    Player *p = take(id);
    if (!p) return -1;
    int got = -1;
    if (p->sample) {
        void *b = p_gst_sample_get_buffer(p->sample);
        if (b && p_gst_buffer_get_size(b) >= n && p_gst_buffer_extract(b, 0, into, n) == n) got = 0;
        p_gst_mini_object_unref(p->sample);
        p->sample = NULL;
    }
    pthread_mutex_unlock(&one);
    return got;
}

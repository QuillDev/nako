// Which parts of the window differ from the last frame drawn, so a renderer that keeps its picture
// can draw only those. Every instance is remembered as a hash of what it draws, clip included, and
// the pixels it can touch.
#ifndef UI_DAMAGE_H
#define UI_DAMAGE_H
#include "ui_clips.h"
#include <math.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

enum { UI_DRAWN_QUADS, UI_DRAWN_TRIS, UI_DRAWN_IMAGES, UI_DRAWN_STROKES, UI_DRAWN_GLYPHS, UI_DRAWN_KINDS };
// Areas drawn a frame, and how many are told apart before the nearest are joined down to that.
#define UI_DAMAGE_RECTS 8u
#define UI_DAMAGE_PARTS 48u

// `loose` is the hash without where the instance is up and down, what clips it or its draw band (bands
// only keep what overlaps in the order declared, and change as things pass each other), 0 for one that
// can't be moved as pixels. `y` is where that is, and cy0..cy1 its clip, both in pixels.
typedef struct UiDrawn { uint64_t hash, loose; float x0, y0, x1, y1, y, cy0, cy1; uint32_t stiff; } UiDrawn;
typedef struct UiPxRect { int32_t x0, y0, x1, y1; } UiPxRect;
typedef struct UiDamage {
    UiDrawn *was[UI_DRAWN_KINDS], *now[UI_DRAWN_KINDS];
    uint32_t was_n[UI_DRAWN_KINDS], now_n[UI_DRAWN_KINDS];
    UiPxRect rect[UI_DAMAGE_PARTS];
    uint32_t n;
    float scale;
    // What a scroll only moved: `moved` is where it lands, `dy` pixels below where it was. No height when nothing did.
    UiPxRect moved;
    int32_t dy;
    const QuadInst *quads;
    uint32_t *next;
    uint8_t *kept;
} UiDamage;
#define UI_MOVED_SLOTS 4096u

static inline bool ui_damage_init(UiDamage *d, const uint32_t caps[UI_DRAWN_KINDS]) {
    memset(d, 0, sizeof(*d));
    bool ok = true;
    uint32_t most = 0u;
    for (uint32_t k = 0; k < UI_DRAWN_KINDS; k++) {
        if (caps[k] > most) most = caps[k];
        d->was[k] = calloc(caps[k], sizeof(UiDrawn));
        d->now[k] = calloc(caps[k], sizeof(UiDrawn));
        ok = ok && d->was[k] && d->now[k];
    }
    d->next = calloc(most, sizeof(uint32_t));
    d->kept = calloc(most, 1u);
    return ok && d->next && d->kept;
}

static inline void ui_damage_free(UiDamage *d) {
    for (uint32_t k = 0; k < UI_DRAWN_KINDS; k++) { free(d->was[k]); free(d->now[k]); }
    free(d->next); free(d->kept);
    memset(d, 0, sizeof(*d));
}

static inline void ui_damage_begin(UiDamage *d, float scale) {
    memset(d->now_n, 0, sizeof(d->now_n));
    d->scale = scale;
}

// `size` is a multiple of 8, as every instance's is.
static inline uint64_t ui_damage_hash(uint64_t h, const void *p, size_t size) {
    const uint8_t *b = p;
    for (size_t i = 0; i + 8u <= size; i += 8u) {
        uint64_t w;
        memcpy(&w, b + i, 8u);
        h = (h ^ w) * 0x9E3779B97F4A7C15uLL;
        h ^= h >> 32;
    }
    return h;
}

// Remembers one instance. The box is in pixels, and `clip`, in points, hashes in and cuts it down.
static inline void ui_damage_add(UiDamage *d, uint32_t kind, uint64_t h, uint64_t loose, float y, bool stiff, const ClipRect *clip, float x0, float y0, float x1, float y1) {
    float cy0 = -1e9f, cy1 = 1e9f;
    if (clip) {
        h = ui_damage_hash(h, clip, sizeof(*clip));
        if (loose) {
            ClipRect across = *clip;
            across.rect[1] = across.rect[3] = 0.0f;
            loose = ui_damage_hash(loose, &across, sizeof(across));
            for (uint32_t i = 0; i < 4u; i++) stiff = stiff || clip->radii[i] > 0.01f;
            cy0 = clip->rect[1] * d->scale; cy1 = (clip->rect[1] + clip->rect[3]) * d->scale;
        }
        float cx = clip->rect[0], cy = clip->rect[1], cw = clip->rect[2], ch = clip->rect[3];
        if (cw > 0.0f && ch > 0.0f && isfinite(cx + cy + cw + ch)) {
            x0 = fmaxf(x0, cx * d->scale - 1.0f); y0 = fmaxf(y0, cy * d->scale - 1.0f);
            x1 = fminf(x1, (cx + cw) * d->scale + 1.0f); y1 = fminf(y1, (cy + ch) * d->scale + 1.0f);
        }
    }
    d->now[kind][d->now_n[kind]++] = (UiDrawn){ h, loose, x0, y0, x1, y1, y, cy0, cy1, stiff };
}

static inline const ClipRect *ui_damage_clip(const ClipRect *clips, uint32_t cn, uint32_t slot) { return slot < cn ? &clips[slot] : NULL; }

// Slots move when another clip comes or goes, so an instance is hashed with its slot blank.
static inline void ui_damage_quads(UiDamage *d, const QuadInst *quads, uint32_t n, const ClipRect *clips, uint32_t cn) {
    d->quads = quads;
    for (uint32_t i = 0; i < n; i++) {
        QuadInst q = quads[i];
        const ClipRect *clip = NULL;
        ClipRect own = { q.clip, { 0 } };
        if (q.flags & UI_FLAG_CLIP_INDEX) { clip = ui_damage_clip(clips, cn, q.flags >> 16u); q.flags &= 0xFFFFu; } else if (q.clip[2] != 0.0f || q.clip[3] != 0.0f) clip = &own;
        // As quad_vs grows it for a shadow.
        float blur = (float)q.shadow[0], pad = q.kind == 0u && blur > 0.01f ? blur * 2.4f + fabsf((float)q.shadow[1]) + 2.0f : 1.5f, s = d->scale;
        // Shadows and gradients are dithered by where they are.
        uint64_t loose = 0u;
        if (q.kind == 0u && blur <= 0.01f) {
            QuadInst any = q;
            any.flags &= ~UI_FLAG_DRAW_BAND_MASK;
            any.rect[1] = 0.0f;
            any.clip = (blood_f32x4){ 0.0f, 0.0f, 0.0f, 0.0f };
            loose = ui_damage_hash(1u, &any, sizeof(any));
        }
        ui_damage_add(d, UI_DRAWN_QUADS, ui_damage_hash(1u, &q, sizeof(q)), loose, q.rect[1] * s, false, clip,
            (q.rect[0] - pad) * s, (q.rect[1] - pad) * s, (q.rect[0] + q.rect[2] + pad) * s, (q.rect[1] + q.rect[3] + pad) * s);
    }
}

static inline void ui_damage_tris(UiDamage *d, const TriInst *tris, uint32_t n, const ClipRect *clips, uint32_t cn) {
    for (uint32_t i = 0; i < n; i++) {
        TriInst t = tris[i];
        const ClipRect *clip = t.meta[0] == UI_NO_CLIP ? NULL : ui_damage_clip(clips, cn, t.meta[0] & 0xFFFFu);
        if (clip) t.meta[0] = 0u;
        float s = d->scale;
        ui_damage_add(d, UI_DRAWN_TRIS, ui_damage_hash(2u, &t, sizeof(t)), 0u, 0.0f, false, clip,
            fminf(t.a[0], fminf(t.b[0], t.c[0])) * s - 1.0f, fminf(t.a[1], fminf(t.b[1], t.c[1])) * s - 1.0f,
            fmaxf(t.a[0], fmaxf(t.b[0], t.c[0])) * s + 1.0f, fmaxf(t.a[1], fmaxf(t.b[1], t.c[1])) * s + 1.0f);
    }
}

// `made` tells one picture from the next that takes its place under the same id.
static inline void ui_damage_image(UiDamage *d, ImageInst m, uint64_t made, const ClipRect *clips, uint32_t cn) {
    const ClipRect *clip = NULL;
    ClipRect own = { m.clip, { 0 } };
    if (m.flags & UI_FLAG_CLIP_INDEX) { clip = ui_damage_clip(clips, cn, m.flags >> 16u); m.flags &= 0xFFFFu; } else if (m.clip[2] != 0.0f || m.clip[3] != 0.0f) clip = &own;
    float s = d->scale;
    ImageInst any = m;
    any.flags &= ~UI_FLAG_DRAW_BAND_MASK;
    any.rect[1] = 0.0f;
    any.clip = (blood_f32x4){ 0.0f, 0.0f, 0.0f, 0.0f };
    ui_damage_add(d, UI_DRAWN_IMAGES, ui_damage_hash(3u + made, &m, sizeof(m)), ui_damage_hash(3u + made, &any, sizeof(any)), m.rect[1] * s, false, clip,
        m.rect[0] * s - 1.0f, m.rect[1] * s - 1.0f, (m.rect[0] + m.rect[2]) * s + 1.0f, (m.rect[1] + m.rect[3]) * s + 1.0f);
}

static inline void ui_damage_strokes(UiDamage *d, const StrokeInst *strokes, uint32_t n, const ClipRect *clips, uint32_t cn) {
    for (uint32_t i = 0; i < n; i++) {
        StrokeInst t = strokes[i];
        const ClipRect *clip = ui_damage_clip(clips, cn, t.meta[0]);
        if (clip) t.meta[0] = 0u;
        // As stroke_vs does.
        float pad = t.end_w[2] + 2.0f, x0, y0, x1, y1, s = d->scale;
        if (t.meta[3] == 2u) {
            float r = t.end_w[0] + pad;
            x0 = t.ctrl[0] - r; y0 = t.ctrl[1] - r; x1 = t.ctrl[0] + r; y1 = t.ctrl[1] + r;
        } else {
            x0 = fminf(t.ctrl[0], fminf(t.ctrl[2], t.end_w[0])) - pad; y0 = fminf(t.ctrl[1], fminf(t.ctrl[3], t.end_w[1])) - pad;
            x1 = fmaxf(t.ctrl[0], fmaxf(t.ctrl[2], t.end_w[0])) + pad; y1 = fmaxf(t.ctrl[1], fmaxf(t.ctrl[3], t.end_w[1])) + pad;
        }
        ui_damage_add(d, UI_DRAWN_STROKES, ui_damage_hash(4u, &t, sizeof(t)), 0u, 0.0f, false, clip, x0 * s, y0 * s, x1 * s, y1 * s);
    }
}

// Glyphs don't carry their layer or band, so `order` names the group they are drawn in.
static inline void ui_damage_glyphs(UiDamage *d, const GlyphInst *glyphs, uint32_t n, uint32_t order, const ClipRect *clips, uint32_t cn) {
    for (uint32_t i = 0; i < n; i++) {
        GlyphInst g = glyphs[i];
        const ClipRect *clip = ui_damage_clip(clips, cn, g.clip_ix & 0xFFFFu);
        if (clip) g.clip_ix &= 0xFFFF0000u;
        GlyphInst any = g;
        any.pos[1] = 0.0f;
        // Feathered letters fade by how far they are from their clip's edges.
        ui_damage_add(d, UI_DRAWN_GLYPHS, ui_damage_hash(5u + order, &g, sizeof(g)), ui_damage_hash(5u + (order & ~UI_MAX_DRAW_BAND), &any, sizeof(any)), g.pos[1], (g.clip_ix & 0x3FFF0000u) != 0u, clip,
            g.pos[0] - 1.0f, g.pos[1] - 1.0f, g.pos[0] + (float)g.size[0] + 2.0f, g.pos[1] + (float)g.size[1] + 2.0f);
    }
}

static inline int64_t ui_px_area(UiPxRect r) { return (int64_t)(r.x1 - r.x0) * (r.y1 - r.y0); }
static inline UiPxRect ui_px_union(UiPxRect a, UiPxRect b) {
    return (UiPxRect){ a.x0 < b.x0 ? a.x0 : b.x0, a.y0 < b.y0 ? a.y0 : b.y0, a.x1 > b.x1 ? a.x1 : b.x1, a.y1 > b.y1 ? a.y1 : b.y1 };
}

static inline void ui_damage_mark_px(UiDamage *d, UiPxRect r) {
    if (r.x1 <= r.x0 || r.y1 <= r.y0) return;
    uint32_t best = 0u;
    int64_t least = INT64_MAX;
    for (uint32_t i = 0; i < d->n; i++) {
        int64_t more = ui_px_area(ui_px_union(d->rect[i], r)) - ui_px_area(d->rect[i]);
        if (more < least) { least = more; best = i; }
    }
    // Near enough that one area costs less than two.
    if (d->n && (d->n == UI_DAMAGE_PARTS || least <= ui_px_area(r) + 4096)) d->rect[best] = ui_px_union(d->rect[best], r);
    else d->rect[d->n++] = r;
}

static inline void ui_damage_mark(UiDamage *d, const UiDrawn *it, int32_t w, int32_t h) {
    if (!(it->x1 > it->x0) || !(it->y1 > it->y0)) return;
    UiPxRect r = { (int32_t)floorf(fmaxf(it->x0, 0.0f)), (int32_t)floorf(fmaxf(it->y0, 0.0f)), (int32_t)ceilf(fminf(it->x1, (float)w)), (int32_t)ceilf(fminf(it->y1, (float)h)) };
    ui_damage_mark_px(d, r);
}

static inline UiPxRect ui_px_both(UiPxRect a, UiPxRect b) {
    return (UiPxRect){ a.x0 > b.x0 ? a.x0 : b.x0, a.y0 > b.y0 ? a.y0 : b.y0, a.x1 < b.x1 ? a.x1 : b.x1, a.y1 < b.y1 ? a.y1 : b.y1 };
}

// The pixels an instance can touch, inside the window.
static inline UiPxRect ui_drawn_px(const UiDrawn *it, int32_t w, int32_t h) {
    if (!(it->x1 > it->x0) || !(it->y1 > it->y0)) return (UiPxRect){ 0, 0, 0, 0 };
    return (UiPxRect){ (int32_t)floorf(fmaxf(it->x0, 0.0f)), (int32_t)floorf(fmaxf(it->y0, 0.0f)), (int32_t)ceilf(fminf(it->x1, (float)w)), (int32_t)ceilf(fminf(it->y1, (float)h)) };
}

// Marks what of `r` lies outside `hole`.
static inline void ui_damage_mark_around(UiDamage *d, UiPxRect r, UiPxRect hole) {
    UiPxRect in = ui_px_both(r, hole);
    if (in.x1 <= in.x0 || in.y1 <= in.y0) { ui_damage_mark_px(d, r); return; }
    ui_damage_mark_px(d, (UiPxRect){ r.x0, r.y0, r.x1, in.y0 });
    ui_damage_mark_px(d, (UiPxRect){ r.x0, in.y1, r.x1, r.y1 });
    ui_damage_mark_px(d, (UiPxRect){ r.x0, in.y0, in.x0, in.y1 });
    ui_damage_mark_px(d, (UiPxRect){ in.x1, in.y0, r.x1, in.y1 });
}

static inline UiPxRect ui_px_down(UiPxRect r, int32_t dy) { return (UiPxRect){ r.x0, r.y0 + dy, r.x1, r.y1 + dy }; }

// Whether the quad is one flat color all over `r`, so that moving those pixels changes nothing.
static inline bool ui_damage_flat(const UiDamage *d, uint32_t i, UiPxRect r) {
    const QuadInst *q = &d->quads[i];
    const UiDrawn *it = &d->now[UI_DRAWN_QUADS][i];
    if (q->kind != 0u || ((float)q->shadow[0] > 0.01f && (float)q->fill[3] != 1.0f)) return false;
    float in = fmaxf(0.0f, (float)q->border[0]), round = 0.0f, s = d->scale;
    for (uint32_t k = 0; k < 4u; k++) round = fmaxf(round, (float)q->radii[k]);
    if (in + round > 0.0f) in += round + 1.0f;
    // The box is up to a pixel wider than the clip.
    return (q->rect[0] + in) * s <= (float)r.x0 && (q->rect[1] + in) * s <= (float)r.y0 && (q->rect[0] + q->rect[2] - in) * s >= (float)r.x1 && (q->rect[1] + q->rect[3] - in) * s >= (float)r.y1
        && it->x0 + 1.0f <= (float)r.x0 && it->y0 + 1.0f <= (float)r.y0 && it->x1 - 1.0f >= (float)r.x1 && it->y1 - 1.0f >= (float)r.y1;
}

static inline uint32_t ui_moved_slot(uint64_t loose) { return (uint32_t)(loose ^ (loose >> 29)) & (UI_MOVED_SLOTS - 1u); }

// Chains the last frame's instances of a kind by their loose hash, the first drawn first.
static inline void ui_damage_chain(UiDamage *d, uint32_t k, uint32_t head[UI_MOVED_SLOTS]) {
    memset(head, 0xFF, UI_MOVED_SLOTS * sizeof(uint32_t));
    for (uint32_t i = d->was_n[k]; i-- > 0u;) {
        uint32_t at = ui_moved_slot(d->was[k][i].loose);
        d->next[i] = head[at];
        head[at] = i;
    }
}

// How far most letters went up or down since the last frame, in whole pixels. 0 when they didn't.
static inline int32_t ui_damage_vote(UiDamage *d, uint32_t head[UI_MOVED_SLOTS]) {
    const UiDrawn *a = d->was[UI_DRAWN_GLYPHS], *b = d->now[UI_DRAWN_GLYPHS];
    uint32_t an = d->was_n[UI_DRAWN_GLYPHS], bn = d->now_n[UI_DRAWN_GLYPHS], from = 0u, seen = 0u;
    while (from < an && from < bn && a[from].hash == b[from].hash) from++;
    while (an > from && bn > from && a[an - 1u].hash == b[bn - 1u].hash) { an--; bn--; }
    if (an - from < 16u || bn - from < 16u) return 0;
    struct { int32_t dy; uint32_t n; } said[64];
    uint32_t step = (bn - from) / 256u + 1u, best = 0u;
    ui_damage_chain(d, UI_DRAWN_GLYPHS, head);
    for (uint32_t i = from; i < bn; i += step) {
        for (uint32_t o = head[ui_moved_slot(b[i].loose)]; o != UINT32_MAX; o = d->next[o]) {
            if (o < from || o >= an || a[o].loose != b[i].loose) continue;
            float by = b[i].y - a[o].y;
            if (by == 0.0f || by != floorf(by) || fabsf(by) > 8192.0f) continue;
            uint32_t t = 0u;
            while (t < seen && said[t].dy != (int32_t)by) t++;
            if (t == seen) { if (seen == 64u) continue; said[seen].dy = (int32_t)by; said[seen++].n = 0u; }
            if (++said[t].n > said[best].n) best = t;
        }
    }
    return seen && said[best].n >= 8u ? said[best].dy : 0;
}

// Finds a part of the window that a scroll moved up or down whole, and marks what has to be drawn
// besides moving it. Every pixel that isn't proven to be the one it came from is marked.
static inline bool ui_damage_find_moved(UiDamage *d, int32_t w, int32_t h) {
    uint32_t head[UI_MOVED_SLOTS];
    int32_t dy = ui_damage_vote(d, head);
    if (dy == 0) return false;
    // The area is what the letters that moved cover, before and after, as far as their clips let them.
    const UiDrawn *a = d->was[UI_DRAWN_GLYPHS], *b = d->now[UI_DRAWN_GLYPHS];
    float x0 = 1e9f, x1 = -1e9f, y0 = 1e9f, y1 = -1e9f;
    for (uint32_t i = 0; i < d->now_n[UI_DRAWN_GLYPHS]; i++) {
        for (uint32_t o = head[ui_moved_slot(b[i].loose)]; o != UINT32_MAX; o = d->next[o]) {
            if (a[o].loose != b[i].loose || b[i].y - a[o].y != (float)dy || (i < d->was_n[UI_DRAWN_GLYPHS] && a[i].hash == b[i].hash)) continue;
            x0 = fminf(x0, b[i].x0); x1 = fmaxf(x1, b[i].x1);
            y0 = fminf(y0, fminf(a[o].cy0, b[i].cy0)); y1 = fmaxf(y1, fmaxf(a[o].cy1, b[i].cy1));
            break;
        }
    }
    UiPxRect all = { (int32_t)ceilf(fmaxf(x0, 0.0f)), (int32_t)ceilf(fmaxf(y0, 0.0f)), (int32_t)floorf(fminf(x1, (float)w)), (int32_t)floorf(fminf(y1, (float)h)) };
    UiPxRect to = ui_px_both(all, ui_px_down(all, dy)), of = ui_px_down(to, -dy);
    if (to.x1 - to.x0 < 32 || to.y1 - to.y0 < 32) return false;
    UiPxRect span = ui_px_union(to, of);
    d->n = 0u;
    for (uint32_t k = 0; k < UI_DRAWN_KINDS; k++) {
        a = d->was[k]; b = d->now[k];
        uint32_t an = d->was_n[k], bn = d->now_n[k], from = 0u, tail = 0u, last = 0u;
        while (from < an && from < bn && a[from].hash == b[from].hash) from++;
        while (an - tail > from && bn - tail > from && a[an - tail - 1u].hash == b[bn - tail - 1u].hash) tail++;
        memset(d->kept, 0, an);
        ui_damage_chain(d, k, head);
        // Pairs keep their order, so what is drawn over what stays the same.
        last = from;
        for (uint32_t i = 0; i < bn; i++) {
            UiPxRect box = ui_drawn_px(&b[i], w, h);
            uint32_t mate = i < from ? i : i >= bn - tail ? i + an - bn : UINT32_MAX;
            bool went = false;
            if (mate == UINT32_MAX && b[i].loose) {
                for (uint32_t o = head[ui_moved_slot(b[i].loose)]; o != UINT32_MAX; o = d->next[o]) {
                    if (o < last || o >= an - tail || a[o].loose != b[i].loose || fabsf(b[i].y - a[o].y - (float)dy) > 0.016f) continue;
                    float at = a[o].cy0 + (float)dy, end = a[o].cy1 + (float)dy;
                    bool same = fabsf(b[i].cy0 - at) < 0.016f && fabsf(b[i].cy1 - end) < 0.016f;
                    if (!same && !(b[i].stiff | a[o].stiff)) same = fabsf(fmaxf(b[i].cy0, (float)to.y0) - fmaxf(at, (float)to.y0)) < 0.016f && fabsf(fminf(b[i].cy1, (float)to.y1) - fminf(end, (float)to.y1)) < 0.016f;
                    if (same) { mate = o; went = true; }
                    break;
                }
            }
            if (mate == UINT32_MAX && b[i].loose) {
                for (uint32_t o = head[ui_moved_slot(b[i].loose)]; o != UINT32_MAX; o = d->next[o]) {
                    if (o >= last && o < an - tail && a[o].loose == b[i].loose && a[o].y == b[i].y && a[o].cy0 == b[i].cy0 && a[o].cy1 == b[i].cy1) { mate = o; break; }
                }
            } else if (mate == UINT32_MAX) {
                for (uint32_t o = last; o < an - tail && o < last + 4u; o++) if (a[o].hash == b[i].hash) { mate = o; break; }
            }
            if (mate == UINT32_MAX) { ui_damage_mark_px(d, box); continue; }
            d->kept[mate] = 1u;
            if (i >= from && i < bn - tail) last = mate + 1u;
            if (went) {
                ui_damage_mark_around(d, box, to);
                ui_damage_mark_around(d, ui_drawn_px(&a[mate], w, h), to);
            } else if (k != UI_DRAWN_QUADS || !ui_damage_flat(d, i, span)) {
                // It stays, and what moved carried its pixels along.
                ui_damage_mark_px(d, ui_px_both(box, to));
                ui_damage_mark_px(d, ui_px_down(ui_px_both(box, of), dy));
            }
        }
        for (uint32_t i = 0; i < an; i++) {
            if (d->kept[i]) continue;
            UiPxRect box = ui_drawn_px(&a[i], w, h);
            ui_damage_mark_around(d, box, to);
            ui_damage_mark_px(d, ui_px_down(ui_px_both(box, of), dy));
        }
    }
    d->moved = to;
    d->dy = dy;
    return true;
}

static inline int64_t ui_damage_area(const UiDamage *d) {
    int64_t all = 0;
    for (uint32_t i = 0; i < d->n; i++) all += ui_px_area(d->rect[i]);
    return all;
}

static inline void ui_damage_join(UiDamage *d) {
    // Areas grow into each other. Two that cost no less than one around both become it.
    for (uint32_t i = 0; i < d->n; i++) {
        for (uint32_t j = i + 1u; j < d->n; j++) {
            UiPxRect both = ui_px_union(d->rect[i], d->rect[j]);
            if (ui_px_area(both) > ui_px_area(d->rect[i]) + ui_px_area(d->rect[j]) + 4096) continue;
            d->rect[i] = both;
            d->rect[j] = d->rect[--d->n];
            i = UINT32_MAX;
            break;
        }
    }
    while (d->n > UI_DAMAGE_RECTS) {
        uint32_t x = 0u, y = 1u;
        int64_t least = INT64_MAX;
        for (uint32_t i = 0; i < d->n; i++) {
            for (uint32_t j = i + 1u; j < d->n; j++) {
                int64_t more = ui_px_area(ui_px_union(d->rect[i], d->rect[j])) - ui_px_area(d->rect[i]) - ui_px_area(d->rect[j]);
                if (more < least) { least = more; x = i; y = j; }
            }
        }
        d->rect[x] = ui_px_union(d->rect[x], d->rect[y]);
        d->rect[y] = d->rect[--d->n];
    }
}

// Finds what differs from the last frame kept, in at most UI_DAMAGE_RECTS areas. None means the picture is the same.
static inline void ui_damage_find(UiDamage *d, int32_t w, int32_t h) {
    d->n = 0u;
    d->moved = (UiPxRect){ 0, 0, 0, 0 };
    for (uint32_t k = 0; k < UI_DRAWN_KINDS; k++) {
        const UiDrawn *a = d->was[k], *b = d->now[k];
        uint32_t an = d->was_n[k], bn = d->now_n[k], from = 0u;
        while (from < an && from < bn && a[from].hash == b[from].hash) from++;
        while (an > from && bn > from && a[an - 1u].hash == b[bn - 1u].hash) { an--; bn--; }
        // With as many as before, those in place stay in order and need no drawing.
        bool paired = an == bn;
        for (uint32_t i = from; i < an; i++) if (!paired || a[i].hash != b[i].hash) ui_damage_mark(d, &a[i], w, h);
        for (uint32_t i = from; i < bn; i++) if (!paired || a[i].hash != b[i].hash) ui_damage_mark(d, &b[i], w, h);
    }
    ui_damage_join(d);
    // Moving pixels costs a small part of drawing them.
    int64_t plain = ui_damage_area(d);
    if (plain < 65536) return;
    UiPxRect rect[UI_DAMAGE_PARTS];
    uint32_t n = d->n;
    memcpy(rect, d->rect, sizeof(rect));
    if (ui_damage_find_moved(d, w, h)) {
        ui_damage_join(d);
        if (ui_damage_area(d) + ui_px_area(d->moved) / 8 < plain) return;
    }
    d->moved = (UiPxRect){ 0, 0, 0, 0 };
    memcpy(d->rect, rect, sizeof(rect));
    d->n = n;
}

// The last quad that hides everything drawn before it in `r`: plain, solid, square-cornered and
// unclipped. UINT32_MAX when there is none.
static inline uint32_t ui_damage_under(const QuadInst *quads, uint32_t n, UiPxRect r, float scale) {
    for (uint32_t i = n; i-- > 0u;) {
        const QuadInst *q = &quads[i];
        if (q->kind != 0u || (q->flags & UI_FLAG_CLIP_INDEX) || (float)q->fill[3] != 1.0f || (float)q->border[0] > 0.01f || (float)q->shadow[0] > 0.01f) continue;
        if (q->clip[0] != 0.0f || q->clip[1] != 0.0f || q->clip[2] != 0.0f || q->clip[3] != 0.0f) continue;
        if ((float)q->radii[0] > 0.0f || (float)q->radii[1] > 0.0f || (float)q->radii[2] > 0.0f || (float)q->radii[3] > 0.0f) continue;
        if (q->rect[0] * scale <= (float)r.x0 && q->rect[1] * scale <= (float)r.y0 && (q->rect[0] + q->rect[2]) * scale >= (float)r.x1 && (q->rect[1] + q->rect[3]) * scale >= (float)r.y1) return i;
    }
    return UINT32_MAX;
}

// The frame just described is now the one kept.
static inline void ui_damage_keep(UiDamage *d) {
    for (uint32_t k = 0; k < UI_DRAWN_KINDS; k++) {
        UiDrawn *t = d->was[k];
        d->was[k] = d->now[k];
        d->now[k] = t;
        d->was_n[k] = d->now_n[k];
    }
}
#endif

// Finds emoji in a run and shapes them with the system's color font. text_linux.c draws and wgpu_linux.c
// measures with these same rules, so a run is as wide as its box.
#pragma once
#include <stdbool.h>
#include <stdint.h>
#include <fontconfig/fontconfig.h>
#include <ft2build.h>
#include FT_FREETYPE_H
#include <hb.h>
#include <hb-ft.h>
#include "../ui_ime.h"

typedef struct {
    FT_Face    ft;
    // Scaled to the face's own units, since a color font often has only one size.
    hb_font_t *hb;
    float      upem;
} UiEmoji;

// Scalars drawn as emoji without a variation selector (Unicode Emoji_Presentation, flags apart).
static const uint32_t ui_emoji_ranges[][2] = {
        {0x231A,0x231B}, {0x23E9,0x23EC}, {0x23F0,0x23F0}, {0x23F3,0x23F3}, {0x25FD,0x25FE}, {0x2614,0x2615},
        {0x2648,0x2653}, {0x267F,0x267F}, {0x2693,0x2693}, {0x26A1,0x26A1}, {0x26AA,0x26AB}, {0x26BD,0x26BE},
        {0x26C4,0x26C5}, {0x26CE,0x26CE}, {0x26D4,0x26D4}, {0x26EA,0x26EA}, {0x26F2,0x26F3}, {0x26F5,0x26F5},
        {0x26FA,0x26FA}, {0x26FD,0x26FD}, {0x2705,0x2705}, {0x270A,0x270B}, {0x2728,0x2728}, {0x274C,0x274C},
        {0x274E,0x274E}, {0x2753,0x2755}, {0x2757,0x2757}, {0x2795,0x2797}, {0x27B0,0x27B0}, {0x27BF,0x27BF},
        {0x2B1B,0x2B1C}, {0x2B50,0x2B50}, {0x2B55,0x2B55}, {0x1F004,0x1F004}, {0x1F0CF,0x1F0CF}, {0x1F18E,0x1F18E},
        {0x1F191,0x1F19A}, {0x1F201,0x1F201}, {0x1F21A,0x1F21A}, {0x1F22F,0x1F22F}, {0x1F232,0x1F236},
        {0x1F238,0x1F23A}, {0x1F250,0x1F251}, {0x1F300,0x1F320}, {0x1F32D,0x1F335}, {0x1F337,0x1F37C},
        {0x1F37E,0x1F393}, {0x1F3A0,0x1F3CA}, {0x1F3CF,0x1F3D3}, {0x1F3E0,0x1F3F0}, {0x1F3F4,0x1F3F4},
        {0x1F3F8,0x1F43E}, {0x1F440,0x1F440}, {0x1F442,0x1F4FC}, {0x1F4FF,0x1F53D}, {0x1F54B,0x1F54E},
        {0x1F550,0x1F567}, {0x1F57A,0x1F57A}, {0x1F595,0x1F596}, {0x1F5A4,0x1F5A4}, {0x1F5FB,0x1F64F},
        {0x1F680,0x1F6C5}, {0x1F6CC,0x1F6CC}, {0x1F6D0,0x1F6D2}, {0x1F6D5,0x1F6D8}, {0x1F6DC,0x1F6DF},
        {0x1F6EB,0x1F6EC}, {0x1F6F4,0x1F6FC}, {0x1F7E0,0x1F7EB}, {0x1F7F0,0x1F7F0}, {0x1F90C,0x1F93A},
        {0x1F93C,0x1F945}, {0x1F947,0x1F9FF}, {0x1FA70,0x1FA7C}, {0x1FA80,0x1FA8A}, {0x1FA8E,0x1FAC6},
        {0x1FAC8,0x1FAC8}, {0x1FACD,0x1FADC}, {0x1FADF,0x1FAEA}, {0x1FAEF,0x1FAF8},
};

static bool ui_emoji_is_shown(uint32_t c) {
    uint32_t lo = 0, hi = sizeof(ui_emoji_ranges) / sizeof(ui_emoji_ranges[0]);
    while (lo < hi) {
        uint32_t mid = (lo + hi) / 2u;
        if (c > ui_emoji_ranges[mid][1]) lo = mid + 1u;
        else if (c < ui_emoji_ranges[mid][0]) hi = mid;
        else return true;
    }
    return false;
}

static uint32_t ui_emoji_step(const uint8_t *s, uint32_t len, uint32_t i, uint32_t *c) {
    *c = ui_utf8_scalar_at(s, len, i);
    if (*c < 0x80u || (*c == 0xFFFDu && s[i] != 0xEFu)) return 1u;
    return *c < 0x800u ? 2u : (*c < 0x10000u ? 3u : 4u);
}

// The bytes of the emoji at 'i', or 0 when there is none.
static uint32_t ui_emoji_len(const uint8_t *s, uint32_t len, uint32_t i) {
    uint32_t at = i;
    for (;;) {
        uint32_t c = 0, d = 0;
        uint32_t next = at + ui_emoji_step(s, len, at, &c);
        uint32_t after = next < len ? next + ui_emoji_step(s, len, next, &d) : next;
        if (c >= 0x1F1E6u && c <= 0x1F1FFu) return d >= 0x1F1E6u && d <= 0x1F1FFu ? after - i : 0u;
        bool key = (c >= '0' && c <= '9') || c == '#' || c == '*';
        if (key) {
            uint32_t e = 0;
            if (d == 0xFE0Fu && after < len) { after += ui_emoji_step(s, len, after, &e); d = e; }
            return d == 0x20E3u ? after - i : 0u;
        }
        bool toned = d >= 0x1F3FBu && d <= 0x1F3FFu;
        if (c < 0xA9u || d == 0xFE0Eu || !(ui_emoji_is_shown(c) || d == 0xFE0Fu || (toned && c >= 0x261Du))) return at > i ? at - i : 0u;
        // What belongs to it: a selector, a skin tone, a keycap, or the tags of a region's flag.
        while (next < len) {
            uint32_t n = ui_emoji_step(s, len, next, &d);
            if (!(d == 0xFE0Fu || d == 0x20E3u || (d >= 0x1F3FBu && d <= 0x1F3FFu) || (d >= 0xE0020u && d <= 0xE007Fu))) break;
            next += n;
        }
        if (next >= len || d != 0x200Du || next + 3u >= len) return next - i;
        // A joiner: the next one is part of the same picture.
        at = next + 3u;
        uint32_t more = ui_emoji_step(s, len, at, &c);
        uint32_t vs = 0;
        if (at + more < len) (void)ui_emoji_step(s, len, at + more, &vs);
        if (!(ui_emoji_is_shown(c) || vs == 0xFE0Fu || (c >= 0x2600u && c <= 0x27BFu))) return next - i;
        if (!(ui_emoji_is_shown(c) || vs == 0xFE0Fu)) return at + more - i;
    }
}

// Shapes the emoji s[at, at + n) into 'buf'. False when the font lacks it.
static bool ui_emoji_shape(const UiEmoji *e, hb_buffer_t *buf, const uint8_t *s, uint32_t len, uint32_t at, uint32_t n) {
    hb_buffer_clear_contents(buf);
    hb_buffer_add_utf8(buf, (const char *)s, (int)len, at, (int)n);
    hb_buffer_guess_segment_properties(buf);
    hb_shape(e->hb, buf, NULL, 0);
    unsigned int count = 0;
    const hb_glyph_info_t *info = hb_buffer_get_glyph_infos(buf, &count);
    for (unsigned int i = 0; i < count; i++) if (info[i].codepoint == 0u) return false;
    return count > 0u;
}

// The next emoji the font has from '*at' on; false when there is none.
static bool ui_emoji_next(const UiEmoji *e, hb_buffer_t *buf, const uint8_t *s, uint32_t len, uint32_t *at, uint32_t *n) {
    if (!e->hb || len > 0x7FFFFFFFu) return false;
    // Every emoji has a byte of 0xE2 or more, which most text has none of.
    uint32_t any = *at;
    while (any < len && s[any] < 0xE2u) any++;
    if (any == len) return false;
    for (uint32_t i = *at, c = 0; i < len;) {
        uint32_t m = ui_emoji_len(s, len, i);
        if (m && ui_emoji_shape(e, buf, s, len, i, m)) { *at = i; *n = m; return true; }
        i += m ? m : ui_emoji_step(s, len, i, &c);
    }
    return false;
}

// Loads glyph 'gid' in color at the size nearest 'px', and says how far to scale it.
static bool ui_emoji_load(FT_Face face, uint32_t gid, float px, float *scale) {
    *scale = 1.0f;
    if (face->num_fixed_sizes > 0) {
        int best = 0;
        for (int i = 1; i < face->num_fixed_sizes; i++) {
            float a = (float)face->available_sizes[i].y_ppem / 64.0f, b = (float)face->available_sizes[best].y_ppem / 64.0f;
            if (b < px ? a > b : (a >= px && a < b)) best = i;
        }
        float size = (float)face->available_sizes[best].y_ppem / 64.0f;
        if (!(size > 0.0f) || FT_Select_Size(face, best) != 0) return false;
        *scale = px / size;
    } else if (FT_Set_Char_Size(face, 0, (FT_F26Dot6)(px * 64.0f), 72, 72) != 0) return false;
    return FT_Load_Glyph(face, gid, FT_LOAD_DEFAULT | FT_LOAD_COLOR | FT_LOAD_RENDER) == 0 &&
        face->glyph->bitmap.pixel_mode == FT_PIXEL_MODE_BGRA && face->glyph->bitmap.buffer;
}

static void ui_emoji_close(UiEmoji *e) {
    if (e->hb) hb_font_destroy(e->hb);
    if (e->ft) FT_Done_Face(e->ft);
    *e = (UiEmoji){ 0 };
}

// Opens the system's emoji font. Without one that FreeType draws in color, emoji stay ordinary text.
static void ui_emoji_open(FT_Library lib, UiEmoji *e) {
    *e = (UiEmoji){ 0 };
    static const char *const names[] = { "emoji", "Noto Color Emoji" };
    for (uint32_t i = 0; i < 2u && !e->hb; i++) {
        FcPattern *pat = FcPatternCreate();
        if (!pat) return;
        FcPatternAddString(pat, FC_FAMILY, (const FcChar8 *)names[i]);
        FcConfigSubstitute(NULL, pat, FcMatchPattern);
        FcDefaultSubstitute(pat);
        FcResult res = FcResultNoMatch;
        FcPattern *m = FcFontMatch(NULL, pat, &res);
        FcChar8 *file = NULL;
        int index = 0;
        if (m && FcPatternGetString(m, FC_FILE, 0, &file) == FcResultMatch && file) {
            if (FcPatternGetInteger(m, FC_INDEX, 0, &index) != FcResultMatch) index = 0;
            if (FT_New_Face(lib, (const char *)file, index, &e->ft) != 0) e->ft = NULL;
        }
        if (m) FcPatternDestroy(m);
        FcPatternDestroy(pat);
        float scale = 1.0f;
        FT_UInt gid = e->ft && FT_HAS_COLOR(e->ft) ? FT_Get_Char_Index(e->ft, 0x1F600u) : 0u;
        if (gid && ui_emoji_load(e->ft, gid, 16.0f, &scale)) {
            hb_face_t *face = hb_ft_face_create_referenced(e->ft);
            e->hb = hb_font_create(face);
            e->upem = (float)hb_face_get_upem(face);
            hb_face_destroy(face);
        }
        if (!e->hb || !(e->upem > 0.0f)) ui_emoji_close(e);
    }
}

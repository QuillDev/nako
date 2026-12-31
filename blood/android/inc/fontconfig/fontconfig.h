// The few Fontconfig calls the renderer makes, answered from Android's own font folder.
#pragma once
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <stdio.h>
#include <unistd.h>
typedef unsigned char FcChar8;
typedef int FcBool;
typedef enum { FcResultMatch, FcResultNoMatch } FcResult;
typedef enum { FcMatchPattern } FcMatchKind;
typedef struct { char name[128]; char file[256]; int weight; } FcPattern;
#define FC_FAMILY "family"
#define FC_LANG "lang"
#define FC_POSTSCRIPT_NAME "postscriptname"
#define FC_FILE "file"
#define FC_INDEX "index"
#define FC_WEIGHT "weight"
#define FC_WEIGHT_LIGHT 50
#define FC_WEIGHT_REGULAR 80
#define FC_WEIGHT_MEDIUM 100
#define FC_WEIGHT_SEMIBOLD 180
#define FC_WEIGHT_BOLD 200
static inline FcBool FcInit(void) { return 1; }
static inline FcPattern *FcPatternCreate(void) { return calloc(1, sizeof(FcPattern)); }
static inline void FcPatternDestroy(FcPattern *p) { free(p); }
static inline FcBool FcPatternAddString(FcPattern *p, const char *o, const FcChar8 *s) { (void)o; snprintf(p->name, sizeof p->name, "%s", (const char *)s); return 1; }
static inline FcBool FcPatternAddInteger(FcPattern *p, const char *o, int i) { (void)o; p->weight = i; return 1; }
static inline FcBool FcConfigSubstitute(void *c, FcPattern *p, FcMatchKind k) { (void)c; (void)p; (void)k; return 1; }
static inline void FcDefaultSubstitute(FcPattern *p) { (void)p; }
static inline FcPattern *FcFontMatch(void *c, FcPattern *p, FcResult *r) {
    (void)c;
    static const char *const sans[] = { "/system/fonts/Roboto-Regular.ttf", "/system/fonts/RobotoStatic-Regular.ttf", "/system/fonts/DroidSans.ttf", NULL };
    static const char *const mono[] = { "/system/fonts/DroidSansMono.ttf", "/system/fonts/CutiveMono.ttf", NULL };
    static const char *const cjk[] = { "/system/fonts/NotoSansCJK-Regular.ttc", "/system/fonts/DroidSansFallback.ttf", NULL };
    const char *const *list = strcmp(p->name, "ja") == 0 || strcmp(p->name, "ko") == 0 ? cjk : strcasecmp(p->name, "monospace") == 0 ? mono : sans;
    for (; *list; list++) if (access(*list, R_OK) == 0) {
        FcPattern *m = calloc(1, sizeof *m);
        if (!m) break;
        snprintf(m->file, sizeof m->file, "%s", *list);
        snprintf(m->name, sizeof m->name, "%s", list == mono || strstr(*list, "Mono") ? "monospace" : "sans-serif");
        *r = FcResultMatch; return m;
    }
    *r = FcResultNoMatch; return NULL;
}
static inline FcResult FcPatternGetString(FcPattern *p, const char *o, int n, FcChar8 **s) {
    if (n != 0) return FcResultNoMatch;
    *s = (FcChar8 *)(strcmp(o, FC_FILE) == 0 ? p->file : p->name); return FcResultMatch;
}
static inline FcResult FcPatternGetInteger(FcPattern *p, const char *o, int n, int *i) { (void)p; (void)o; if (n != 0) return FcResultNoMatch; *i = 0; return FcResultMatch; }

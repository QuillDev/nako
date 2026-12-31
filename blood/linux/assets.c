#include <stddef.h>
#include <stdint.h>
#include <string.h>

static const uint8_t file0[] = {
#embed "../desktop/nako.png"
};
static const uint8_t file1[] = {
#embed "../desktop/antigravity.png"
};
static const uint8_t file2[] = {
#embed "../desktop/fonts/InstrumentSerif-normal.ttf"
};
static const uint8_t file3[] = {
#embed "../desktop/fonts/InstrumentSerif-italic.ttf"
};
static const uint8_t file4[] = {
#embed "../desktop/fonts/Inter-Regular.ttf"
};
static const uint8_t file5[] = {
#embed "../desktop/fonts/Inter-Medium.ttf"
};
static const uint8_t file6[] = {
#embed "../desktop/fonts/Inter-SemiBold.ttf"
};
static const uint8_t file7[] = {
#embed "../desktop/fonts/Inter-Oblique.ttf"
};
static const uint8_t file8[] = {
#embed "../desktop/fonts/Inter-SemiBoldOblique.ttf"
};
static const uint8_t file9[] = {
#embed "../desktop/fonts/Inter-LICENSE.txt"
};
static const struct { const char *name; const uint8_t *bytes; size_t size; } files[] = {
    { "nako.png", file0, sizeof(file0) },
    { "antigravity.png", file1, sizeof(file1) },
    { "InstrumentSerif-normal.ttf", file2, sizeof(file2) },
    { "InstrumentSerif-italic.ttf", file3, sizeof(file3) },
    { "Inter-Regular.ttf", file4, sizeof(file4) },
    { "Inter-Medium.ttf", file5, sizeof(file5) },
    { "Inter-SemiBold.ttf", file6, sizeof(file6) },
    { "Inter-Oblique.ttf", file7, sizeof(file7) },
    { "Inter-SemiBoldOblique.ttf", file8, sizeof(file8) },
    { "Inter-LICENSE.txt", file9, sizeof(file9) },
};

// Returns the file's size, or 0 when there is none, and copies it when it fits.
uint64_t nako_linux_asset(const uint8_t *name, uint64_t len, uint8_t *into, uint64_t cap) {
    for (size_t i = 0; i < sizeof(files) / sizeof(files[0]); i++) {
        if (strlen(files[i].name) != len || memcmp(files[i].name, name, len) != 0) continue;
        if (cap >= files[i].size) memcpy(into, files[i].bytes, files[i].size);
        return files[i].size;
    }
    return 0;
}

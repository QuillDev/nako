// What clang's Apple runtime library does for @available. Linux's clang comes without that library.
#include <stdbool.h>
#include <stdint.h>
typedef struct { uint32_t platform, version; } Build;
extern bool _availability_version_check(uint32_t count, Build versions[]);
int32_t __isPlatformVersionAtLeast(uint32_t platform, uint32_t major, uint32_t minor, uint32_t patch) {
    Build want = { platform, (major & 0xffff) << 16 | (minor & 0xff) << 8 | (patch & 0xff) };
    return _availability_version_check(1, &want);
}

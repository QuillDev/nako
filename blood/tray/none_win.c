// Windows has no tray icon yet, so opening says there is none.
#include <stddef.h>
#include <stdint.h>

int32_t nako_tray_open(const uint8_t *argb, size_t n, int32_t side) { return 0; }
int32_t nako_tray_wait(int32_t ms, uint8_t *token, size_t n) { return -1; }
int32_t nako_tray_close(void) { return 0; }

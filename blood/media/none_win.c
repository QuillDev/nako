// Windows has no player yet: opening fails, and the app says the file can't be played.
#include <stddef.h>
#include <stdint.h>

int32_t nako_media_open(uint64_t id, const uint8_t *data, size_t n, int32_t video) { return -1; }
int32_t nako_media_close(uint64_t id) { return 0; }
int32_t nako_media_play(uint64_t id, int32_t on) { return -1; }
int32_t nako_media_seek(uint64_t id, int64_t at, int32_t exact) { return -1; }
int32_t nako_media_rate(uint64_t id, int32_t rate) { return -1; }
int32_t nako_media_volume(uint64_t id, int32_t at, int32_t muted) { return -1; }
int32_t nako_media_look(uint64_t id, int64_t *into, size_t n) { return -1; }
int32_t nako_media_frame(uint64_t id, uint8_t *into, size_t n) { return -1; }
int32_t nako_media_video_ready(void) { return 0; }
int32_t nako_media_video_open(void) { return -1; }
int32_t nako_media_video_close(void) { return 0; }
int32_t nako_media_video_take(const uint8_t *frame, size_t n, int32_t *size, size_t size_n) { return -1; }
int32_t nako_media_video_picture(uint8_t *into, size_t n) { return -1; }

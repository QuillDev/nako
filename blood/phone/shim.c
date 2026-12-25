// A computer: there is no phone.
#include <stddef.h>
#include <stdint.h>
int nako_phone_here(void) { return 0; }
int nako_phone_open(const uint8_t *url, size_t n) { (void)url; (void)n; return 0; }
int nako_phone_pick(int picture, uint8_t *out, size_t n) { (void)picture; (void)out; (void)n; return 0; }
int nako_phone_save(const uint8_t *name, size_t name_n, const uint8_t *bytes, size_t n) { (void)name; (void)name_n; (void)bytes; (void)n; return 0; }
int nako_phone_microphone(int on) { (void)on; return 0; }
int nako_phone_hear(uint8_t *out, size_t n) { (void)out; (void)n; return 0; }
int nako_phone_install(const uint8_t *path, size_t n) { (void)path; (void)n; return 0; }
int nako_phone_typing(int on) { (void)on; return 0; }
int nako_phone_light(void) { return 0; }
int nako_phone_leave(void) { return 0; }
int nako_phone_backs(void) { return 0; }
int nako_phone_front(void) { return 1; }

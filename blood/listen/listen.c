// Turns live speech into words with transcribe.cpp. One model, one recording at a time.
// In, on stdin: a letter, a little-endian u32 length and that many bytes.
//   A: 16 kHz mono s16le sound   F: the recording is over   R: drop it
// Out, on stdout, one line each:
//   ready, once | words <samples heard> <text so far>, for A | done <samples heard> <text>, for F | dropped 0, for R | failed <why>, and it ends
#include "transcribe.h"
#include "transcribe/parakeet.h"
#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#define MOST_BYTES (1u << 20)

static struct transcribe_session *session;
static int on;
static uint64_t heard;

static int read_all(void *to, size_t n) {
  uint8_t *p = to;
  while (n > 0) {
    ssize_t got = read(0, p, n);
    if (got < 0 && errno == EINTR) continue;
    if (got <= 0) return 0;
    p += got;
    n -= (size_t)got;
  }
  return 1;
}

static void say(const char *kind, const char *text) {
  printf("%s %llu ", kind, (unsigned long long)heard);
  for (const char *c = text ? text : ""; *c; c++) putchar(*c == '\n' || *c == '\r' ? ' ' : *c);
  putchar('\n');
  fflush(stdout);
}

static int fail(const char *what, int status) {
  printf("failed %s: %s\n", what, transcribe_status_string(status));
  fflush(stdout);
  return 1;
}

static const char *words(void) {
  static struct transcribe_stream_text text;
  transcribe_stream_text_init(&text);
  return transcribe_stream_get_text(session, &text) == TRANSCRIBE_OK && text.full_text ? text.full_text : "";
}

static int begin(void) {
  struct transcribe_run_params run;
  transcribe_run_params_init(&run);
  run.timestamps = TRANSCRIBE_TIMESTAMPS_NONE;
  struct transcribe_parakeet_buffered_stream_ext window;
  transcribe_parakeet_buffered_stream_ext_init(&window);
  // Less sound before each piece makes the model lose whole phrases.
  window.left_ms = 5600;
  window.chunk_ms = 960;
  window.right_ms = 480;
  struct transcribe_stream_params stream;
  transcribe_stream_params_init(&stream);
  stream.family = &window.ext;
  heard = 0;
  int status = transcribe_stream_begin(session, &run, &stream);
  on = status == TRANSCRIBE_OK;
  return status;
}

static void drop(void) {
  transcribe_stream_reset(session);
  on = 0;
  heard = 0;
}

int main(int argc, char **argv) {
  if (argc != 2) { fprintf(stderr, "usage: nako-listen <model>\n"); return 2; }
  transcribe_log_set(NULL, NULL);
  struct transcribe_model_load_params load;
  transcribe_model_load_params_init(&load);
  load.backend = TRANSCRIBE_BACKEND_CPU;
  struct transcribe_model *model = NULL;
  int status = transcribe_model_load_file(argv[1], &load, &model);
  if (status != TRANSCRIBE_OK) return fail("model", status);
  struct transcribe_session_params params;
  transcribe_session_params_init(&params);
  params.n_threads = 4;
  status = transcribe_session_init(model, &params, &session);
  if (status != TRANSCRIBE_OK) return fail("session", status);
  static int16_t sound[MOST_BYTES / 2];
  static float samples[MOST_BYTES / 2];
  puts("ready");
  fflush(stdout);
  uint8_t head[5];
  while (read_all(head, sizeof head)) {
    uint32_t n = head[1] | (uint32_t)head[2] << 8 | (uint32_t)head[3] << 16 | (uint32_t)head[4] << 24;
    if (n > MOST_BYTES || n % 2 || !read_all(sound, n)) { puts("failed bad message"); return 1; }
    if (head[0] == 'R') { drop(); say("dropped", ""); continue; }
    struct transcribe_stream_update update;
    transcribe_stream_update_init(&update);
    if (head[0] == 'F') {
      if (on && (status = transcribe_stream_finalize(session, &update)) != TRANSCRIBE_OK) return fail("finish", status);
      say("done", on ? words() : "");
      drop();
      continue;
    }
    if (head[0] != 'A') { puts("failed bad message"); return 1; }
    if (n == 0) { say("words", on ? words() : ""); continue; }
    if (!on && (status = begin()) != TRANSCRIBE_OK) return fail("begin", status);
    for (uint32_t i = 0; i < n / 2; i++) samples[i] = sound[i] / 32768.0f;
    if ((status = transcribe_stream_feed(session, samples, (int)(n / 2), &update)) != TRANSCRIBE_OK) return fail("feed", status);
    heard += n / 2;
    say("words", words());
  }
  transcribe_session_free(session);
  transcribe_model_free(model);
  return 0;
}

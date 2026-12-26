// Between Kotlin (src/), the window (nako-blood-ui/kit/ui/android) and the app. The app runs on one thread of its own for as long as the process lives.
#include "../../nako-blood-ui/kit/ui/android/shell_android.h"
#include <android/log.h>
#include <android/native_window_jni.h>
#include <dlfcn.h>
#include <errno.h>
#include <jni.h>
#include <netdb.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdlib.h>
#include <string.h>
#include <sys/syscall.h>
#include <sys/utsname.h>
#include <unistd.h>

#define LOG(...) __android_log_print(ANDROID_LOG_INFO, "NakoBlood", __VA_ARGS__)

static JavaVM *vm;
static jclass phone;
static pthread_key_t leaving;
static atomic_int light, backs, front;

static void detach(void *env) { (void)env; (*vm)->DetachCurrentThread(vm); }

static JNIEnv *env_here(void) {
    JNIEnv *env = NULL;
    if ((*vm)->GetEnv(vm, (void **)&env, JNI_VERSION_1_6) == JNI_OK) return env;
    if ((*vm)->AttachCurrentThread(vm, &env, NULL) != JNI_OK) return NULL;
    pthread_setspecific(leaving, env);
    return env;
}

static bool threw(JNIEnv *env) {
    if (!(*env)->ExceptionCheck(env)) return false;
    (*env)->ExceptionDescribe(env);
    (*env)->ExceptionClear(env);
    return true;
}

static jbyteArray bytes_of(JNIEnv *env, const uint8_t *p, size_t n) {
    if (n > INT32_MAX) return NULL;
    jbyteArray a = (*env)->NewByteArray(env, (jsize)n);
    if (a && n) (*env)->SetByteArrayRegion(env, a, 0, (jsize)n, (const jbyte *)p);
    if (threw(env)) return NULL;
    return a;
}

static int call_on(const char *name, bool on) {
    JNIEnv *env = env_here();
    if (!env) return 0;
    (*env)->CallStaticVoidMethod(env, phone, (*env)->GetStaticMethodID(env, phone, name, "(Z)V"), (jboolean)on);
    return !threw(env);
}

static bool call_bytes(const char *name, const uint8_t *a, size_t an, const uint8_t *b, size_t bn, bool two) {
    JNIEnv *env = env_here();
    if (!env || (*env)->PushLocalFrame(env, 8) != 0) return false;
    jbyteArray ja = bytes_of(env, a, an), jb = two ? bytes_of(env, b, bn) : NULL;
    bool ok = ja && (!two || jb);
    if (ok) {
        jmethodID m = (*env)->GetStaticMethodID(env, phone, name, two ? "([B[B)Z" : "([B)Z");
        ok = two ? (*env)->CallStaticBooleanMethod(env, phone, m, ja, jb) : (*env)->CallStaticBooleanMethod(env, phone, m, ja);
        if (threw(env)) ok = false;
    }
    (*env)->PopLocalFrame(env, NULL);
    return ok;
}

// Fills `out` with what `name` answers. Returns the size, or 0 when it is empty or too big.
static size_t fill_from(const char *name, bool arg, uint8_t *out, size_t cap) {
    JNIEnv *env = env_here();
    if (!env || (*env)->PushLocalFrame(env, 8) != 0) return 0;
    jbyteArray got = (*env)->CallStaticObjectMethod(env, phone, (*env)->GetStaticMethodID(env, phone, name, "(Z)[B"), (jboolean)arg);
    size_t n = threw(env) || !got ? 0 : (size_t)(*env)->GetArrayLength(env, got);
    if (n > cap) n = 0;
    if (n) (*env)->GetByteArrayRegion(env, got, 0, (jsize)n, (jbyte *)out);
    (*env)->PopLocalFrame(env, NULL);
    return n;
}

// The window's own questions.
void ui_android_on_field(bool active) { call_on("onField", active); }
void ui_android_on_theme(bool on) { call_on("onTheme", on); }
void ui_android_on_raise(void) {}
bool ui_android_clipboard_write(const uint8_t *text, uint64_t n) { return call_bytes("copy", text, n, NULL, 0, false); }

// A paste is read twice: once for its size, then for its bytes.
uint64_t ui_android_clipboard_read(uint8_t *out, uint64_t cap) {
    static uint8_t held[1u << 20];
    size_t n = fill_from("pasted", false, held, sizeof held);
    if (out && n <= cap) memcpy(out, held, n);
    return out && n > cap ? 0 : n;
}

// What the app asks through nako_phone.
int nako_phone_here(void) { return 1; }
int nako_phone_open(const uint8_t *url, size_t n) { return call_bytes("open", url, n, NULL, 0, false); }
int nako_phone_pick(int picture, uint8_t *out, size_t n) { return (int)fill_from("pick", picture != 0, out, n); }
int nako_phone_save(const uint8_t *name, size_t name_n, const uint8_t *bytes, size_t n) { return call_bytes("save", name, name_n, bytes, n, true); }
int nako_phone_microphone(int on) {
    JNIEnv *env = env_here();
    if (!env) return 0;
    jint r = (*env)->CallStaticIntMethod(env, phone, (*env)->GetStaticMethodID(env, phone, "microphone", "(Z)I"), (jboolean)(on != 0));
    return threw(env) ? 0 : r;
}
int nako_phone_hear(uint8_t *out, size_t n) { return (int)fill_from("hear", true, out, n); }
int nako_phone_install(const uint8_t *path, size_t n) { return call_bytes("install", path, n, NULL, 0, false); }
int nako_phone_typing(int on) { return call_on("onTyping", on != 0); }
int nako_phone_light(void) { return atomic_load(&light); }
int nako_phone_leave(void) { return call_on("leave", true); }
int nako_phone_front(void) { return atomic_load(&front); }
int nako_phone_backs(void) { return atomic_load(&backs); }

// Blood's runtime links this, and Android only has it from version 14. The app starts no programs on a phone.
__attribute__((visibility("default"))) int posix_spawn_file_actions_addchdir_np(void *actions, const char *path) { (void)actions; (void)path; return ENOSYS; }

// Blood picks its system calls by the machine's name, and an Intel emulator running this arm64 library gives its own.
__attribute__((visibility("default"))) int uname(struct utsname *u) {
    if (syscall(__NR_uname, u) != 0) return -1;
    strcpy(u->machine, "aarch64");
    return 0;
}

// Blood reads DNS answers the way glibc lays them out. Android has the name and the address the other way round.
static void swap_answers(struct addrinfo *a) {
    for (; a; a = a->ai_next) {
        void *name = a->ai_canonname;
        a->ai_canonname = (char *)a->ai_addr;
        a->ai_addr = name;
    }
}

static void *from_libc(const char *name) {
    void *libc = dlopen("libc.so", RTLD_NOW);
    return libc ? dlsym(libc, name) : NULL;
}

__attribute__((visibility("default"))) int getaddrinfo(const char *host, const char *service, const struct addrinfo *hints, struct addrinfo **out) {
    int (*real)(const char *, const char *, const struct addrinfo *, struct addrinfo **) = from_libc("getaddrinfo");
    struct addrinfo want = { 0 };
    if (hints) { want.ai_family = hints->ai_family; want.ai_socktype = hints->ai_socktype; want.ai_protocol = hints->ai_protocol; }
    int r = real ? real(host, service, &want, out) : EAI_FAIL;
    if (r == 0) swap_answers(*out);
    return r;
}

__attribute__((visibility("default"))) void freeaddrinfo(struct addrinfo *a) {
    void (*real)(struct addrinfo *) = from_libc("freeaddrinfo");
    swap_answers(a);
    if (real) real(a);
}

static void *log_lines(void *arg) {
    int fd = (int)(intptr_t)arg;
    char line[1024];
    size_t n = 0;
    for (char c; read(fd, &c, 1) == 1;) {
        if (c != '\n' && n < sizeof line - 1) { line[n++] = c; continue; }
        line[n] = 0;
        LOG("%s", line);
        n = 0;
    }
    return NULL;
}

static void *run(void *arg) {
    (void)arg;
    void *app = dlopen("libnako_app.so", RTLD_NOW);
    int (*start)(void) = app ? (int (*)(void))dlsym(app, "nako_android_main") : NULL;
    if (!start) { LOG("no app: %s", dlerror()); return NULL; }
    if (!ui_android_renderer(app)) { LOG("no renderer"); return NULL; }
    LOG("the app ended with %d", start());
    _exit(0);
}

static void set_env(JNIEnv *env, const char *name, jstring value) {
    const char *text = (*env)->GetStringUTFChars(env, value, NULL);
    if (!text) return;
    setenv(name, text, 1);
    (*env)->ReleaseStringUTFChars(env, value, text);
}

// `home` is the app's private folder, `temp` its cache, `fonts` where its fonts were copied, and `version` this build's.
static void start(JNIEnv *env, jclass c, jstring home, jstring temp, jstring fonts, jstring version) {
    (void)c;
    static atomic_bool started;
    if (atomic_exchange(&started, true)) return;
    set_env(env, "HOME", home);
    set_env(env, "NAKO_CONFIG_DIR", home);
    set_env(env, "TMPDIR", temp);
    set_env(env, "NAKO_BLOOD_FONTS", fonts);
    set_env(env, "NAKO_BLOOD_VERSION", version);
    int ends[2];
    pthread_t t;
    if (pipe(ends) == 0) {
        dup2(ends[1], 1);
        dup2(ends[1], 2);
        pthread_create(&t, NULL, log_lines, (void *)(intptr_t)ends[0]);
    }
    pthread_attr_t a;
    pthread_attr_init(&a);
    pthread_attr_setstacksize(&a, 16u << 20);
    pthread_create(&t, &a, run, NULL);
    pthread_attr_destroy(&a);
}

static void set_window(JNIEnv *env, jclass c, jobject surface, jint w, jint h, jfloat scale) {
    (void)c;
    ANativeWindow *win = surface ? ANativeWindow_fromSurface(env, surface) : NULL;
    ui_android_window(win, (uint32_t)w, (uint32_t)h, scale);
    if (win) ANativeWindow_release(win);
}

static void event(JNIEnv *env, jclass c, jint kind, jint mods, jint a, jint b) { (void)env; (void)c; ui_android_event((uint32_t)kind, (uint32_t)mods, a, b); }
static void set_front(JNIEnv *env, jclass c, jboolean on) { (void)env; (void)c; atomic_store(&front, on); }
static void set_light(JNIEnv *env, jclass c, jboolean on) { (void)env; (void)c; atomic_store(&light, on); }
static void back(JNIEnv *env, jclass c) { (void)env; (void)c; atomic_fetch_add(&backs, 1); }

JNIEXPORT jint JNI_OnLoad(JavaVM *given, void *reserved) {
    (void)reserved;
    vm = given;
    pthread_key_create(&leaving, detach);
    JNIEnv *env = env_here();
    jclass found = env ? (*env)->FindClass(env, "bot/nako/blood/Phone") : NULL;
    if (!found) return JNI_ERR;
    phone = (*env)->NewGlobalRef(env, found);
    static const JNINativeMethod METHODS[] = {
        { "start", "(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;)V", start }, { "window", "(Landroid/view/Surface;IIF)V", set_window }, { "event", "(IIII)V", event },
        { "light", "(Z)V", set_light }, { "front", "(Z)V", set_front }, { "back", "()V", back },
    };
    return (*env)->RegisterNatives(env, phone, METHODS, sizeof METHODS / sizeof *METHODS) == 0 ? JNI_VERSION_1_6 : JNI_ERR;
}

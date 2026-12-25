// TLS client over the system OpenSSL. Certificate and host checks are always on: nothing here turns them off.
// OpenSSL's own settings file and trust variables (OPENSSL_CONF, SSL_CERT_FILE, SSL_CERT_DIR) are not used.
#include <errno.h>
#include <openssl/err.h>
#include <openssl/ssl.h>
#include <openssl/x509.h>
#include <openssl/x509v3.h>
#include <arpa/inet.h>
#include <netinet/in.h>
#include <poll.h>
#include <pthread.h>
#include <stdint.h>
#include <string.h>
#include <sys/socket.h>
#include <time.h>

enum { T_NO_ROOTS = -7, T_START = -8, T_TEST_CA = -9 };
enum { T_TIMEOUT = -1, T_FAILED = -2, T_UNKNOWN_CA = -3, T_HOST = -4, T_EXPIRED = -5, T_BAD_CERT = -6 };

static SSL_CTX *ctx;       // The system's authorities.
static SSL_CTX *test_ctx;  // Those and the test authority. Only for a peer on this machine.
static int why_not = T_START;
static BIO_METHOD *sock;
static pthread_once_t once = PTHREAD_ONCE_INIT;

// OpenSSL's own socket BIO uses write(), which can kill the process with SIGPIPE.
static int s_write(BIO *b, const char *p, int n) {
    int r = (int)send((int)(intptr_t)BIO_get_data(b), p, (size_t)n, MSG_NOSIGNAL);
    BIO_clear_retry_flags(b);
    if (r < 0 && (errno == EAGAIN || errno == EINTR)) BIO_set_retry_write(b);
    return r;
}
static int s_read(BIO *b, char *p, int n) {
    int r = (int)recv((int)(intptr_t)BIO_get_data(b), p, (size_t)n, 0);
    BIO_clear_retry_flags(b);
    if (r < 0 && (errno == EAGAIN || errno == EINTR)) BIO_set_retry_read(b);
    if (r == 0) BIO_set_flags(b, BIO_FLAGS_IN_EOF);
    return r;
}
static long s_ctrl(BIO *b, int cmd, long n, void *p) {
    (void)n; (void)p;
    if (cmd == BIO_CTRL_EOF) return BIO_test_flags(b, BIO_FLAGS_IN_EOF) != 0;
    return cmd == BIO_CTRL_FLUSH;
}
static int s_new(BIO *b) { BIO_set_init(b, 1); return 1; }

static const char *const ROOTS[] = {
    "/etc/ssl/certs/ca-certificates.crt", "/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem", "/etc/pki/tls/certs/ca-bundle.crt",
    "/etc/ssl/ca-bundle.pem", "/etc/ssl/cert.pem",
};

#ifdef __ANDROID__
#include <dirent.h>
#include <stdio.h>
// Android keeps an authority a file, under names OpenSSL can't look up.
static int android_roots(SSL_CTX *c) {
    static const char *const DIRS[] = { "/apex/com.android.conscrypt/cacerts", "/system/etc/security/cacerts" };
    int n = 0;
    for (size_t i = 0; i < sizeof DIRS / sizeof *DIRS && n == 0; i++) {
        DIR *d = opendir(DIRS[i]);
        if (!d) continue;
        for (struct dirent *e; (e = readdir(d));) {
            char path[512];
            if (e->d_name[0] == '.' || snprintf(path, sizeof path, "%s/%s", DIRS[i], e->d_name) >= (int)sizeof path) continue;
            if (SSL_CTX_load_verify_file(c, path) == 1) n++;
        }
        closedir(d);
    }
    ERR_clear_error();
    return n;
}
#endif

static SSL_CTX *make(void) {
    SSL_CTX *c = SSL_CTX_new(TLS_client_method());
    if (!c) return NULL;
    SSL_CTX_set_verify(c, SSL_VERIFY_PEER, NULL);
    SSL_CTX_set_security_level(c, 2);
    SSL_CTX_set_mode(c, SSL_MODE_ENABLE_PARTIAL_WRITE | SSL_MODE_ACCEPT_MOVING_WRITE_BUFFER);
    if (SSL_CTX_set_min_proto_version(c, TLS1_2_VERSION) == 1) {
#ifdef __ANDROID__
        if (android_roots(c) > 0) return c;
#endif
        for (size_t i = 0; i < sizeof ROOTS / sizeof *ROOTS; i++) if (SSL_CTX_load_verify_file(c, ROOTS[i]) == 1) return c;
        why_not = T_NO_ROOTS;
    }
    SSL_CTX_free(c);
    return NULL;
}

static void setup(void) {
    // Said first, so OpenSSL never reads a settings file.
    if (OPENSSL_init_ssl(OPENSSL_INIT_NO_LOAD_CONFIG, NULL) != 1) return;
    sock = BIO_meth_new(BIO_get_new_index() | BIO_TYPE_SOURCE_SINK, "nosignal socket");
    if (!sock) return;
    BIO_meth_set_write(sock, s_write); BIO_meth_set_read(sock, s_read);
    BIO_meth_set_ctrl(sock, s_ctrl); BIO_meth_set_create(sock, s_new);
    ctx = make();
}

static pthread_mutex_t test_lock = PTHREAD_MUTEX_INITIALIZER;
static SSL_CTX *with_test_ca(const char *path) {
    pthread_mutex_lock(&test_lock);
    if (!test_ctx) {
        SSL_CTX *c = make();
        if (c && SSL_CTX_load_verify_file(c, path) == 1) test_ctx = c; else SSL_CTX_free(c);
    }
    SSL_CTX *got = test_ctx;
    pthread_mutex_unlock(&test_lock);
    return got;
}

// Asks the socket, not the address in the URL, which could be a name that points elsewhere.
static int peer_is_local(int fd) {
    struct sockaddr_storage a; socklen_t n = sizeof a;
    if (getpeername(fd, (struct sockaddr *)&a, &n) != 0) return 0;
    if (a.ss_family == AF_INET) return (ntohl(((struct sockaddr_in *)&a)->sin_addr.s_addr) >> 24) == 127;
    if (a.ss_family != AF_INET6) return 0;
    const struct in6_addr *v6 = &((struct sockaddr_in6 *)&a)->sin6_addr;
    return IN6_IS_ADDR_LOOPBACK(v6) || (IN6_IS_ADDR_V4MAPPED(v6) && v6->s6_addr[12] == 127);
}

static int64_t now_ms(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return (int64_t)t.tv_sec * 1000 + t.tv_nsec / 1000000; }

// Waits for what OpenSSL asked for. 1 to try again, else a negative result.
static int again(SSL *s, int r, int64_t until) {
    int e = SSL_get_error(s, r);
    if (e != SSL_ERROR_WANT_READ && e != SSL_ERROR_WANT_WRITE) return T_FAILED;
    for (;;) {
        int64_t left = until - now_ms();
        if (left < 0) left = 0;
        struct pollfd p = { (int)(intptr_t)BIO_get_data(SSL_get_rbio(s)), e == SSL_ERROR_WANT_READ ? POLLIN : POLLOUT, 0 };
        int n = poll(&p, 1, left > 1000000 ? 1000000 : (int)left);
        if (n > 0) return 1;
        if (n < 0 && errno != EINTR) return T_FAILED;
        if (n == 0 && now_ms() >= until) return T_TIMEOUT;
    }
}

// Returns 1 and puts the session in `out`, or returns a negative reason when the caller keeps `fd`. `fd` must be non-blocking.
// The session has a place of its own because Android marks the top of an address, which makes it look negative.
// `test_ca` names one more authority to trust. It is refused unless the peer is on this machine.
int32_t nako_tls_open(int32_t fd, const uint8_t *host, size_t len, const uint8_t *test_ca, size_t ca_len, uint64_t *out, size_t outs) {
    char name[256];
    pthread_once(&once, setup);
    ERR_clear_error();
    if (!ctx) return why_not;
    if (outs < 1 || len == 0 || len >= sizeof name || memchr(host, 0, len)) return T_START;
    SSL_CTX *use = ctx;
    if (ca_len > 0 && peer_is_local(fd)) {
        char path[1024];
        if (ca_len >= sizeof path || memchr(test_ca, 0, ca_len)) return T_TEST_CA;
        memcpy(path, test_ca, ca_len); path[ca_len] = 0;
        use = with_test_ca(path);
        ERR_clear_error();
        if (!use) return T_TEST_CA;
    }
    memcpy(name, host, len); name[len] = 0;
    if (name[0] == '[' && name[len - 1] == ']') { memmove(name, name + 1, len - 2); name[len - 2] = 0; }
    SSL *s = SSL_new(use);
    BIO *b = s ? BIO_new(sock) : NULL;
    if (!b) { SSL_free(s); return T_START; }
    BIO_set_data(b, (void *)(intptr_t)fd);
    SSL_set_bio(s, b, b);
    unsigned char ip[16];
    X509_VERIFY_PARAM *v = SSL_get0_param(s);
    int ok;
    if (inet_pton(AF_INET, name, ip) == 1 || inet_pton(AF_INET6, name, ip) == 1) ok = X509_VERIFY_PARAM_set1_ip_asc(v, name);
    else {
        SSL_set_hostflags(s, X509_CHECK_FLAG_NO_PARTIAL_WILDCARDS);
        ok = SSL_set1_host(s, name) == 1 && SSL_set_tlsext_host_name(s, name) == 1;
    }
    static const unsigned char h1[] = "\x08http/1.1";
    if (ok != 1 || SSL_set_alpn_protos(s, h1, 9) != 0) { SSL_free(s); return T_START; }
    SSL_set_connect_state(s);
    out[0] = (uint64_t)(uintptr_t)s;
    return 1;
}

int32_t nako_tls_handshake(uint64_t h, int64_t wait_ms) {
    SSL *s = (SSL *)(uintptr_t)h;
    int64_t until = now_ms() + wait_ms;
    for (;;) {
        ERR_clear_error();
        int r = SSL_do_handshake(s);
        if (r == 1) return SSL_get_verify_result(s) == X509_V_OK && SSL_get0_peer_certificate(s) ? 1 : T_BAD_CERT;
        int e = again(s, r, until);
        if (e == 1) continue;
        if (e == T_TIMEOUT) return e;
        switch (SSL_get_verify_result(s)) {
            case X509_V_OK: return T_FAILED;
            case X509_V_ERR_HOSTNAME_MISMATCH: case X509_V_ERR_IP_ADDRESS_MISMATCH: return T_HOST;
            case X509_V_ERR_CERT_HAS_EXPIRED: case X509_V_ERR_CERT_NOT_YET_VALID: return T_EXPIRED;
            case X509_V_ERR_UNABLE_TO_GET_ISSUER_CERT_LOCALLY: case X509_V_ERR_UNABLE_TO_GET_ISSUER_CERT:
            case X509_V_ERR_SELF_SIGNED_CERT_IN_CHAIN: case X509_V_ERR_DEPTH_ZERO_SELF_SIGNED_CERT:
            case X509_V_ERR_UNABLE_TO_VERIFY_LEAF_SIGNATURE: return T_UNKNOWN_CA;
            default: return T_BAD_CERT;
        }
    }
}

// Bytes read, 0 once the peer said goodbye, or a negative result. A cut connection is a failure, not an end.
int64_t nako_tls_read(uint64_t h, uint8_t *p, size_t n, int64_t wait_ms) {
    SSL *s = (SSL *)(uintptr_t)h;
    int64_t until = now_ms() + wait_ms;
    for (;;) {
        ERR_clear_error();
        int r = SSL_read(s, p, n > 1 << 30 ? 1 << 30 : (int)n);
        if (r > 0) return r;
        if (SSL_get_error(s, r) == SSL_ERROR_ZERO_RETURN) return 0;
        int e = again(s, r, until);
        if (e != 1) return e;
    }
}

int64_t nako_tls_write(uint64_t h, const uint8_t *p, size_t n, int64_t wait_ms) {
    SSL *s = (SSL *)(uintptr_t)h;
    int64_t until = now_ms() + wait_ms;
    if (n == 0) return 0;
    for (;;) {
        ERR_clear_error();
        int r = SSL_write(s, p, n > 1 << 30 ? 1 << 30 : (int)n);
        if (r > 0) return r;
        int e = again(s, r, until);
        if (e != 1) return e;
    }
}

// Frees the session, saying goodbye first when `polite`, and hands back its socket for the caller to close.
int32_t nako_tls_free(uint64_t h, int32_t polite) {
    SSL *s = (SSL *)(uintptr_t)h;
    int fd = (int)(intptr_t)BIO_get_data(SSL_get_rbio(s));
    ERR_clear_error();
    if (polite && SSL_is_init_finished(s)) (void)SSL_shutdown(s);
    SSL_free(s);
    return fd;
}

// Whether `key` (Ed25519) made both signatures of a minisign file: `sig` over the BLAKE2b-512 of `data`,
// and `whole` over `sig` and the note that comes with it. 1 when it did.
static int ed25519(const uint8_t *key, const uint8_t *sig, const uint8_t *data, size_t n) {
    EVP_PKEY *k = EVP_PKEY_new_raw_public_key(EVP_PKEY_ED25519, NULL, key, 32);
    EVP_MD_CTX *c = EVP_MD_CTX_new();
    int ok = k && c && EVP_DigestVerifyInit(c, NULL, NULL, NULL, k) == 1 && EVP_DigestVerify(c, sig, 64, data, n) == 1;
    EVP_MD_CTX_free(c);
    EVP_PKEY_free(k);
    return ok;
}

int32_t nako_tls_signed(const uint8_t *data, size_t n, const uint8_t *key, size_t key_n, const uint8_t *sig, size_t sig_n, const uint8_t *whole, size_t whole_n, const uint8_t *note, size_t note_n) {
    uint8_t hash[EVP_MAX_MD_SIZE], both[64 + 4096];
    unsigned hash_n = 0;
    if (key_n != 32 || sig_n != 64 || whole_n != 64 || note_n > 4096) return 0;
    pthread_once(&once, setup);
    int ok = EVP_Digest(data, n, hash, &hash_n, EVP_blake2b512(), NULL) == 1 && hash_n == 64 && ed25519(key, sig, hash, 64);
    memcpy(both, sig, 64);
    if (note_n) memcpy(both + 64, note, note_n);
    ok = ok && ed25519(key, whole, both, 64 + note_n);
    ERR_clear_error();
    return ok;
}

// Signs `data` with an RSA key (PKCS#8 DER) as RSASSA-PKCS1-v1_5 over SHA-256, WebAuthn's RS256. The signature's length, or 0.
int64_t nako_tls_rsa_sign(const uint8_t *der, size_t der_n, const uint8_t *data, size_t n, uint8_t *sig, size_t sig_n) {
    pthread_once(&once, setup);
    const uint8_t *at = der;
    PKCS8_PRIV_KEY_INFO *info = d2i_PKCS8_PRIV_KEY_INFO(NULL, &at, (long)der_n);
    EVP_PKEY *k = info ? EVP_PKCS82PKEY(info) : NULL;
    EVP_MD_CTX *c = EVP_MD_CTX_new();
    EVP_PKEY_CTX *whole = k ? EVP_PKEY_CTX_new(k, NULL) : NULL;
    // A damaged key can still sign, so it is checked first, as Bun does.
    int ok = c && whole && EVP_PKEY_base_id(k) == EVP_PKEY_RSA && (size_t)EVP_PKEY_size(k) <= sig_n && EVP_PKEY_check(whole) == 1
        && EVP_DigestSignInit(c, NULL, EVP_sha256(), NULL, k) == 1 && EVP_DigestSign(c, sig, &sig_n, data, n) == 1;
    EVP_PKEY_CTX_free(whole);
    EVP_MD_CTX_free(c);
    EVP_PKEY_free(k);
    PKCS8_PRIV_KEY_INFO_free(info);
    ERR_clear_error();
    return ok ? (int64_t)sig_n : 0;
}

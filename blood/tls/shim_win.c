// TLS client over Windows' own Schannel, with the same calls and results as shim.c. Every session's certificate is checked
// against Windows' trusted authorities and for its host before a handshake counts as done, and nothing here turns that off.
#define WIN32_LEAN_AND_MEAN
#define SECURITY_WIN32
#define SCHANNEL_USE_BLACKLISTS
#define CERT_CHAIN_PARA_HAS_EXTRA_FIELDS
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <subauth.h>
#include <security.h>
#include <schannel.h>
#include <wincrypt.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include "monocypher.h"
#include "monocypher-ed25519.h"

enum { T_START = -8, T_TEST_CA = -9 };
enum { T_TIMEOUT = -1, T_FAILED = -2, T_UNKNOWN_CA = -3, T_HOST = -4, T_EXPIRED = -5, T_BAD_CERT = -6 };
enum { MOST_WAITING = 1 << 20, MOST_PLAIN = 1 << 15 };

typedef struct {
    int32_t fd;            // Blood's number for the socket, handed back at the end.
    SOCKET sock;
    CredHandle cred;
    CtxtHandle ctx;
    int has_ctx, shaking, ended, only_test;
    int hungry;            // Schannel needs more bytes before it can go on.
    wchar_t name[256];
    int ip_n; uint8_t ip[16];
    SecPkgContext_StreamSizes sizes;
    uint8_t *in; size_t in_n, in_cap;
    uint8_t *out; size_t out_at, out_n;
    size_t owed;           // What the write still being sent will count as taken.
    uint8_t plain[MOST_PLAIN]; size_t plain_at, plain_n;
} Session;

static INIT_ONCE test_once = INIT_ONCE_STATIC_INIT;
static HCERTCHAINENGINE test_engine;  // Trusts only the test authority. Only for a peer on this machine.

static BOOL CALLBACK read_test_ca(PINIT_ONCE once, PVOID path, PVOID *ctx) {
    (void)once; (void)ctx;
    char text[16384]; DWORD n = 0;
    HANDLE f = CreateFileW(path, GENERIC_READ, FILE_SHARE_READ, NULL, OPEN_EXISTING, 0, NULL);
    if (f == INVALID_HANDLE_VALUE) return TRUE;
    BOOL ok = ReadFile(f, text, sizeof text, &n, NULL);
    CloseHandle(f);
    BYTE der[8192]; DWORD der_n = sizeof der;
    if (!ok || !CryptStringToBinaryA(text, n, CRYPT_STRING_BASE64HEADER, der, &der_n, NULL, NULL)) return TRUE;
    HCERTSTORE store = CertOpenStore(CERT_STORE_PROV_MEMORY, 0, 0, 0, NULL);
    if (!store) return TRUE;
    if (CertAddEncodedCertificateToStore(store, X509_ASN_ENCODING, der, der_n, CERT_STORE_ADD_ALWAYS, NULL)) {
        // The size Windows 7 knew, without the flags added later.
        CERT_CHAIN_ENGINE_CONFIG c = { .cbSize = offsetof(CERT_CHAIN_ENGINE_CONFIG, dwExclusiveFlags), .hExclusiveRoot = store };
        if (!CertCreateCertificateChainEngine(&c, &test_engine)) test_engine = NULL;
    }
    CertCloseStore(store, 0);
    return TRUE;
}

// Asks the socket, not the address in the URL, which could be a name that points elsewhere.
static int peer_is_local(SOCKET s) {
    struct sockaddr_storage a; int n = sizeof a;
    if (getpeername(s, (struct sockaddr *)&a, &n) != 0) return 0;
    if (a.ss_family == AF_INET) return (ntohl(((struct sockaddr_in *)&a)->sin_addr.s_addr) >> 24) == 127;
    if (a.ss_family != AF_INET6) return 0;
    const IN6_ADDR *v6 = &((struct sockaddr_in6 *)&a)->sin6_addr;
    return IN6_IS_ADDR_LOOPBACK(v6) || (IN6_IS_ADDR_V4MAPPED(v6) && v6->s6_addr[12] == 127);
}

static int64_t now_ms(void) { return (int64_t)GetTickCount64(); }

// 1 once the socket is ready, else a negative result.
static int wait_for(SOCKET s, short what, int64_t until) {
    int64_t left = until - now_ms();
    WSAPOLLFD p = { s, what, 0 };
    int n = WSAPoll(&p, 1, left < 0 ? 0 : left > 1000000 ? 1000000 : (int)left);
    return n > 0 ? 1 : n == 0 ? T_TIMEOUT : T_FAILED;
}

static int push_out(Session *s, const void *p, size_t n) {
    if (s->out_at == s->out_n) s->out_at = s->out_n = 0;
    uint8_t *more = realloc(s->out, s->out_n + n);
    if (!more) return 0;
    s->out = more;
    memcpy(s->out + s->out_n, p, n);
    s->out_n += n;
    return 1;
}

static int flush_out(Session *s, int64_t until) {
    while (s->out_at < s->out_n) {
        int n = send(s->sock, (char *)s->out + s->out_at, (int)(s->out_n - s->out_at), 0);
        if (n > 0) { s->out_at += (size_t)n; continue; }
        if (n == 0 || WSAGetLastError() != WSAEWOULDBLOCK) return T_FAILED;
        int e = wait_for(s->sock, POLLWRNORM, until);
        if (e != 1) return e;
    }
    return 1;
}

// Takes in more from the network. A cut connection is a failure, not an end.
static int fill_in(Session *s, int64_t until) {
    if (s->in_cap - s->in_n < 4096) {
        size_t cap = s->in_cap ? s->in_cap * 2 : 32768;
        if (cap > MOST_WAITING) return T_FAILED;
        uint8_t *more = realloc(s->in, cap);
        if (!more) return T_FAILED;
        s->in = more; s->in_cap = cap;
    }
    for (;;) {
        int n = recv(s->sock, (char *)s->in + s->in_n, (int)(s->in_cap - s->in_n), 0);
        if (n > 0) { s->in_n += (size_t)n; s->hungry = 0; return 1; }
        if (n == 0 || WSAGetLastError() != WSAEWOULDBLOCK) return T_FAILED;
        int e = wait_for(s->sock, POLLRDNORM, until);
        if (e != 1) return e;
    }
}

static void keep_last(Session *s, size_t n) {
    if (n > s->in_n) n = s->in_n;
    memmove(s->in, s->in + s->in_n - n, n);
    s->in_n = n;
}

static int has_address(PCCERT_CONTEXT cert, const uint8_t *ip, int ip_n) {
    PCERT_EXTENSION ext = CertFindExtension(szOID_SUBJECT_ALT_NAME2, cert->pCertInfo->cExtension, cert->pCertInfo->rgExtension);
    CERT_ALT_NAME_INFO *names = NULL; DWORD size = 0; int found = 0;
    if (!ext || !CryptDecodeObjectEx(X509_ASN_ENCODING, X509_ALTERNATE_NAME, ext->Value.pbData, ext->Value.cbData, CRYPT_DECODE_ALLOC_FLAG, NULL, &names, &size)) return 0;
    for (DWORD i = 0; i < names->cAltEntry; i++) {
        const CERT_ALT_NAME_ENTRY *e = &names->rgAltEntry[i];
        if (e->dwAltNameChoice == CERT_ALT_NAME_IP_ADDRESS && e->IPAddress.cbData == (DWORD)ip_n && memcmp(e->IPAddress.pbData, ip, (size_t)ip_n) == 0) found = 1;
    }
    LocalFree(names);
    return found;
}

// 1 when the server's certificate leads to a trusted authority, is in date, is for a server and is for this host.
static int check_cert(Session *s) {
    PCCERT_CONTEXT cert = NULL; PCCERT_CHAIN_CONTEXT chain = NULL;
    if (QueryContextAttributesW(&s->ctx, SECPKG_ATTR_REMOTE_CERT_CONTEXT, &cert) != SEC_E_OK || !cert) return T_BAD_CERT;
    LPSTR server_use[] = { szOID_PKIX_KP_SERVER_AUTH };
    CERT_CHAIN_PARA para = { .cbSize = sizeof para, .RequestedUsage = { USAGE_MATCH_TYPE_AND, { 1, server_use } }, .dwUrlRetrievalTimeout = 5000 };
    int result = T_BAD_CERT;
    if (CertGetCertificateChain(s->only_test ? test_engine : NULL, cert, NULL, cert->hCertStore, &para, 0, NULL, &chain)) {
        // An address is looked for below, as Windows' own check is for names.
        SSL_EXTRA_CERT_CHAIN_POLICY_PARA extra = { .cbSize = sizeof extra, .dwAuthType = AUTHTYPE_SERVER, .pwszServerName = s->ip_n ? NULL : s->name };
        CERT_CHAIN_POLICY_PARA ask = { .cbSize = sizeof ask, .pvExtraPolicyPara = &extra };
        CERT_CHAIN_POLICY_STATUS said = { .cbSize = sizeof said };
        DWORD bad = chain->TrustStatus.dwErrorStatus;
        if (!CertVerifyCertificateChainPolicy(CERT_CHAIN_POLICY_SSL, chain, &ask, &said)) result = T_BAD_CERT;
        else if (said.dwError == (DWORD)CERT_E_CN_NO_MATCH) result = T_HOST;
        else if (said.dwError == (DWORD)CERT_E_UNTRUSTEDROOT || said.dwError == (DWORD)CERT_E_CHAINING || (bad & (CERT_TRUST_IS_UNTRUSTED_ROOT | CERT_TRUST_IS_PARTIAL_CHAIN))) result = T_UNKNOWN_CA;
        else if (said.dwError == (DWORD)CERT_E_EXPIRED || (bad & CERT_TRUST_IS_NOT_TIME_VALID)) result = T_EXPIRED;
        else if (said.dwError != 0 || bad != 0) result = T_BAD_CERT;
        else result = s->ip_n && !has_address(cert, s->ip, s->ip_n) ? T_HOST : 1;
        CertFreeCertificateChain(chain);
    }
    CertFreeCertificateContext(cert);
    return result;
}

#define ASKS (ISC_REQ_SEQUENCE_DETECT | ISC_REQ_REPLAY_DETECT | ISC_REQ_CONFIDENTIALITY | ISC_REQ_ALLOCATE_MEMORY | ISC_REQ_STREAM | ISC_REQ_MANUAL_CRED_VALIDATION)

// One step of the handshake. 1 when there may be more to do now, else a negative result.
static int step(Session *s) {
    // The list of protocols: its size, what it is for, the size of its names, then "http/1.1" and its length.
    static const struct { uint32_t size, kind; uint16_t names; char text[10]; } H1 = { 4 + 2 + 9, SecApplicationProtocolNegotiationExt_ALPN, 9, "\x08http/1.1" };
    SecBuffer give[2] = { { (ULONG)s->in_n, SECBUFFER_TOKEN, s->in }, { 0, SECBUFFER_EMPTY, NULL } };
    SecBuffer first = { 4 + 4 + 2 + 9, SECBUFFER_APPLICATION_PROTOCOLS, (void *)&H1 };
    SecBuffer get[1] = { { 0, SECBUFFER_TOKEN, NULL } };
    SecBufferDesc given = { SECBUFFER_VERSION, 2, give }, opening = { SECBUFFER_VERSION, 1, &first }, got = { SECBUFFER_VERSION, 1, get };
    DWORD flags = 0;
    SECURITY_STATUS r = InitializeSecurityContextW(&s->cred, s->has_ctx ? &s->ctx : NULL, s->name, ASKS, 0, 0, s->has_ctx ? &given : &opening, 0, &s->ctx, &got, &flags, NULL);
    int opened = !s->has_ctx;
    if (!s->has_ctx && (r == SEC_E_OK || r == SEC_I_CONTINUE_NEEDED)) s->has_ctx = 1;
    int sent = !get[0].pvBuffer || !get[0].cbBuffer || push_out(s, get[0].pvBuffer, get[0].cbBuffer);
    if (get[0].pvBuffer) FreeContextBuffer(get[0].pvBuffer);
    if (r == SEC_E_INCOMPLETE_MESSAGE) { s->hungry = 1; return 1; }
    // The server would like a certificate from us. Asking again goes on without one.
    if (r == SEC_I_INCOMPLETE_CREDENTIALS) return 1;
    if (!sent || (r != SEC_E_OK && r != SEC_I_CONTINUE_NEEDED)) return T_FAILED;
    if (!opened) keep_last(s, give[1].BufferType == SECBUFFER_EXTRA ? give[1].cbBuffer : 0);
    if (r == SEC_I_CONTINUE_NEEDED) { s->hungry = s->in_n == 0; return 1; }
    // Asked for above, but the machine's own settings can bring older versions back.
    SecPkgContext_ConnectionInfo made;
    if (QueryContextAttributesW(&s->ctx, SECPKG_ATTR_CONNECTION_INFO, &made) != SEC_E_OK || !(made.dwProtocol & (SP_PROT_TLS1_2_CLIENT | SP_PROT_TLS1_3_CLIENT))) return T_FAILED;
    int ok = check_cert(s);
    if (ok != 1) return ok;
    if (QueryContextAttributesW(&s->ctx, SECPKG_ATTR_STREAM_SIZES, &s->sizes) != SEC_E_OK) return T_FAILED;
    s->shaking = 0;
    return 1;
}

// Finishes any handshake, and sends what is waiting to go.
static int settle(Session *s, int64_t until) {
    for (;;) {
        int e = flush_out(s, until);
        if (e != 1 || !s->shaking) return e;
        if (s->hungry && (e = fill_in(s, until)) != 1) return e;
        if ((e = step(s)) != 1) return e;
    }
}

static int get_cred(Session *s) {
    TLS_PARAMETERS old = { .grbitDisabledProtocols = ~(DWORD)(SP_PROT_TLS1_2_CLIENT | SP_PROT_TLS1_3_CLIENT) };
    SCH_CREDENTIALS c = { .dwVersion = SCH_CREDENTIALS_VERSION, .cTlsParameters = 1, .pTlsParameters = &old,
        .dwFlags = SCH_CRED_MANUAL_CRED_VALIDATION | SCH_CRED_NO_DEFAULT_CREDS | SCH_USE_STRONG_CRYPTO };
    if (AcquireCredentialsHandleW(NULL, UNISP_NAME_W, SECPKG_CRED_OUTBOUND, NULL, &c, NULL, NULL, &s->cred, NULL) == SEC_E_OK) return 1;
    // Windows before 10 1809 doesn't know the newer form, or TLS 1.3.
    SCHANNEL_CRED o = { .dwVersion = SCHANNEL_CRED_VERSION, .grbitEnabledProtocols = SP_PROT_TLS1_2_CLIENT, .dwFlags = c.dwFlags };
    return AcquireCredentialsHandleW(NULL, UNISP_NAME_W, SECPKG_CRED_OUTBOUND, NULL, &o, NULL, NULL, &s->cred, NULL) == SEC_E_OK;
}

// Fills in a session and returns 1, or returns a negative reason, when the caller keeps `fd`. `sock` is its real socket, which must be non-blocking.
// `test_ca` names the only authority to trust instead. It is refused unless the peer is on this machine.
int32_t nako_tls_open_socket(int32_t fd, uint64_t sock, const uint8_t *host, size_t len, const uint8_t *test_ca, size_t ca_len, uint64_t *session, size_t outs) {
    if (outs < 1 || len == 0 || len >= 256 || memchr(host, 0, len)) return T_START;
    int only_test = ca_len > 0 && peer_is_local((SOCKET)sock);
    if (only_test) {
        wchar_t path[1024];
        int n = ca_len < 1024 && !memchr(test_ca, 0, ca_len) ? MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, (const char *)test_ca, (int)ca_len, path, 1023) : 0;
        if (n <= 0) return T_TEST_CA;
        path[n] = 0;
        InitOnceExecuteOnce(&test_once, read_test_ca, path, NULL);
        if (!test_engine) return T_TEST_CA;
    }
    Session *s = calloc(1, sizeof *s);
    if (!s) return T_START;
    s->fd = fd; s->sock = (SOCKET)sock; s->shaking = 1; s->only_test = only_test;
    if (len > 2 && host[0] == '[' && host[len - 1] == ']') { host++; len -= 2; }
    int n = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, (const char *)host, (int)len, s->name, 255);
    if (n <= 0 || !get_cred(s)) { free(s); return T_START; }
    s->ip_n = InetPtonW(AF_INET, s->name, s->ip) == 1 ? 4 : InetPtonW(AF_INET6, s->name, s->ip) == 1 ? 16 : 0;
    *session = (uint64_t)(uintptr_t)s;
    return 1;
}

int32_t nako_tls_handshake(uint64_t h, int64_t wait_ms) { return settle((Session *)(uintptr_t)h, now_ms() + wait_ms); }

// Bytes read, 0 once the peer said goodbye, or a negative result.
int64_t nako_tls_read(uint64_t h, uint8_t *p, size_t n, int64_t wait_ms) {
    Session *s = (Session *)(uintptr_t)h;
    int64_t until = now_ms() + wait_ms;
    if (n == 0) return 0;
    for (;;) {
        if (s->plain_at < s->plain_n) {
            size_t k = s->plain_n - s->plain_at < n ? s->plain_n - s->plain_at : n;
            memcpy(p, s->plain + s->plain_at, k);
            s->plain_at += k;
            return (int64_t)k;
        }
        if (s->ended) return 0;
        int e = settle(s, until);
        if (e != 1) return e;
        if ((s->hungry || s->in_n == 0) && (e = fill_in(s, until)) != 1) return e;
        SecBuffer b[4] = { { (ULONG)s->in_n, SECBUFFER_DATA, s->in }, { 0, SECBUFFER_EMPTY, NULL }, { 0, SECBUFFER_EMPTY, NULL }, { 0, SECBUFFER_EMPTY, NULL } };
        SecBufferDesc all = { SECBUFFER_VERSION, 4, b };
        int alert = s->in[0] == 21;
        SECURITY_STATUS r = DecryptMessage(&s->ctx, &all, 0, NULL);
        if (r == SEC_E_INCOMPLETE_MESSAGE) { s->hungry = 1; continue; }
        if (r != SEC_E_OK && r != SEC_I_CONTEXT_EXPIRED && r != SEC_I_RENEGOTIATE) return T_FAILED;
        size_t rest = 0;
        s->plain_at = s->plain_n = 0;
        for (int i = 0; i < 4; i++) {
            if (b[i].BufferType == SECBUFFER_DATA && b[i].cbBuffer) {
                if (b[i].cbBuffer > MOST_PLAIN) return T_FAILED;
                memcpy(s->plain, b[i].pvBuffer, b[i].cbBuffer);
                s->plain_n = b[i].cbBuffer;
            } else if (b[i].BufferType == SECBUFFER_EXTRA) rest = b[i].cbBuffer;
        }
        keep_last(s, rest);
        // Wine doesn't name the goodbye. A sealed alert that isn't an error is one.
        if (r == SEC_I_CONTEXT_EXPIRED || (r == SEC_E_OK && alert)) s->ended = 1;
        // More of the handshake, such as new keys. The certificate is checked again after it.
        if (r == SEC_I_RENEGOTIATE) { s->shaking = 1; s->hungry = s->in_n == 0; }
    }
}

int64_t nako_tls_write(uint64_t h, const uint8_t *p, size_t n, int64_t wait_ms) {
    Session *s = (Session *)(uintptr_t)h;
    int64_t until = now_ms() + wait_ms;
    if (n == 0) return 0;
    int e = settle(s, until);
    if (e != 1) return e;
    // A write that ran out of time was sealed already, and is asked for again.
    if (!s->owed) {
        size_t k = n < s->sizes.cbMaximumMessage ? n : s->sizes.cbMaximumMessage, head = s->sizes.cbHeader, tail = s->sizes.cbTrailer;
        uint8_t *whole = malloc(head + k + tail);
        if (!whole) return T_FAILED;
        memcpy(whole + head, p, k);
        SecBuffer b[4] = { { (ULONG)head, SECBUFFER_STREAM_HEADER, whole }, { (ULONG)k, SECBUFFER_DATA, whole + head }, { (ULONG)tail, SECBUFFER_STREAM_TRAILER, whole + head + k }, { 0, SECBUFFER_EMPTY, NULL } };
        SecBufferDesc all = { SECBUFFER_VERSION, 4, b };
        int ok = EncryptMessage(&s->ctx, 0, &all, 0) == SEC_E_OK && push_out(s, whole, (size_t)b[0].cbBuffer + b[1].cbBuffer + b[2].cbBuffer);
        free(whole);
        if (!ok) return T_FAILED;
        s->owed = k;
        if ((e = flush_out(s, until)) != 1) return e;
    }
    size_t took = s->owed;
    s->owed = 0;
    return (int64_t)took;
}

// Frees the session, saying goodbye first when `polite`, and hands back its socket for the caller to close.
int32_t nako_tls_free(uint64_t h, int32_t polite) {
    Session *s = (Session *)(uintptr_t)h;
    int32_t fd = s->fd;
    if (polite && s->has_ctx && !s->shaking && s->out_at == s->out_n) {
        DWORD bye = SCHANNEL_SHUTDOWN, flags = 0;
        SecBuffer b = { sizeof bye, SECBUFFER_TOKEN, &bye }, out = { 0, SECBUFFER_TOKEN, NULL };
        SecBufferDesc say = { SECBUFFER_VERSION, 1, &b }, got = { SECBUFFER_VERSION, 1, &out };
        if (ApplyControlToken(&s->ctx, &say) == SEC_E_OK) {
            (void)InitializeSecurityContextW(&s->cred, &s->ctx, s->name, ASKS, 0, 0, NULL, 0, &s->ctx, &got, &flags, NULL);
            if (out.pvBuffer) { if (out.cbBuffer) (void)send(s->sock, out.pvBuffer, (int)out.cbBuffer, 0); FreeContextBuffer(out.pvBuffer); }
        }
    }
    if (s->has_ctx) DeleteSecurityContext(&s->ctx);
    FreeCredentialsHandle(&s->cred);
    SecureZeroMemory(s->plain, sizeof s->plain);
    free(s->in); free(s->out); free(s);
    return fd;
}

// Whether `key` (Ed25519) made both signatures of a minisign file: `sig` over the BLAKE2b-512 of `data`,
// and `whole` over `sig` and the note that comes with it. 1 when it did.
int32_t nako_tls_signed(const uint8_t *data, size_t n, const uint8_t *key, size_t key_n, const uint8_t *sig, size_t sig_n, const uint8_t *whole, size_t whole_n, const uint8_t *note, size_t note_n) {
    uint8_t hash[64], both[64 + 4096];
    if (key_n != 32 || sig_n != 64 || whole_n != 64 || note_n > 4096) return 0;
    crypto_blake2b(hash, sizeof hash, data, n);
    if (crypto_ed25519_check(sig, key, hash, sizeof hash) != 0) return 0;
    memcpy(both, sig, 64);
    if (note_n) memcpy(both + 64, note, note_n);
    return crypto_ed25519_check(whole, key, both, 64 + note_n) == 0;
}

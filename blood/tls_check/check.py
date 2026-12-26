#!/usr/bin/python3
"""Tests nako_tls against loopback servers with made-up authorities, in a sandbox with no network.

    PATH=~/.blood/bin:$PATH python3 tls_check/check.py            # the package as it is
    PATH=~/.blood/bin:$PATH python3 tls_check/check.py --breaks   # also break each check and expect a failure

Needs openssl, bwrap and cc.
"""
import base64, concurrent.futures, hashlib, http.server, os, pathlib, shutil, socket, ssl, struct, subprocess, sys, tempfile, threading, time

HERE = pathlib.Path(__file__).resolve().parent
ROOT_LIST = os.path.realpath("/etc/ssl/certs/ca-certificates.crt")
LOG = []


# Servers

class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def do_GET(self):
        LOG.append((self.server.server_port, self.path, self.headers.get("Authorization")))
        if self.headers.get("Upgrade", "").lower() == "websocket":
            return self.websocket()
        if self.path == "/quiet":
            return time.sleep(5)
        if self.path in ("/unsized", "/unsized-cut"):
            self.wfile.write(b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\nshort")
            self.close_connection = True
            if self.path == "/unsized":
                self.connection.unwrap()
            return
        to = {"/other": "https://127.0.0.1:9001/landed", "/plain": "http://localhost:9010/landed"}.get(self.path)
        body = b"x" * (3_000_000 if self.path == "/big" else 0 if to else 5)
        self.send_response(302 if to else 200)
        if to:
            self.send_header("Location", to)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def websocket(self):
        key = base64.b64encode(hashlib.sha1((self.headers["Sec-WebSocket-Key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest()).decode()
        self.wfile.write(f"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {key}\r\n\r\n".encode())
        self.close_connection = True

        def read():
            a, b = self.rfile.read(2)
            n = b & 127
            if n == 126: n = struct.unpack(">H", self.rfile.read(2))[0]
            elif n == 127: n = struct.unpack(">Q", self.rfile.read(8))[0]
            mask, data = self.rfile.read(4), self.rfile.read(n)
            pad = (mask * (n // 4 + 1))[:n]
            return a & 15, (int.from_bytes(data, "big") ^ int.from_bytes(pad, "big")).to_bytes(n, "big")

        def send(op, data):
            n = len(data)
            size = bytes([n]) if n < 126 else b"\x7e" + struct.pack(">H", n) if n < 65536 else b"\x7f" + struct.pack(">Q", n)
            self.wfile.write(bytes([128 | op]) + size + data)

        try:
            while True:
                op, data = read()
                if op == 8: return
                if op == 9: send(10, data)
                if op == 1:
                    send(9, b"hi")
                    if read() != (10, b"hi"): return
                    send(1, data)
        except (ValueError, OSError):
            pass

    def log_message(self, *a): pass


class Server(http.server.ThreadingHTTPServer):
    request_queue_size = 128
    def handle_error(self, *a): pass


class Server6(Server):
    address_family = socket.AF_INET6


def serve(port, cert=None, newest=None, kind=Server, host="127.0.0.1"):
    server = kind((host, port), Handler)
    if cert:
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(f"{cert}.crt", f"{cert}.key")
        if newest:
            context.set_ciphers("ALL:@SECLEVEL=0")
            context.minimum_version = ssl.TLSVersion.TLSv1
            context.maximum_version = newest
        server.socket = context.wrap_socket(server.socket, server_side=True, do_handshake_on_connect=False)
    threading.Thread(target=server.serve_forever, daemon=True).start()


# Cases

def inside():
    os.chdir("/w")
    for i, cert in enumerate(["ok", "host", "old", "early", "unknown"]): serve(9001 + i, cert)
    serve(9006, "ok", ssl.TLSVersion.TLSv1_2)
    serve(9007, "ok", ssl.TLSVersion.TLSv1_1)
    serve(9010)
    serve(9011, "ok", kind=Server6, host="::1")
    serve(9012, "host", kind=Server6, host="::1")
    silent = socket.create_server(("127.0.0.1", 9008), backlog=64)  # Accepts and never answers.
    full = socket.create_server(("127.0.0.1", 9009), backlog=0)     # Never finishes connecting.
    fill = [socket.socket() for _ in range(4)]
    for s in fill:
        s.setblocking(False)
        s.connect_ex(("127.0.0.1", 9009))
    time.sleep(0.3)
    failed = []

    def case(name, want, *args, ca="good.crt", env={}):
        try:
            r = subprocess.run(["/app", ca, *args], capture_output=True, text=True, timeout=40, env={**os.environ, **env})
            got = (r.stdout + r.stderr).strip()
        except subprocess.TimeoutExpired:
            got = "HUNG"
        ok = got.startswith(want) if want.startswith("OK") else got.startswith("REFUSED") and want in got
        print(f"{'pass' if ok else 'FAIL'}  {name}: {got[:200]}", flush=True)
        if not ok: failed.append(name)

    host, expired, unknown = "for another host", "expired or is not valid yet", "not from a trusted authority"
    for kind, path in (("https", "/"), ("wss", "/ws")):
        good = "OK 200 5" if kind == "https" else "OK echoed"
        case(f"{kind} by name", good, "get", f"{kind}://localhost:9001{path}")
        case(f"{kind} by address", good, "get", f"{kind}://127.0.0.1:9001{path}")
        case(f"{kind} over IPv6", good, "get", f"{kind}://[::1]:9011{path}")
        case(f"{kind} TLS 1.2", good, "get", f"{kind}://localhost:9006{path}")
        case(f"{kind} wrong host", host, "get", f"{kind}://localhost:9002{path}")
        case(f"{kind} wrong address", host, "get", f"{kind}://127.0.0.1:9002{path}")
        case(f"{kind} wrong IPv6 address", host, "get", f"{kind}://[::1]:9012{path}")
        case(f"{kind} expired", expired, "get", f"{kind}://localhost:9003{path}")
        case(f"{kind} not valid yet", expired, "get", f"{kind}://localhost:9004{path}")
        case(f"{kind} unknown authority", unknown, "get", f"{kind}://localhost:9005{path}")
        case(f"{kind} TLS 1.1", "", "get", f"{kind}://localhost:9007{path}")
        case(f"{kind} to a plain server", "", "get", f"{kind}://localhost:9010{path}")
        case(f"{kind} many at once", "OK 400", "together", f"{kind}://localhost:9001{path}", "50")
        case(f"{kind} stopped while connecting", "OK stopped", "stop", f"{kind}://127.0.0.1:9009{path}")
        case(f"{kind} stopped in the handshake", "OK stopped", "stop", f"{kind}://127.0.0.1:9008{path}")
    case("stopped while reading", "OK stopped", "stop", "https://localhost:9001/quiet")
    case("big body", "OK 200 3000000", "get", "https://localhost:9001/big")
    case("big bodies at once", "OK 40", "together", "https://localhost:9001/big", "5")
    case("ends with a goodbye", "OK 200 5", "get", "https://localhost:9001/unsized")
    case("cut without a goodbye", "", "get", "https://localhost:9001/unsized-cut")

    LOG.clear()
    case("redirect to another host", "OK 302", "get", "https://localhost:9001/other")
    case("redirect to http", "OK 302", "get", "https://localhost:9001/plain")
    if any(path == "/landed" for _, path, _ in LOG): failed.append("a redirect was followed"); print("FAIL  a redirect was followed")

    case("http refused", "http is not allowed", "get", "http://localhost:9010/")
    case("no test authority", unknown, "get", "https://localhost:9001/", ca="")
    case("test authority missing", "test authority could not be read", "get", "https://localhost:9001/", ca="missing.crt")
    # A stand-in for getpeername says the server is 10.9.9.1.
    case("test authority away from this machine", unknown, "get", "https://localhost:9001/", env={"LD_PRELOAD": "/w/away.so"})
    case("SSL_CERT_FILE and SSL_CERT_DIR", unknown, "get", "https://localhost:9005/", env={"SSL_CERT_FILE": "/w/other.crt", "SSL_CERT_DIR": "/w/hashed"})
    case("OPENSSL_CONF", "OK 200 5", "get", "https://localhost:9001/", env={"OPENSSL_CONF": "/w/openssl.cnf"})

    for kind, url in (("https", "https://localhost:9001/"), ("wss", "wss://localhost:9001/ws"), ("refused", "https://localhost:9002/")):
        p = subprocess.Popen(["/app", "good.crt", "many", url, "1500"], stdout=subprocess.PIPE, text=True)

        def size():
            p.stdout.readline()
            time.sleep(0.3)
            kb = next(int(l.split()[1]) for l in open(f"/proc/{p.pid}/status") if l.startswith("VmRSS"))
            return kb, len(os.listdir(f"/proc/{p.pid}/fd"))
        (kb, fds), (kb2, fds2) = size(), size()
        p.wait()
        ok = fds2 <= fds and kb2 - kb < 3000
        print(f"{'pass' if ok else 'FAIL'}  1500 more {kind}: memory {kb} to {kb2} KB, handles {fds} to {fds2}", flush=True)
        if not ok: failed.append(f"leak {kind}")
    return failed


def inside_roots(want):
    """The system's own list: with the made-up authority in it, or empty."""
    os.chdir("/w")
    serve(9001, "ok")
    time.sleep(0.2)
    r = subprocess.run(["/app", "", "get", "https://localhost:9001/"], capture_output=True, text=True)
    ok = want in r.stdout
    print(f"{'pass' if ok else 'FAIL'}  system list: {r.stdout.strip()[:200]}", flush=True)
    return [] if ok else ["system list"]


# Setup

def make_certs(w):
    def run(*a): subprocess.run(["openssl", *a], cwd=w, check=True, capture_output=True)
    ec = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes"]
    day = lambda n: time.strftime("%Y%m%d000000Z", time.gmtime(time.time() + n * 86400))
    for ca in ("good", "other"):
        run("req", "-x509", *ec, "-keyout", f"{ca}.key", "-out", f"{ca}.crt", "-days", "2", "-subj", f"/CN=made-up {ca}",
            "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign")
    here = "DNS:localhost,IP:127.0.0.1,IP:::1"
    for name, ca, san, start, end in (("ok", "good", here, -1, 3), ("host", "good", "DNS:elsewhere.test,IP:127.0.0.9", -1, 3),
                                      ("old", "good", here, -9, -1), ("early", "good", here, 3, 8), ("unknown", "other", here, -1, 3)):
        (w / "ext").write_text(f"subjectAltName={san}\nbasicConstraints=CA:FALSE\nkeyUsage=digitalSignature\nextendedKeyUsage=serverAuth\n")
        run("req", *ec, "-keyout", f"{name}.key", "-out", "csr", "-subj", f"/CN={name}")
        run("x509", "-req", "-in", "csr", "-CA", f"{ca}.crt", "-CAkey", f"{ca}.key", "-CAcreateserial",
            "-not_before", day(start), "-not_after", day(end), "-extfile", "ext", "-out", f"{name}.crt")
    (w / "hashed").mkdir()
    shutil.copy(w / "other.crt", w / "hashed")
    subprocess.run(["openssl", "rehash", "hashed"], cwd=w, check=True)
    (w / "openssl.cnf").write_text("openssl_conf=a\n[a]\nssl_conf=b\n[b]\nsystem_default=c\n[c]\nMaxProtocol=TLSv1.1\n")
    (w / "away.c").write_text("#include <arpa/inet.h>\n#include <string.h>\nint getpeername(int fd, struct sockaddr *a, socklen_t *n) { (void)fd; struct sockaddr_in p = { .sin_family = AF_INET };"
                              " inet_pton(AF_INET, \"10.9.9.1\", &p.sin_addr); memcpy(a, &p, sizeof p); *n = sizeof p; return 0; }\n")
    subprocess.run(["cc", "-shared", "-fPIC", "-o", "away.so", "away.c"], cwd=w, check=True)
    (w / "empty").write_text("")
    shutil.copy(__file__, w / "check.py")


def sandbox(w, app, roots, *args):
    command = ["bwrap", "--die-with-parent", "--unshare-all", "--ro-bind", "/usr", "/usr", "--ro-bind", "/etc", "/etc",
               "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64", "--symlink", "usr/bin", "/bin", "--proc", "/proc", "--dev", "/dev",
               "--tmpfs", "/tmp", "--bind", str(w), "/w", "--ro-bind", str(app), "/app", *(["--ro-bind", str(w / roots), ROOT_LIST] if roots else []),
               "--clearenv", "--setenv", "PATH", "/usr/bin:/bin", "/usr/bin/python3", "-W", "ignore", "/w/check.py", *args]
    r = subprocess.run(command, capture_output=True, text=True)
    return r.returncode, r.stdout + r.stderr


def build(w, name, edits=()):
    """Builds a copy of the workspace, after making `edits` to nako_tls."""
    at = w / f"src-{name}"
    shutil.copytree(HERE.parent, at, ignore=shutil.ignore_patterns("store-main", ".blood", "dist"))
    for file, old, new in edits:
        path = at / "tls" / file
        if path.read_text().count(old) != 1: sys.exit(f"{name}: {file} has no single {old!r}")
        path.write_text(path.read_text().replace(old, new))
    app = w / f"app-{name}"
    r = subprocess.run(["blood", "build", "tls_check", "-o", str(app)], cwd=at, capture_output=True, text=True)
    if r.returncode: sys.exit(f"{name} did not build\n{r.stdout}{r.stderr}")
    return app


# What each break should make fail.
BREAKS = {
    "host not checked": (["https wrong host", "wss wrong host"], [("openssl.blood", "Native.check_host(h, name) == 1 && ", "")]),
    "address not checked": (["https wrong address", "wss wrong IPv6 address"], [("openssl.blood", "Native.check_ip(Native.params(h), name) == 1", "true")]),
    "authority not checked": (["https unknown authority", "wss unknown authority"], [
        ("openssl.blood", "SSL_VERIFY_PEER: i32 = 1", "SSL_VERIFY_PEER: i32 = 0"), ("socket.blood", "Native.verified(h) == 0 && ", "")]),
    "old TLS allowed": (["https TLS 1.1", "wss TLS 1.1"], [("openssl.blood", "TLS1_2_VERSION: i64 = 0x303", "TLS1_2_VERSION: i64 = 0x301"), ("openssl.blood", "Native.security(ctx, 2)", "Native.security(ctx, 0)")]),
    "test authority anywhere": (["test authority away from this machine"], [("openssl.blood", " && local_socket(fd.to_u64())", "")]),
    "trust variables used": (["SSL_CERT_FILE and SSL_CERT_DIR"], [
        ("native.blood", "priv fn trust(", 'priv fn defaults(ctx: u64) -> i32 = "SSL_CTX_set_default_verify_paths";\n    priv fn trust('),
        ("openssl.blood", "Native.security(ctx, 2)", "let _ = Native.defaults(ctx); Native.security(ctx, 2)")]),
    "settings file used": (["OPENSSL_CONF"], [("openssl.blood", "Native.init(OPENSSL_INIT_NO_LOAD_CONFIG, 0)", "Native.init(0x40, 0)")]),
    "cut taken for an end": (["cut without a goodbye"], [("socket.blood", "error == ZERO_RETURN", "error != WANT_READ")]),
    "stop ignored": (["https stopped in the handshake", "stopped while reading"], [("tls.blood", "if std.tasks.scope_cancelled() {", "if false {")]),
    "session not freed": (["leak https", "leak wss"], [("socket.blood", "Native.free(h)", "")]),
}


def main():
    if sys.argv[1:2] == ["--inside"]:
        failed = inside_roots(sys.argv[2]) if len(sys.argv) > 2 else inside()
        print("failed:", "; ".join(failed))
        return 1 if failed else 0
    with tempfile.TemporaryDirectory(prefix="nako-tls-") as d:
        w = pathlib.Path(d)
        make_certs(w)
        app = build(w, "real")
        bad = 0
        for roots, *args in ((None, ), ("good.crt", "OK 200 5"), ("empty", "no list of trusted certificate authorities")):
            code, out = sandbox(w, app, roots, "--inside", *args)
            print(out, end="")
            bad |= code
        if bad or "--breaks" not in sys.argv: return bad

        def broken(name):
            want, edits = BREAKS[name]
            code, out = sandbox(w, build(w, name.replace(" ", "-"), edits), None, "--inside")
            failed = [line for line in out.splitlines() if line.startswith("failed: ")]
            if not failed: return False, f"{name}: the tests did not finish\n{out[-600:]}"
            failed = failed[-1].removeprefix("failed: ").split("; ")
            return code == 1 and set(want) <= set(failed), f"{name}: {', '.join(failed)}"

        with concurrent.futures.ThreadPoolExecutor(4) as pool:
            for caught, text in pool.map(broken, BREAKS):
                print(f"{'caught' if caught else 'MISSED'}  {text}", flush=True)
                bad |= not caught
        return bad


if __name__ == "__main__":
    sys.exit(main())

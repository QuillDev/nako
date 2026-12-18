"""Loopback proxy in the guest. No real credentials here, even for gh and git."""
import http.client
import os
import select
import shutil
import socket
import socketserver
import ssl
import subprocess
from http.server import BaseHTTPRequestHandler
from pathlib import Path


class Proxy(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_CONNECT(self):
        host, _, port = self.path.rpartition(':')
        if port != '443' or not host:
            return self.send_error(403)
        if host.lower() in ('api.github.com', 'github.com'):
            self.send_response_only(200)
            self.end_headers()
            with tls.wrap_socket(self.connection, server_side=True) as stream:
                GitHub(stream, self.client_address, self.server)
                stream.settimeout(2)
                stream.unwrap()
            return
        with socket.socket(socket.AF_UNIX) as remote:
            remote.connect('/egress/https')
            remote.sendall(host.encode('ascii') + b'\n')
            if remote.recv(2, socket.MSG_WAITALL) != b'OK':
                return self.send_error(403)
            self.send_response_only(200)
            self.end_headers()
            pair = {remote: self.connection, self.connection: remote}
            while True:
                for source in select.select(list(pair), [], [])[0]:
                    data = source.recv(65536)
                    if not data:
                        return
                    pair[source].sendall(data)


class GitHub(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def forward(self):
        size = int(self.headers.get('Content-Length', 0))
        if not 0 <= size <= 2 << 20 or self.headers.get('Transfer-Encoding'):
            return self.send_error(413)
        headers = {key: self.headers[key] for key in ('Host', 'Accept', 'Git-Protocol') if key in self.headers}
        upstream = http.client.HTTPConnection('localhost')
        with socket.socket(socket.AF_UNIX) as upstream.sock:
            upstream.sock.connect('/egress/github')
            upstream.request(self.command, self.path, self.rfile.read(size), headers)
            with upstream.getresponse() as response:
                self.send_response_only(response.status)
                for key in ('Content-Type', 'Link'):
                    if key in response.headers:
                        self.send_header(key, response.headers[key])
                self.end_headers()
                shutil.copyfileobj(response, self.wfile)

    do_GET = do_POST = forward


def start():
    global tls
    # Trust only in this guest. The private key never authenticates to the host or GitHub.
    subprocess.run(['openssl', 'req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256',
                    '-nodes', '-x509', '-keyout', '/tmp/key', '-out', '/tmp/local.crt',
                    '-subj', '/CN=workspace', '-config', '/dev/null', '-addext',
                    'subjectAltName=DNS:github.com,DNS:api.github.com'], check=True, stderr=subprocess.DEVNULL)
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.load_cert_chain('/tmp/local.crt', '/tmp/key')
    os.unlink('/tmp/key')
    Path('/tmp/ca.crt').write_bytes(Path('/etc/ssl/certs/ca-certificates.crt').read_bytes() + Path('/tmp/local.crt').read_bytes())
    server = socketserver.ThreadingTCPServer(('127.0.0.1', 8181), Proxy)
    if not os.fork():
        with open("/dev/null", "r+b") as null:
            for fd in (0, 1, 2):
                os.dup2(null.fileno(), fd)
        server.serve_forever()
        os._exit(0)
    server.server_close()
    proxy = 'http://127.0.0.1:8181'
    os.environ.update(HTTPS_PROXY=proxy, https_proxy=proxy, NO_PROXY='localhost,127.0.0.1,::1',
                      SSL_CERT_FILE='/tmp/ca.crt', GIT_SSL_CAINFO='/tmp/ca.crt', CURL_CA_BUNDLE='/tmp/ca.crt',
                      NODE_EXTRA_CA_CERTS='/tmp/ca.crt', GH_TOKEN='workspace', GH_PROMPT_DISABLED='1',
                      GH_NO_UPDATE_NOTIFIER='1', GH_TELEMETRY='0', GIT_TERMINAL_PROMPT='0')

import AuthenticationServices
import Darwin
import Foundation
import Security
import UIKit

/// Authenticated localhost TCP bridge that presents an in-app `ASWebAuthenticationSession`
/// for Portal PKCE sign-in and returns the `nako://callback?...` URL back to Rust.
final class IosAuthBridge: NSObject, ASWebAuthenticationPresentationContextProviding {
    static let callbackScheme = "nako"

    let port: UInt16
    let token: String

    private let tokenBytes: [UInt8]
    private let listenFd: Int32
    private let lock = NSLock()
    private var closed = false
    private weak var anchorWindow: UIWindow?
    private var activeSession: ASWebAuthenticationSession?

    static func start() -> IosAuthBridge? {
        let fd = Darwin.socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { return nil }

        var one: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &one, socklen_t(MemoryLayout<Int32>.size))

        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = 0
        addr.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))

        let bound = withUnsafePointer(to: &addr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                Darwin.bind(fd, sa, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        guard bound == 0, Darwin.listen(fd, 4) == 0 else {
            Darwin.close(fd)
            return nil
        }

        var actual = sockaddr_in()
        var actualLen = socklen_t(MemoryLayout<sockaddr_in>.size)
        let gotName = withUnsafeMutablePointer(to: &actual) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                Darwin.getsockname(fd, sa, &actualLen)
            }
        }
        guard gotName == 0 else {
            Darwin.close(fd)
            return nil
        }

        return IosAuthBridge(
            listenFd: fd,
            port: UInt16(bigEndian: actual.sin_port),
            token: Self.generateToken()
        )
    }

    private init(listenFd: Int32, port: UInt16, token: String) {
        self.listenFd = listenFd
        self.port = port
        self.token = token
        self.tokenBytes = Array(token.utf8)
        super.init()

        let thread = Thread { [weak self] in
            self?.acceptLoop()
        }
        thread.name = "nako-ios-auth-accept"
        thread.start()
    }

    func setAnchorWindow(_ window: UIWindow?) {
        lock.lock()
        anchorWindow = window
        lock.unlock()
    }

    func close() {
        lock.lock()
        if closed {
            lock.unlock()
            return
        }
        closed = true
        let session = activeSession
        activeSession = nil
        lock.unlock()

        Darwin.shutdown(listenFd, SHUT_RDWR)
        Darwin.close(listenFd)
        if let session {
            DispatchQueue.main.async {
                session.cancel()
            }
        }
    }

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        lock.lock()
        let window = anchorWindow
        lock.unlock()
        if let window {
            return window
        }
        for scene in UIApplication.shared.connectedScenes {
            if let ws = scene as? UIWindowScene,
               let key = ws.windows.first(where: { $0.isKeyWindow }) ?? ws.windows.first {
                return key
            }
        }
        return ASPresentationAnchor()
    }

    private func acceptLoop() {
        while true {
            lock.lock()
            let isClosed = closed
            lock.unlock()
            if isClosed { break }

            let clientFd = Darwin.accept(listenFd, nil, nil)
            if clientFd < 0 {
                if errno == EINTR { continue }
                break
            }
            let thread = Thread { [weak self] in
                self?.handleClient(clientFd)
            }
            thread.name = "nako-ios-auth-client"
            thread.start()
        }
    }

    private func handleClient(_ fd: Int32) {
        var noSigPipe: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &noSigPipe, socklen_t(MemoryLayout<Int32>.size))

        defer {
            Darwin.close(fd)
        }

        guard let authLine = Self.readLineBounded(fd: fd, maxBytes: 256),
              Self.constantTimeEquals(Array(authLine.utf8), tokenBytes) else {
            return
        }
        guard let urlLine = Self.readLineBounded(fd: fd, maxBytes: 4096),
              let url = URL(string: urlLine),
              let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https" else {
            Self.writeLine(fd: fd, "ERR Invalid sign-in URL")
            return
        }

        let done = DispatchSemaphore(value: 0)
        let stateLock = NSLock()
        var responseLine = "CANCEL"
        var finished = false
        var sessionRef: ASWebAuthenticationSession?

        DispatchQueue.main.async { [weak self] in
            guard let self else {
                done.signal()
                return
            }
            let session = ASWebAuthenticationSession(
                url: url,
                callbackURLScheme: Self.callbackScheme
            ) { callbackURL, error in
                let line: String
                if let callbackURL {
                    line = "OK \(callbackURL.absoluteString)"
                } else if let nsErr = error as NSError?,
                          nsErr.domain == ASWebAuthenticationSessionErrorDomain,
                          nsErr.code == ASWebAuthenticationSessionError.canceledLogin.rawValue {
                    line = "CANCEL"
                } else {
                    let msg = error?.localizedDescription ?? "Sign-in failed"
                    line = "ERR \(msg.replacingOccurrences(of: "\n", with: " "))"
                }
                stateLock.lock()
                if !finished {
                    finished = true
                    responseLine = line
                }
                stateLock.unlock()
                self.clearActiveSession(matching: sessionRef)
                done.signal()
            }
            session.presentationContextProvider = self
            session.prefersEphemeralWebBrowserSession = false

            stateLock.lock()
            let alreadyDone = finished
            if !alreadyDone {
                sessionRef = session
            }
            stateLock.unlock()

            if alreadyDone {
                return
            }

            self.replaceActiveSession(with: session)
            if !session.start() {
                stateLock.lock()
                if !finished {
                    finished = true
                    responseLine = "ERR Could not start iOS authentication session"
                }
                stateLock.unlock()
                self.clearActiveSession(matching: session)
                done.signal()
            }
        }

        // Watch for peer disconnect (in-app cancel or loopback fallback completion on older servers)
        // so the ASWebAuthenticationSession sheet dismisses immediately.
        let watcher = Thread {
            var pfd = pollfd(fd: fd, events: Int16(POLLIN | POLLHUP), revents: 0)
            while true {
                stateLock.lock()
                let isDone = finished
                stateLock.unlock()
                if isDone { break }

                let rc = Darwin.poll(&pfd, 1, 150)
                if rc > 0 {
                    var byte: UInt8 = 0
                    let n = Darwin.recv(fd, &byte, 1, MSG_PEEK)
                    if n <= 0 {
                        stateLock.lock()
                        let sessionToCancel = sessionRef
                        if !finished {
                            finished = true
                            responseLine = "CANCEL"
                        }
                        stateLock.unlock()
                        if let sessionToCancel {
                            DispatchQueue.main.async {
                                sessionToCancel.cancel()
                            }
                        }
                        done.signal()
                        break
                    } else {
                        _ = Darwin.recv(fd, &byte, 1, 0)
                    }
                } else if rc < 0 && errno != EINTR {
                    break
                }
            }
        }
        watcher.name = "nako-ios-auth-watch"
        watcher.start()

        done.wait()
        stateLock.lock()
        let finalLine = responseLine
        finished = true
        stateLock.unlock()

        Self.writeLine(fd: fd, finalLine)
    }

    private func replaceActiveSession(with session: ASWebAuthenticationSession) {
        lock.lock()
        let prev = activeSession
        activeSession = session
        lock.unlock()
        prev?.cancel()
    }

    private func clearActiveSession(matching session: ASWebAuthenticationSession?) {
        guard let session else { return }
        lock.lock()
        if activeSession === session {
            activeSession = nil
        }
        lock.unlock()
    }

    private static func generateToken() -> String {
        var bytes = [UInt8](repeating: 0, count: 32)
        _ = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
        return bytes.map { String(format: "%02x", $0) }.joined()
    }

    private static func constantTimeEquals(_ a: [UInt8], _ b: [UInt8]) -> Bool {
        guard a.count == b.count else { return false }
        var diff: UInt8 = 0
        for i in 0..<a.count {
            diff |= a[i] ^ b[i]
        }
        return diff == 0
    }

    private static func readLineBounded(fd: Int32, maxBytes: Int) -> String? {
        var buf: [UInt8] = []
        buf.reserveCapacity(min(maxBytes, 256))
        var byte: UInt8 = 0
        while buf.count < maxBytes {
            let n = Darwin.read(fd, &byte, 1)
            if n == 0 {
                return buf.isEmpty ? nil : String(bytes: buf, encoding: .utf8)
            }
            if n < 0 {
                if errno == EINTR { continue }
                return nil
            }
            if byte == 0x0A { // '\n'
                if buf.last == 0x0D { // '\r'
                    buf.removeLast()
                }
                return String(bytes: buf, encoding: .utf8)
            }
            buf.append(byte)
        }
        return nil
    }

    private static func writeLine(fd: Int32, _ line: String) {
        let data = Array((line + "\n").utf8)
        var sent = 0
        while sent < data.count {
            let n = data.withUnsafeBytes { raw in
                Darwin.write(fd, raw.baseAddress!.advanced(by: sent), data.count - sent)
            }
            if n <= 0 {
                if n < 0 && errno == EINTR { continue }
                break
            }
            sent += n
        }
    }
}

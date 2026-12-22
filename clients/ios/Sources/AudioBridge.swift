import AVFoundation
import Darwin
import Foundation
import Security

/// Authenticated localhost TCP bridge that requests iOS microphone permission and streams
/// 16 kHz mono signed-16-bit PCM audio from `AVAudioEngine` to the Rust dictation recorder.
/// Wire protocol matches `AndroidAudioBridge` in `clients/android/src/bot/nako/rune/NakoActivity.kt`.
final class IosAudioBridge {
    private static let sampleRate: Double = 16_000.0

    let port: UInt16
    let token: String

    private let tokenBytes: [UInt8]
    private let listenFd: Int32
    private let stateLock = NSLock()
    private let recordingLock = NSLock()
    private var closed = false
    private var activeStopFlag: AtomicFlag?

    init?() {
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

        let token = Self.generateToken()
        self.listenFd = fd
        self.port = UInt16(bigEndian: actual.sin_port)
        self.token = token
        self.tokenBytes = Array(token.utf8)

        let thread = Thread { [weak self] in
            self?.acceptLoop()
        }
        thread.name = "nako-ios-audio-accept"
        thread.start()
    }

    func close() {
        stateLock.lock()
        if closed {
            stateLock.unlock()
            return
        }
        closed = true
        let stop = activeStopFlag
        stateLock.unlock()

        stop?.set()
        Darwin.shutdown(listenFd, SHUT_RDWR)
        Darwin.close(listenFd)
    }

    private func isClosed() -> Bool {
        stateLock.lock()
        let value = closed
        stateLock.unlock()
        return value
    }

    private func acceptLoop() {
        while !isClosed() {
            let clientFd = Darwin.accept(listenFd, nil, nil)
            if clientFd < 0 {
                if errno == EINTR { continue }
                break
            }
            let thread = Thread { [weak self] in
                self?.handleClient(clientFd)
            }
            thread.name = "nako-ios-audio-client"
            thread.start()
        }
    }

    private func handleClient(_ fd: Int32) {
        var noSigPipe: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &noSigPipe, socklen_t(MemoryLayout<Int32>.size))
        defer { Darwin.close(fd) }

        guard let authLine = Self.readLineBounded(fd: fd, maxBytes: 256),
              Self.constantTimeEquals(Array(authLine.utf8), tokenBytes) else {
            return
        }

        guard ensureMicrophonePermission() else {
            Self.writeLine(fd: fd, "ERR Microphone permission was denied")
            return
        }

        // Nudge any previous capture to release the audio session.
        stateLock.lock()
        activeStopFlag?.set()
        stateLock.unlock()

        recordingLock.lock()
        defer { recordingLock.unlock() }

        if isClosed() { return }

        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(
                .playAndRecord,
                mode: .measurement,
                options: [.defaultToSpeaker, .allowBluetooth]
            )
            try session.setActive(true)
        } catch {
            Self.writeLine(fd: fd, "ERR Could not activate audio session: \(error.localizedDescription)")
            return
        }

        let engine = AVAudioEngine()
        let inputNode = engine.inputNode
        let hwFormat = inputNode.outputFormat(forBus: 0)
        guard hwFormat.sampleRate > 0, hwFormat.channelCount > 0,
              let targetFormat = AVAudioFormat(
                commonFormat: .pcmFormatInt16,
                sampleRate: Self.sampleRate,
                channels: 1,
                interleaved: true
              ),
              let converter = AVAudioConverter(from: hwFormat, to: targetFormat) else {
            try? session.setActive(false, options: .notifyOthersOnDeactivation)
            Self.writeLine(fd: fd, "ERR Microphone audio format is not supported on this device")
            return
        }

        let stopFlag = AtomicFlag()
        let done = DispatchSemaphore(value: 0)
        let writeQueue = DispatchQueue(label: "nako.ios.audio.write")

        stateLock.lock()
        activeStopFlag = stopFlag
        stateLock.unlock()

        let tapBufferFrames = AVAudioFrameCount(max(512, Int(hwFormat.sampleRate * 0.05)))
        inputNode.installTap(onBus: 0, bufferSize: tapBufferFrames, format: hwFormat) { buffer, _ in
            if stopFlag.isSet() { return }
            let ratio = Self.sampleRate / hwFormat.sampleRate
            let outCapacity = AVAudioFrameCount(max(1, ceil(Double(buffer.frameLength) * ratio) + 16))
            guard let outBuf = AVAudioPCMBuffer(pcmFormat: targetFormat, frameCapacity: outCapacity) else {
                return
            }

            var consumed = false
            var convError: NSError?
            let status = converter.convert(to: outBuf, error: &convError) { _, outStatus in
                if consumed {
                    outStatus.pointee = .noDataNow
                    return nil
                }
                consumed = true
                outStatus.pointee = .haveData
                return buffer
            }
            guard status != .error, convError == nil,
                  let ch = outBuf.int16ChannelData, outBuf.frameLength > 0 else {
                return
            }
            let byteCount = Int(outBuf.frameLength) * MemoryLayout<Int16>.size
            let payload = Data(bytes: ch[0], count: byteCount)
            writeQueue.async {
                if stopFlag.isSet() { return }
                if !Self.writeAll(fd: fd, data: payload) {
                    stopFlag.set()
                    done.signal()
                }
            }
        }

        do {
            engine.prepare()
            try engine.start()
        } catch {
            inputNode.removeTap(onBus: 0)
            try? session.setActive(false, options: .notifyOthersOnDeactivation)
            Self.writeLine(fd: fd, "ERR Could not start microphone: \(error.localizedDescription)")
            return
        }

        Self.writeLine(fd: fd, "OK")

        // Watch for STOP line or client disconnect.
        let watcher = Thread {
            _ = Self.readLineBounded(fd: fd, maxBytes: 64)
            stopFlag.set()
            done.signal()
        }
        watcher.name = "nako-ios-audio-stop"
        watcher.start()

        done.wait()

        stopFlag.set()
        inputNode.removeTap(onBus: 0)
        engine.stop()
        writeQueue.sync {}
        try? session.setActive(false, options: .notifyOthersOnDeactivation)

        stateLock.lock()
        if activeStopFlag === stopFlag {
            activeStopFlag = nil
        }
        stateLock.unlock()
    }

    private func ensureMicrophonePermission() -> Bool {
        let session = AVAudioSession.sharedInstance()
        switch session.recordPermission {
        case .granted:
            return true
        case .denied:
            return false
        case .undetermined:
            let sem = DispatchSemaphore(value: 0)
            var allowed = false
            session.requestRecordPermission { granted in
                allowed = granted
                sem.signal()
            }
            _ = sem.wait(timeout: .now() + .seconds(120))
            return allowed
        @unknown default:
            return false
        }
    }

    private final class AtomicFlag {
        private let lock = NSLock()
        private var flag = false

        func set() {
            lock.lock()
            flag = true
            lock.unlock()
        }

        func isSet() -> Bool {
            lock.lock()
            let v = flag
            lock.unlock()
            return v
        }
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
        buf.reserveCapacity(min(maxBytes, 64))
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
            if byte == 0x0A {
                if buf.last == 0x0D {
                    buf.removeLast()
                }
                return String(bytes: buf, encoding: .utf8)
            }
            buf.append(byte)
        }
        return nil
    }

    private static func writeLine(fd: Int32, _ line: String) {
        _ = writeAll(fd: fd, data: Data((line + "\n").utf8))
    }

    private static func writeAll(fd: Int32, data: Data) -> Bool {
        var sent = 0
        let total = data.count
        return data.withUnsafeBytes { raw in
            guard let base = raw.baseAddress else { return true }
            while sent < total {
                let n = Darwin.write(fd, base.advanced(by: sent), total - sent)
                if n <= 0 {
                    if n < 0 && errno == EINTR { continue }
                    return false
                }
                sent += n
            }
            return true
        }
    }
}

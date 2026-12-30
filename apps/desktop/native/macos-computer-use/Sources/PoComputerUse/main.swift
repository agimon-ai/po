import AppKit
import ApplicationServices
import AVFoundation
import CoreAudio
import CoreGraphics
import PoComputerUseCore
import Foundation
import ScreenCaptureKit

func emit(_ result: Any) {
    let data = try! JSONEncoder().encode(["ok": JSONValue(value: true), "result": JSONValue(value: result)])
    print(String(decoding: data, as: UTF8.self))
    fflush(stdout)
}

func fail(_ error: Error) -> Never {
    let message = (error as? LocalizedError)?.errorDescription ?? String(describing: error)
    var body: [String: JSONValue] = ["ok": JSONValue(value: false), "error": JSONValue(value: message)]
    if let code = (error as? ProtocolError)?.code { body["code"] = JSONValue(value: code) }
    let data = try! JSONEncoder().encode(body)
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data("\n".utf8))
    exit(1)
}

func input<T: Decodable>(_ type: T.Type) throws -> T {
    try JSONDecoder().decode(type, from: FileHandle.standardInput.readDataToEndOfFile())
}

/// SCShareableContent exposes a read-only snapshot, never mutated after the callback.
struct CaptureContent: @unchecked Sendable { let value: SCShareableContent }

/// The window, or the main display, that a grant's screenshots and recording show.
func captureFilter(_ scope: ControlScope) async throws -> (filter: SCContentFilter, frame: CGRect) {
    let captured: CaptureContent = try await awaitCaptureCallback("ScreenCaptureKit content discovery") { complete in
        SCShareableContent.getExcludingDesktopWindows(scope != .desktop, onScreenWindowsOnly: true) { content, error in
            complete(content.map { CaptureContent(value: $0) }, error)
        }
    }
    let content = captured.value
    switch scope {
    case .window(let target):
        guard let window = content.windows.first(where: {
            String($0.windowID) == target.windowId && $0.owningApplication?.processID == target.processId
        }) else { throw gone }
        return (SCContentFilter(desktopIndependentWindow: window), window.frame)
    case .display: throw ProtocolError.invalid("Pinned displays require a session.")
    case .desktop:
        guard let display = content.displays.first(where: { $0.displayID == CGMainDisplayID() }) else {
            throw ProtocolError.invalid("The main display is not available for capture.")
        }
        return (SCContentFilter(display: display, excludingWindows: []), display.frame)
    }
}

func screenshot(scope: ControlScope) async throws -> String {
    let (filter, frame) = try await captureFilter(scope)
    let configuration = SCStreamConfiguration()
    let scale = min(1, 1440 / max(frame.width, 1), 900 / max(frame.height, 1))
    configuration.width = max(1, Int(frame.width * scale))
    configuration.height = max(1, Int(frame.height * scale))
    configuration.showsCursor = true
    let image: CGImage = try await awaitCaptureCallback("ScreenCaptureKit screenshot") { complete in
        SCScreenshotManager.captureImage(contentFilter: filter, configuration: configuration) { complete($0, $1) }
    }
    guard let data = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]), data.count <= 6 * 1024 * 1024 else {
        throw ProtocolError.invalid("The authorized screenshot exceeds the response limit.")
    }
    return data.base64EncodedString()
}

func observation(activation: ActivationEnvelope.Payload, query: ObservationQuery, includeScreenshot: Bool = true) async throws -> [String: JSONValue] {
    let scope = activation.scope
    var result = try semanticObservation(scope: scope, query: query, exclusiveControl: activation.exclusiveControl)
    if includeScreenshot {
        result["screenshot"] = JSONValue(value: [
            "mimeType": JSONValue(value: "image/png"),
            "data": JSONValue(value: try await screenshot(scope: scope)),
        ])
    }
    return result
}

final class StopController: @unchecked Sendable {
    private let lock = NSLock()
    private var continuation: CheckedContinuation<Void, Never>?
    private var finished = false

    var isFinished: Bool { lock.withLock { finished } }

    func wait() async {
        await withCheckedContinuation { continuation in
            let resumeNow = lock.withLock { () -> Bool in
                if finished { return true }
                self.continuation = continuation
                return false
            }
            if resumeNow { continuation.resume() }
        }
    }

    func finish() {
        let continuation = lock.withLock { () -> CheckedContinuation<Void, Never>? in
            guard !finished else { return nil }
            finished = true
            defer { self.continuation = nil }
            return self.continuation
        }
        continuation?.resume()
    }
}

/// Sends a second stream's sound to its own track. That stream carries Po's voice while another app is recorded.
final class VoiceTrack: NSObject, SCStreamOutput, @unchecked Sendable {
    private let writer: RecordingWriter
    var queue: DispatchQueue { writer.queue }
    init(_ writer: RecordingWriter) { self.writer = writer }
    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .audio else { return }
        writer.appendVoice(sampleBuffer)
    }
}

/// Po's own sound, unless the recording already includes it: the whole desktop does, and so does Po's own window.
func voiceStream(_ scope: ControlScope, into writer: RecordingWriter) async -> PoAwareSound? {
    guard case .window(let target) = scope, target.processId != getppid() else { return nil }
    let output = VoiceTrack(writer)
    do {
        return try await PoAwareSound {
            let configuration = SCStreamConfiguration()
            configuration.capturesAudio = true
            configuration.width = 2
            configuration.height = 2
            configuration.minimumFrameInterval = CMTime(value: 1, timescale: 1)
            let stream = SCStream(filter: try await voiceFilter(), configuration: configuration, delegate: nil)
            try stream.addStreamOutput(output, type: .audio, sampleHandlerQueue: output.queue)
            try await stream.startCapture()
            return SoundStream(value: stream)
        }
    } catch {
        FileHandle.standardError.write(Data("Po's voice is not recorded: \(error)\n".utf8))
        return nil
    }
}

/// Only what Po plays.
func voiceFilter() async throws -> SCContentFilter {
    let captured: CaptureContent = try await awaitCaptureCallback("Po voice discovery") { complete in
        SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: false) { content, error in
            complete(content.map { CaptureContent(value: $0) }, error)
        }
    }
    guard let display = captured.value.displays.first,
          let po = captured.value.applications.first(where: { $0.processID == getppid() }) else {
        throw ProtocolError.invalid("Po is not available for capture.")
    }
    return SCContentFilter(display: display, including: [po], exceptingWindows: [])
}

/// Copies one reader output into one writer input until the reader runs dry.
final class TrackCopy: @unchecked Sendable {
    private let output: AVAssetReaderOutput
    private let input: AVAssetWriterInput
    private let queue: DispatchQueue

    init(_ output: AVAssetReaderOutput, into input: AVAssetWriterInput, label: String) {
        self.output = output
        self.input = input
        queue = DispatchQueue(label: label)
    }

    func run() async {
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            input.requestMediaDataWhenReady(on: queue) {
                while self.input.isReadyForMoreMediaData {
                    guard let buffer = self.output.copyNextSampleBuffer(), self.input.append(buffer) else {
                        self.input.markAsFinished()
                        continuation.resume()
                        return
                    }
                }
            }
        }
    }
}

/// Folds Po's voice and the microphone into the app-audio track, copying video untouched.
/// Players, browsers included, play only the first audio track of an MP4.
func mixSound(into url: URL) async throws {
    let asset = AVURLAsset(url: url)
    let audioTracks = try await asset.loadTracks(withMediaType: .audio)
    guard let videoTrack = try await asset.loadTracks(withMediaType: .video).first, audioTracks.count > 1 else { return }
    let mixedURL = url.deletingLastPathComponent().appendingPathComponent("mixed.mp4")
    try? FileManager.default.removeItem(at: mixedURL)
    let reader = try AVAssetReader(asset: asset)
    let videoOutput = AVAssetReaderTrackOutput(track: videoTrack, outputSettings: nil)
    let audioOutput = AVAssetReaderAudioMixOutput(
        audioTracks: audioTracks, audioSettings: [AVFormatIDKey: kAudioFormatLinearPCM])
    guard reader.canAdd(videoOutput), reader.canAdd(audioOutput) else {
        throw ProtocolError.invalid("The recording could not be read for mixing.")
    }
    reader.add(videoOutput)
    reader.add(audioOutput)
    let writer = try AVAssetWriter(outputURL: mixedURL, fileType: .mp4)
    let videoInput = AVAssetWriterInput(
        mediaType: .video, outputSettings: nil, sourceFormatHint: try await videoTrack.load(.formatDescriptions).first)
    let audioInput = AVAssetWriterInput(mediaType: .audio, outputSettings: RecordingWriter.aacSettings(channels: 2))
    guard writer.canAdd(videoInput), writer.canAdd(audioInput) else {
        throw ProtocolError.invalid("The mixed recording writer cannot accept the streams.")
    }
    writer.add(videoInput)
    writer.add(audioInput)
    guard reader.startReading(), writer.startWriting() else {
        throw reader.error ?? writer.error ?? ProtocolError.invalid("The recording could not be mixed.")
    }
    writer.startSession(atSourceTime: .zero)
    let videoCopy = TrackCopy(videoOutput, into: videoInput, label: "ai.agimon.po.computer-use.mix.video")
    let audioCopy = TrackCopy(audioOutput, into: audioInput, label: "ai.agimon.po.computer-use.mix.audio")
    async let videoDone: Void = videoCopy.run()
    async let audioDone: Void = audioCopy.run()
    _ = await (videoDone, audioDone)
    guard reader.status == .completed else {
        writer.cancelWriting()
        throw reader.error ?? ProtocolError.invalid("The recording could not be read for mixing.")
    }
    await writer.finishWriting()
    guard writer.status == .completed else {
        throw writer.error ?? ProtocolError.invalid("The mixed recording did not finish.")
    }
    _ = try FileManager.default.replaceItemAt(url, withItemAt: mixedURL)
}
func record(_ activation: ActivationEnvelope) async throws {
    guard AXIsProcessTrusted() else { throw ProtocolError.invalid("Accessibility permission is not granted.") }
    guard CGPreflightScreenCaptureAccess() else { throw ProtocolError.invalid("Screen Recording permission is not granted.") }
    let scope = activation.payload.scope
    if case .window(let target) = scope { _ = try targetElement(target) }
    let remainingMilliseconds = activation.expiresAt.map { $0 - Int64(Date().timeIntervalSince1970 * 1000) }
    guard remainingMilliseconds.map({ $0 > 0 }) ?? true else { throw ProtocolError.invalid("The computer-use grant has expired.") }
    let (filter, frame) = try await captureFilter(scope)
    let configuration = SCStreamConfiguration()
    configuration.capturesAudio = true
    configuration.excludesCurrentProcessAudio = true
    // Po's Microphone grant covers this helper: macOS attributes it to the app that started it.
    let includesMicrophone = AVCaptureDevice.authorizationStatus(for: .audio) == .authorized
    configuration.captureMicrophone = includesMicrophone
    configuration.minimumFrameInterval = CMTime(value: 1, timescale: 30)
    let audioScope = includesMicrophone ? "target_application_and_microphone" : "target_application"
    let size = recordingSize(width: frame.width, height: frame.height, scale: Double(filter.pointPixelScale))
    configuration.width = size.width
    configuration.height = size.height
    configuration.captureResolution = .best
    guard activation.grantId.range(of: "^[a-zA-Z0-9-]{1,128}$", options: .regularExpression) != nil else {
        throw ProtocolError.invalid("Invalid recording grant.")
    }
    let directory = FileManager.default.temporaryDirectory
        .appendingPathComponent("po-computer-use", isDirectory: true)
        .appendingPathComponent(activation.grantId, isDirectory: true)
    let values = try directory.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey])
    guard values.isDirectory == true && values.isSymbolicLink != true else {
        throw ProtocolError.invalid("Recording staging is unavailable.")
    }
    let url = directory.appendingPathComponent("recording.mp4")
    let stop = StopController()
    let output = try RecordingWriter(
        url: url, width: configuration.width, height: configuration.height, includesMicrophone: includesMicrophone,
        onFailure: { stop.finish() })
    let stream = SCStream(filter: filter, configuration: configuration, delegate: output)
    try stream.addStreamOutput(output, type: .screen, sampleHandlerQueue: output.queue)
    try stream.addStreamOutput(output, type: .audio, sampleHandlerQueue: output.queue)
    if includesMicrophone { try stream.addStreamOutput(output, type: .microphone, sampleHandlerQueue: output.queue) }
    defer {
        try? stream.removeStreamOutput(output, type: .screen)
        try? stream.removeStreamOutput(output, type: .audio)
        if includesMicrophone { try? stream.removeStreamOutput(output, type: .microphone) }
    }
    signal(SIGINT, SIG_IGN)
    let source = DispatchSource.makeSignalSource(signal: SIGINT, queue: .global())
    source.setEventHandler { stop.finish() }
    source.resume()
    let expiry = activation.expiresAt.map { expiresAt in
        let milliseconds = max(0, expiresAt - Int64(Date().timeIntervalSince1970 * 1000))
        let timer = DispatchSource.makeTimerSource(queue: .global())
        timer.schedule(deadline: .now() + .milliseconds(Int(milliseconds)))
        timer.setEventHandler { stop.finish() }
        timer.resume()
        return timer
    }
    let quota = DispatchSource.makeTimerSource(queue: .global())
    quota.schedule(deadline: .now() + .seconds(1), repeating: .seconds(1))
    quota.setEventHandler {
        if let attributes = try? FileManager.default.attributesOfItem(atPath: url.path),
           let size = attributes[.size] as? NSNumber, size.intValue >= recordingStopBytes { stop.finish() }
    }
    quota.resume()
    defer {
        source.cancel()
        expiry?.cancel()
        quota.cancel()
    }
    let voice = await voiceStream(scope, into: output)
    do {
        guard !stop.isFinished else { throw ProtocolError.invalid("Recording stopped before capture started.") }
        try output.start(includesVoice: voice != nil)
        try await stream.startCapture()
    } catch {
        await voice?.stop()
        output.cancel()
        throw error
    }
    // Po may say its first words only after the recording has started.
    let following = voice?.follow()
    output.whenReady {
        guard !stop.isFinished else { return }
        emit(["recording": JSONValue(value: true), "audioScope": JSONValue(value: audioScope)])
    }
    await stop.wait()
    var stopError: Error?
    do {
        try await stream.stopCapture()
    } catch {
        let nativeError = error as NSError
        if nativeError.domain != SCStreamErrorDomain || nativeError.code != -3808 { stopError = error }
    }
    following?.cancel()
    await voice?.stop()
    await following?.value
    if let stopError {
        output.cancel()
        throw stopError
    }
    try await output.finish()
    if includesMicrophone || voice != nil {
        do {
            try await mixSound(into: url)
        } catch {
            // Keep the recording: the extra sound stays a second audio track rather than the take being lost.
            try? FileManager.default.removeItem(at: url.deletingLastPathComponent().appendingPathComponent("mixed.mp4"))
            FileHandle.standardError.write(Data("Sound mixing failed: \(error)\n".utf8))
        }
    }
    let attributes = try FileManager.default.attributesOfItem(atPath: url.path)
    if let size = attributes[.size] as? NSNumber, size.intValue > maximumRecordingBytes {
        try FileManager.default.removeItem(at: url)
        throw ProtocolError.invalid("Recording exceeds the permitted size.")
    }
    try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
    emit(["stopped": JSONValue(value: true), "artifact": JSONValue(value: [
        "kind": JSONValue(value: "screen_recording"), "path": JSONValue(value: url.path),
        "contentType": JSONValue(value: "video/mp4"), "audioScope": JSONValue(value: audioScope),
    ])])
}

/// Keeps recent sound from other apps until it is asked for. Nothing is written to disk.
final class SoundTap: NSObject, SCStreamOutput, @unchecked Sendable {
    let queue = DispatchQueue(label: "ai.agimon.po.sound")
    private let lock = NSLock()
    private var heard = HeardSound()

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .audio, sampleBuffer.isValid else { return }
        try? sampleBuffer.withAudioBufferList { list, _ in
            guard let channel = list.first, let data = channel.mData else { return }
            let count = Int(channel.mDataByteSize) / MemoryLayout<Float>.size
            let values = UnsafeBufferPointer(start: data.assumingMemoryBound(to: Float.self), count: count)
            lock.withLock { heard.append(values) }
        }
    }

    func take() -> Data? { lock.withLock { heard.take() } }
    func clear() { lock.withLock { heard.clear() } }
}

/// Po's processes that are playing now. Po's sound comes from a child process.
func poSounds() -> Set<AudioObjectID> {
    func read<T>(_ object: AudioObjectID, _ selector: AudioObjectPropertySelector, _ empty: T) -> [T] {
        var address = AudioObjectPropertyAddress(
            mSelector: selector, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
        var size: UInt32 = 0
        guard AudioObjectGetPropertyDataSize(object, &address, 0, nil, &size) == noErr, size > 0 else { return [] }
        var values = [T](repeating: empty, count: Int(size) / MemoryLayout<T>.stride)
        guard AudioObjectGetPropertyData(object, &address, 0, nil, &size, &values) == noErr else { return [] }
        return Array(values.prefix(Int(size) / MemoryLayout<T>.stride))
    }
    let po = getppid()
    var children = [pid_t](repeating: 0, count: 1024)
    _ = proc_listchildpids(po, &children, Int32(children.count * MemoryLayout<pid_t>.size))
    let family = Set(children.filter { $0 > 0 && $0 != getpid() } + [po])
    let system = AudioObjectID(kAudioObjectSystemObject)
    return Set(read(system, kAudioHardwarePropertyProcessObjectList, AudioObjectID(0)).filter { sound in
        guard let pid = read(sound, kAudioProcessPropertyPID, pid_t(0)).first, family.contains(pid) else { return false }
        return read(sound, kAudioProcessPropertyIsRunningOutput, UInt32(0)).first == 1
    })
}

/// ScreenCaptureKit allows a stream's calls from any thread.
struct SoundStream: @unchecked Sendable { let value: SCStream }

/// macOS decides which processes a stream hears when the stream starts, and a process counts only once it has played.
/// Setting the filter again changes nothing. So the stream starts again when another process of Po's first plays.
actor PoAwareSound {
    private let start: @Sendable () async throws -> SoundStream
    private let changed: @Sendable () -> Void
    private var stream: SoundStream
    private var known: Set<AudioObjectID>
    private var updating = false
    private var ended = false

    /// changed runs when sound from before the restart must be forgotten.
    init(changed: @escaping @Sendable () -> Void = {}, start: @escaping @Sendable () async throws -> SoundStream) async throws {
        known = poSounds()
        stream = try await start()
        self.start = start
        self.changed = changed
    }

    /// False while Po may still be on the wrong side of the filter. Sound from that time must not be used.
    func isCurrent() async -> Bool {
        guard !updating, !ended else { return false }
        let now = poSounds()
        guard !now.isSubset(of: known) else { return true }
        updating = true
        try? await stream.value.stopCapture()
        // When this fails nothing is known yet, so the next look tries again.
        if let next = try? await start() {
            stream = next
            known.formUnion(now)
        }
        changed()
        updating = false
        if ended { try? await stream.value.stopCapture() }
        return false
    }

    nonisolated func follow() -> Task<Void, Never> {
        Task {
            while !Task.isCancelled {
                _ = await isCurrent()
                try? await Task.sleep(for: .milliseconds(500))
            }
        }
    }

    func stop() async {
        ended = true
        if !updating { try? await stream.value.stopCapture() }
    }
}

/// Everything the approved scope plays, without Po. Po would otherwise hear its own voice and answer it.
func soundFilter(_ scope: ControlScope) async throws -> SCContentFilter {
    let po = getppid()
    if case .window(let target) = scope, target.processId == po {
        throw ProtocolError.invalid("Po does not listen to itself.")
    }
    guard case .desktop = scope else { return try await captureFilter(scope).filter }
    let captured: CaptureContent = try await awaitCaptureCallback("Sound discovery") { complete in
        SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: false) { content, error in
            complete(content.map { CaptureContent(value: $0) }, error)
        }
    }
    let content = captured.value
    guard let display = content.displays.first(where: { $0.displayID == CGMainDisplayID() }),
          let app = content.applications.first(where: { $0.processID == po }) else {
        throw ProtocolError.invalid("Po's own voice could not be left out, so Po is not listening.")
    }
    return SCContentFilter(display: display, excludingApplications: [app], exceptingWindows: [])
}

/// The first line is the approved activation. Each later line asks for the sound since the last one.
func listen() async throws {
    guard let line = readLine() else { return }
    let activation = try JSONDecoder().decode(ActivationEnvelope.self, from: Data(line.utf8))
    guard CGPreflightScreenCaptureAccess() else { throw ProtocolError.invalid("Screen Recording permission is not granted.") }
    let scope = activation.payload.scope
    let tap = SoundTap()
    let sound = try await PoAwareSound(changed: { tap.clear() }) {
        let configuration = SCStreamConfiguration()
        configuration.capturesAudio = true
        configuration.excludesCurrentProcessAudio = true
        configuration.captureMicrophone = false
        configuration.sampleRate = HeardSound.rate
        configuration.channelCount = 1
        configuration.width = 2
        configuration.height = 2
        configuration.minimumFrameInterval = CMTime(value: 1, timescale: 1)
        let stream = SCStream(filter: try await soundFilter(scope), configuration: configuration, delegate: nil)
        try stream.addStreamOutput(tap, type: .audio, sampleHandlerQueue: tap.queue)
        try await stream.startCapture()
        return SoundStream(value: stream)
    }
    let following = sound.follow()
    emit(["listening": JSONValue(value: true)])
    // Po closes the pipe to end the listening, and so does Po quitting.
    while readLine() != nil {
        var reply: [String: JSONValue] = [:]
        if await sound.isCurrent(), let heard = tap.take() { reply["sound"] = JSONValue(value: heard.base64EncodedString()) }
        emit(reply)
    }
    following.cancel()
    await sound.stop()
}

let operation = CommandLine.arguments.dropFirst().first ?? ""
if operation == "session" { SessionDaemon.run() }
if operation == "pointer" { PointerOverlay.run(Array(CommandLine.arguments.dropFirst())) }
Task {
    do {
        switch operation {
        case "list_displays": FileHandle.standardOutput.write(try SessionDaemon.displaysReply())
        case "input_monitoring": emit(["granted": JSONValue(value: CGPreflightListenEventAccess())])
        case "probe":
            emit(["protocolVersion": JSONValue(value: 1), "architecture": JSONValue(value: "arm64"),
                  "sensitiveInput": JSONValue(value: true),
                  "accessibility": JSONValue(value: AXIsProcessTrusted()), "screenRecording": JSONValue(value: CGPreflightScreenCaptureAccess())])
        case "targets": emit(try discoverTargets().map { JSONValue(value: $0) })
        case "background_open":
            emit(["generation": JSONValue(value: try input(BackgroundWindow.self).verify())])
        case "background_observe":
            let window = try input(BackgroundWindow.self)
            var result = try window.observe()
            if window.request?.includeScreenshot != false {
                let data = try await screenshot(scope: .window(window.target))
                result["screenshot"] = JSONValue(value: ["mimeType": JSONValue(value: "image/png"), "data": JSONValue(value: data)])
            }
            try window.confirmObservation()
            emit(result)
        case "background_act": emit(try input(BackgroundWindow.self).act())
        case "observe":
            let envelope = try input(OperationEnvelope.self)
            let request = envelope.request
            let query = try ObservationQuery(
                root: request.root, label: request.label, role: request.role, offset: request.offset, limit: request.limit)
            emit(try await observation(activation: envelope.activation, query: query, includeScreenshot: request.includeScreenshot ?? true))
        case "act": emit(try act(input(OperationEnvelope.self)))
        case "launch": emit(try await launch(input(OperationEnvelope.self)))
        case "record": try await record(input(ActivationEnvelope.self))
        case "listen": try await listen()
        default: throw ProtocolError.invalid("Unsupported helper operation.")
        }
        exit(0)
    } catch { fail(error) }
}
dispatchMain()

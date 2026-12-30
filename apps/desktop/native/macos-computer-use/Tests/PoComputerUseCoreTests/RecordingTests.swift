import AVFoundation
import ScreenCaptureKit
import Synchronization
import Testing
@testable import PoComputerUseCore

private func syntheticFrame(_ status: SCFrameStatus?, index: Int64 = 0, width: Int = 320, height: Int = 240) throws -> CMSampleBuffer {
    var pixel: CVPixelBuffer?
    CVPixelBufferCreate(nil, width, height, kCVPixelFormatType_32BGRA, nil, &pixel)
    let image = try #require(pixel)
    let format = try CMVideoFormatDescription(imageBuffer: image)
    let sample = try CMSampleBuffer(
        imageBuffer: image, formatDescription: format,
        sampleTiming: CMSampleTimingInfo(duration: CMTime(value: 1, timescale: 30),
                                        presentationTimeStamp: CMTime(value: index, timescale: 30),
                                        decodeTimeStamp: .invalid))
    if let status {
        let array = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: true) as? [NSMutableDictionary]
        let attachment = try #require(array?.first)
        attachment[SCStreamFrameInfo.status] = status.rawValue
    }
    return sample
}

struct RecordingTests {
    private let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".mp4")

    /// A writer that is cancelled removes its own file, so there may be nothing left to remove.
    private func removeRecording() {
        guard FileManager.default.fileExists(atPath: url.path) else { return }
        do { try FileManager.default.removeItem(at: url) } catch { Issue.record(error) }
    }

    @Test(arguments: [false, true], [false, true])
    func selectedInputs(microphone: Bool, voice: Bool) async throws {
        defer { removeRecording() }
        let output = try RecordingWriter(url: url, width: 320, height: 240, includesMicrophone: microphone) {
            Issue.record("Unexpected writer failure")
        }
        try output.start(includesVoice: voice)
        #expect(output.inputCount == 2 + (voice ? 1 : 0) + (microphone ? 1 : 0))
        let count = Mutex(0)
        output.whenReady { count.withLock { $0 += 1 } }
        try output.queue.sync {
            output.appendVideo(try syntheticFrame(nil))
            output.appendVideo(try syntheticFrame(.idle))
            #expect(count.withLock { $0 } == 0)
            for i in 0..<10 { output.appendVideo(try syntheticFrame(.complete, index: Int64(i))) }
        }
        #expect(count.withLock { $0 } == 1)
        try await output.finish()
    }

    @Test(arguments: [(3024, 1964), (4096, 2304), (2304, 4096)])
    func keepsTheFullSize(width: Int, height: Int) async throws {
        defer { removeRecording() }
        let output = try RecordingWriter(url: url, width: width, height: height, includesMicrophone: false) {
            Issue.record("Writer rejected a full size frame")
        }
        try output.start(includesVoice: false)
        try output.queue.sync {
            for i in 0..<10 {
                output.appendVideo(try syntheticFrame(.complete, index: Int64(i), width: width, height: height))
            }
        }
        try await output.finish()
        let track = try #require(try await AVURLAsset(url: url).loadTracks(withMediaType: .video).first)
        #expect(try await track.load(.naturalSize) == CGSize(width: width, height: height))
    }

    @Test func decodesFramesOnBothSidesOfAnImagelessSample() async throws {
        defer { removeRecording() }
        let output = try RecordingWriter(url: url, width: 320, height: 240, includesMicrophone: false) {
            Issue.record("Writer rejected a screen update")
        }
        try output.start(includesVoice: false)
        try output.queue.sync {
            let first = try syntheticFrame(.complete)
            output.appendVideo(first)
            var timing = CMSampleTimingInfo(duration: .invalid, presentationTimeStamp: CMTime(value: 13, timescale: 1),
                                            decodeTimeStamp: .invalid)
            var buffer: CMSampleBuffer?
            let result = CMSampleBufferCreate(
                allocator: nil, dataBuffer: nil, dataReady: true, makeDataReadyCallback: nil, refcon: nil,
                formatDescription: first.formatDescription, sampleCount: 1, sampleTimingEntryCount: 1,
                sampleTimingArray: &timing, sampleSizeEntryCount: 0, sampleSizeArray: nil, sampleBufferOut: &buffer)
            try #require(result == noErr)
            let update = try #require(buffer)
            #expect(update.isValid && CMSampleBufferDataIsReady(update) && update.imageBuffer == nil)
            let array = CMSampleBufferGetSampleAttachmentsArray(update, createIfNecessary: true) as? [NSMutableDictionary]
            let attachment = try #require(array?.first)
            attachment[SCStreamFrameInfo.status] = SCFrameStatus.idle.rawValue
            output.appendVideo(update)
            attachment[SCStreamFrameInfo.status] = SCFrameStatus.complete.rawValue
            output.appendVideo(update)
            output.appendVideo(try syntheticFrame(.complete, index: 420))
            output.appendVideo(try syntheticFrame(.complete, index: 420))
            output.appendVideo(try syntheticFrame(.complete, index: 419))
            output.appendVideo(try syntheticFrame(.complete, index: 450))
        }
        try await output.finish()
        let asset = AVURLAsset(url: url)
        let tracks = try await asset.loadTracks(withMediaType: .video)
        let reader = try AVAssetReader(asset: asset)
        let video = AVAssetReaderTrackOutput(track: try #require(tracks.first),
                                             outputSettings: [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA])
        reader.add(video)
        try #require(reader.startReading())
        var times = [Double]()
        while let sample = video.copyNextSampleBuffer() {
            #expect(sample.imageBuffer != nil)
            times.append(sample.presentationTimeStamp.seconds)
        }
        #expect(reader.status == .completed)
        #expect(times == [0, 14, 15])
    }

    @Test func streamFailureAfterFirstFrameWinsOverFinish() async throws {
        defer { removeRecording() }
        let failures = Mutex(0)
        let output = try RecordingWriter(url: url, width: 320, height: 240, includesMicrophone: false) {
            failures.withLock { $0 += 1 }
        }
        try output.start(includesVoice: false)
        try output.queue.sync { output.appendVideo(try syntheticFrame(.complete)) }
        let ready = Mutex(false)
        output.whenReady { ready.withLock { $0 = true } }
        #expect(ready.withLock { $0 })
        output.streamFailed(CancellationError())
        output.streamFailed(ProtocolError.invalid("secondary error"))
        await #expect(throws: CancellationError.self) { try await output.finish() }
        #expect(failures.withLock { $0 } == 1)
    }

    @Test func noVideoFails() async throws {
        defer { removeRecording() }
        let output = try RecordingWriter(url: url, width: 320, height: 240, includesMicrophone: false) {}
        try output.start(includesVoice: false)
        output.whenReady { Issue.record("Unexpected readiness") }
        try output.queue.sync { output.appendVideo(try syntheticFrame(.blank)) }
        await #expect(throws: ProtocolError.self) { try await output.finish() }
    }
}

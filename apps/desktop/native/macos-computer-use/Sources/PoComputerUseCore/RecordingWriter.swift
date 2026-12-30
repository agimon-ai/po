import AVFoundation
import ScreenCaptureKit

/// All sample handlers run on queue, including the separate Po stream.
package final class RecordingWriter: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
    package let queue = DispatchQueue(label: "ai.agimon.po.computer-use.recording")
    private let writer: AVAssetWriter
    private let video: AVAssetWriterInput
    private let audio: AVAssetWriterInput
    /// Separate tracks while recording; `mixSound` folds them into `audio` afterwards.
    private let microphone: AVAssetWriterInput?
    private var voice: AVAssetWriterInput?
    private let onFailure: @Sendable () -> Void
    private var ready: (@Sendable () -> Void)?
    private var observation: NSKeyValueObservation?
    private var failure: Error?
    private var closed = false
    private var startedAt: CMTime?
    private var lastVideoTime: CMTime?

    package static func aacSettings(channels: Int) -> [String: Any] {
        [
            AVFormatIDKey: kAudioFormatMPEG4AAC,
            AVSampleRateKey: 48_000,
            AVNumberOfChannelsKey: channels,
            AVEncoderBitRateKey: 128_000,
        ]
    }

    package init(url: URL, width: Int, height: Int, includesMicrophone: Bool,
                 onFailure: @escaping @Sendable () -> Void) throws {
        self.onFailure = onFailure
        writer = try AVAssetWriter(outputURL: url, fileType: .mp4)
        video = AVAssetWriterInput(
            mediaType: .video,
            outputSettings: [
                AVVideoCodecKey: AVVideoCodecType.h264,
                AVVideoWidthKey: width,
                AVVideoHeightKey: height,
                AVVideoCompressionPropertiesKey: [
                    AVVideoAverageBitRateKey: recordingBitRate(width: width, height: height),
                    AVVideoExpectedSourceFrameRateKey: 30,
                    AVVideoMaxKeyFrameIntervalDurationKey: 4,
                ],
            ])
        audio = AVAssetWriterInput(mediaType: .audio, outputSettings: Self.aacSettings(channels: 2))
        microphone = includesMicrophone
            ? AVAssetWriterInput(mediaType: .audio, outputSettings: Self.aacSettings(channels: 1)) : nil
    }

    var inputCount: Int { writer.inputs.count }

    package func start(includesVoice: Bool) throws {
        try queue.sync {
            if includesVoice {
                voice = AVAssetWriterInput(mediaType: .audio, outputSettings: Self.aacSettings(channels: 2))
            }
            for input in [video, audio, voice, microphone].compactMap({ $0 }) {
                input.expectsMediaDataInRealTime = true
                guard writer.canAdd(input) else {
                    throw ProtocolError.invalid("The recording writer cannot accept the configured streams.")
                }
                writer.add(input)
            }
            observation = writer.observe(\.status) { [weak self] writer, _ in
                guard writer.status == .failed else { return }
                self?.queue.async { [weak self] in self?.fail(self?.writer.error) }
            }
            guard writer.startWriting() else {
                throw writer.error ?? ProtocolError.invalid("The recording writer could not start.")
            }
        }
    }

    // startCapture can return on either side of the first frame callback.
    package func whenReady(_ callback: @escaping @Sendable () -> Void) {
        queue.sync {
            guard failure == nil, !closed, writer.status == .writing else { return }
            if startedAt != nil { callback() } else { ready = callback }
        }
    }

    private func fail(_ error: Error?) {
        guard failure == nil, !closed else { return }
        failure = error ?? ProtocolError.invalid("The recording writer rejected a sample.")
        onFailure()
    }

    package func stream(_ stream: SCStream, didStopWithError error: Error) {
        streamFailed(error)
    }

    func streamFailed(_ error: Error) {
        queue.async { self.fail(error) }
    }

    package func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        switch type {
        case .screen: appendVideo(sampleBuffer)
        case .audio: appendSound(sampleBuffer, to: audio)
        case .microphone: appendSound(sampleBuffer, to: microphone)
        @unknown default: break
        }
    }

    func appendVideo(_ sample: CMSampleBuffer) {
        // ScreenCaptureKit can deliver a data-ready status update without an image.
        // Passing that to the video encoder fails the entire asset, not just this sample.
        guard !closed, failure == nil, sample.isValid, CMSampleBufferDataIsReady(sample),
              sample.imageBuffer != nil, sample.presentationTimeStamp.isNumeric,
              let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
              attachments.first?[.status] as? Int == SCFrameStatus.complete.rawValue else { return }
        guard writer.status == .writing else { return fail(writer.error) }
        guard video.isReadyForMoreMediaData else { return }
        let time = sample.presentationTimeStamp
        if let lastVideoTime {
            guard time > lastVideoTime else { return }
        } else {
            writer.startSession(atSourceTime: time)
        }
        guard video.append(sample), writer.status == .writing else { return fail(writer.error) }
        lastVideoTime = time
        if startedAt == nil {
            startedAt = time
            ready?()
            ready = nil
        }
    }

    package func appendVoice(_ sample: CMSampleBuffer) {
        appendSound(sample, to: voice)
    }

    private func appendSound(_ sample: CMSampleBuffer, to input: AVAssetWriterInput?) {
        guard !closed, failure == nil, let startedAt, let input,
              sample.isValid, CMSampleBufferDataIsReady(sample), sample.presentationTimeStamp.isNumeric,
              sample.presentationTimeStamp >= startedAt else { return }
        guard writer.status == .writing else { return fail(writer.error) }
        guard input.isReadyForMoreMediaData else { return }
        if !input.append(sample) { fail(writer.error) }
    }

    package func cancel() {
        queue.sync {
            closed = true
            if writer.status == .writing { writer.cancelWriting() }
        }
    }

    package func finish() async throws {
        try queue.sync {
            closed = true
            guard failure == nil, startedAt != nil, writer.status == .writing else {
                let error = failure ?? writer.error ?? ProtocolError.invalid("No complete video frame was recorded.")
                if writer.status == .writing { writer.cancelWriting() }
                throw error
            }
            for input in writer.inputs { input.markAsFinished() }
        }
        await withCheckedContinuation { continuation in
            writer.finishWriting { continuation.resume() }
        }
        guard writer.status == .completed else {
            throw writer.error ?? ProtocolError.invalid("The recording writer did not finish successfully.")
        }
    }
}

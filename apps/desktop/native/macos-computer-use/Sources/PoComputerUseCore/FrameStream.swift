import AVFoundation
import CoreImage
import ScreenCaptureKit
import ApplicationServices

struct FrameMeta: Encodable {
    let grantId: String
    let epoch: Int64
    let seq, monotonicNs: UInt64
    let width, height: Int
    let scaleFactor: Double
    let displayBounds: ScreenBounds
    let windowBounds: ScreenBounds?
    let diffScore: Double
    let changedTiles: [Int]
    let sealed = false
}

func framePacket(metadata: Data, jpeg: Data) throws -> Data {
    guard 1...16384 ~= metadata.count, 1...153600 ~= jpeg.count else { throw uncertain }
    var packet = Data()
    for field in [1, metadata.count, jpeg.count] {
        withUnsafeBytes(of: UInt32(field).bigEndian) { packet.append(contentsOf: $0) }
    }
    packet.append(metadata)
    packet.append(jpeg)
    return packet
}

struct FrameSlot {
    private var packet: Data?
    private(set) var packetEpoch: Int64 = 0
    private var draining = false
    mutating func enqueue(_ data: Data, epoch: Int64) -> Bool {
        packetEpoch = epoch
        replace(data)
        guard !draining else { return false }
        draining = true
        return true
    }
    mutating func replace(_ next: Data?) {
        if let count = packet?.count { packet?.resetBytes(in: 0..<count) }
        packet = next
    }
    mutating func take() -> Data? {
        if packet == nil { draining = false }
        defer { packet = nil }
        return packet
    }
}

struct TileDiff {
    var previous: [UInt8] = []
    mutating func compare(_ pixels: [UInt8]) -> [Int] {
        defer { previous = pixels }
        return (0..<64).filter { tile in
            guard previous.count == pixels.count else { return true }
            return (0..<3).contains { channel in
                let index = tile * 4 + channel
                return abs(Int(pixels[index]) - Int(previous[index])) >= 3
            }
        }
    }
}

/// Only constructed for opt-in recording. No audio input, audio output or microphone track.
final class VideoWriter {
    let url: URL
    private let writer: AVAssetWriter
    private let input: AVAssetWriterInput
    init(grant: LiveGrant, width: Int, height: Int) throws {
        guard grant.retention == .record else { throw stale }
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("po-computer-use")
            .appendingPathComponent(grant.grantId)
        let values = try directory.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey])
        guard values.isDirectory == true, values.isSymbolicLink == false else { throw stale }
        url = directory.appendingPathComponent("recording.mp4")
        writer = try AVAssetWriter(outputURL: url, fileType: .mp4)
        input = AVAssetWriterInput(mediaType: .video, outputSettings: [AVVideoCodecKey: AVVideoCodecType.h264,
            AVVideoWidthKey: width, AVVideoHeightKey: height])
        input.expectsMediaDataInRealTime = true
        guard writer.canAdd(input) else { throw uncertain }
        writer.add(input)
    }
    func append(_ buffer: CMSampleBuffer) throws {
        if writer.status == .unknown {
            guard writer.startWriting() else { throw uncertain }
            writer.startSession(atSourceTime: buffer.presentationTimeStamp)
        }
        guard writer.status == .writing,
              let size = try url.resourceValues(forKeys: [.fileSizeKey]).fileSize, size < 128 * 1024 * 1024 else { throw uncertain }
        if input.isReadyForMoreMediaData && !input.append(buffer) { throw uncertain }
    }
    func finish() async throws -> URL {
        guard writer.status == .writing else { throw uncertain }
        input.markAsFinished()
        await writer.finishWriting()
        guard writer.status == .completed, let size = try url.resourceValues(forKeys: [.fileSizeKey]).fileSize,
              size <= 128 * 1024 * 1024 else { throw uncertain }
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
        return url
    }
}

/// Protected windows that opened after a display share began. A new filter hides each one.
/// One that is still exposed after that ends the share.
struct HiddenWindows {
    private(set) var ids = Set<UInt32>()
    /// False means drop this frame and hide the new windows first.
    mutating func admit(_ exposed: Set<UInt32>) throws -> Bool {
        guard !exposed.isEmpty else { return true }
        guard ids.isDisjoint(with: exposed) else { throw uncertain }
        ids.formUnion(exposed)
        return false
    }
}

/// Stream lifecycle is serialized by the control consumer. Sample state and
/// recording are confined to samples. No recording pixels enter the provider path.
final class FrameStream: NSObject, SCStreamDelegate, SCStreamOutput, @unchecked Sendable {
    let context: LiveContext
    private let samples = DispatchQueue(label: "po.live.samples")
    private let ci = CIContext(options: [.cacheIntermediates: false])
    private var stream: SCStream?
    private var activeStream: SCStream?
    private var epoch: Int64 = 0
    private var excluded = Set<UInt32>()
    private var extra = Set<UInt32>()
    private var overlay: UInt32?
    private var diff = TileDiff()
    private var next: UInt64 = 0
    private var writer: VideoWriter?
    private var hidden = HiddenWindows()
    /// Frames captured before the last filter change can still show a window it hides.
    private var filteredAt = CMTime.zero
    private let refilter: @Sendable (Int64) -> Void
    private let interrupt: @Sendable (String) -> Void
    init(context: LiveContext, interrupt: @escaping @Sendable (String) -> Void,
         refilter: @escaping @Sendable (Int64) -> Void) {
        self.context = context
        self.interrupt = interrupt
        self.refilter = refilter
    }
    struct Content: @unchecked Sendable { let value: SCShareableContent }
    private func filter() async throws -> (SCContentFilter, Set<UInt32>) {
        try verifyDisplay(context.pin)
        let snapshot: Content = try await awaitCaptureCallback("Live content discovery") { done in
            SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: false) { content, error in
                done(content.map { Content(value: $0) }, error)
            }
        }
        let content = snapshot.value
        guard let display = content.displays.first(where: { $0.displayID == context.pin.displayId }),
              display.frame == context.pin.bounds.rect else { throw drift }
        if case .window(let target) = context.authority.grant.scope {
            guard let window = content.windows.first(where: {
                String($0.windowID) == target.windowId && $0.owningApplication?.processID == target.processId &&
                $0.owningApplication?.bundleIdentifier == target.bundleId && $0.title == target.windowTitle &&
                $0.frame == context.bounds && $0.isOnScreen
            }) else { throw changed }
            return (SCContentFilter(desktopIndependentWindow: window), [])
        }
        var requested = extra
        if let overlay { requested.insert(overlay) }
        let protected = samples.sync { hidden.ids }
        let denied = content.windows.filter { window in
            guard let app = window.owningApplication, !app.bundleIdentifier.isEmpty else { return true }
            return app.processID == getpid() || !controllableBundle(app.bundleIdentifier) ||
                requested.contains(window.windowID) || protected.contains(window.windowID)
        }
        let ids = Set(denied.map(\.windowID))
        guard requested.isSubset(of: ids) else { throw uncertain }
        let filter = SCContentFilter(display: display, excludingWindows: denied)
        guard try context.pin.matches(id: display.displayID, frame: display.frame, scale: Double(filter.pointPixelScale),
                                      fingerprint: fingerprint()) else { throw drift }
        return (filter, ids)
    }
    func start(epoch: Int64) async throws {
        guard context.authority.grant.streamApproved else { return }
        let (filter, ids) = try await filter()
        let config = SCStreamConfiguration()
        config.capturesAudio = false
        config.captureMicrophone = false
        config.minimumFrameInterval = CMTime(value: 1, timescale: 8)
        config.queueDepth = 3
        config.pixelFormat = kCVPixelFormatType_32BGRA
        let frame = context.bounds
        let scale = min(context.pin.backingScaleFactor, 1280 / frame.width, 800 / frame.height)
        config.width = max(2, Int(frame.width * scale) & ~1)
        config.height = max(2, Int(frame.height * scale) & ~1)
        let stream = SCStream(filter: filter, configuration: config, delegate: self)
        try stream.addStreamOutput(self, type: .screen, sampleHandlerQueue: samples)
        if writer == nil {
            writer = try VideoWriter(grant: context.authority.grant, width: config.width, height: config.height)
        }
        try context.authority.check(epoch)
        self.stream = stream
        try await stream.startCapture()
        try context.authority.check(epoch)
        samples.sync { self.epoch = epoch; excluded = ids; activeStream = stream }
    }
    func update(_ ids: Set<UInt32>, overlay: UInt32? = nil) async throws {
        extra = ids
        self.overlay = overlay
        guard let stream else { return }
        samples.sync { activeStream = nil }
        let (filter, exclusions) = try await filter()
        try await stream.updateContentFilter(filter)
        samples.sync {
            excluded = exclusions
            filteredAt = CMClockGetTime(CMClockGetHostTimeClock())
            activeStream = stream
        }
    }
    /// Hides protected windows that opened since the last filter.
    func hideNewWindows() async throws { try await update(extra, overlay: overlay) }
    func stop() async throws {
        overlay = nil
        samples.sync {
            activeStream = nil
            next = 0
            diff = TileDiff()
            hidden = HiddenWindows()
            ci.clearCaches()
        }
        if let stream { try await stream.stopCapture(); self.stream = nil }
    }
    func finish() async throws -> URL? {
        try await stop()
        return try await writer?.finish()
    }
    func stream(_ stream: SCStream, didStopWithError error: any Error) {
        let id = ObjectIdentifier(stream)
        samples.async { [self] in
            if let activeStream, ObjectIdentifier(activeStream) == id { interrupt("filter_uncertain") }
        }
    }
    func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType) {
        let time = DispatchTime.now().uptimeNanoseconds
        guard stream === activeStream, type == .screen, time >= next, sample.isValid,
              sample.presentationTimeStamp >= filteredAt, let buffer = sample.imageBuffer,
              let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
              attachments.first?[.status] as? Int == SCFrameStatus.complete.rawValue else { return }
        do {
            try context.authority.check(epoch)
            try context.verify()
            if case .display = context.authority.grant.scope {
                let exposed = try WindowInfo.visible().filter { window in
                    guard window.frame.intersects(context.bounds), !excluded.contains(window.id) else { return false }
                    guard let app = NSRunningApplication(processIdentifier: window.pid) else { return true }
                    return !controllable(app)
                }
                guard try hidden.admit(Set(exposed.map(\.id))) else {
                    activeStream = nil
                    refilter(epoch)
                    return
                }
            }
            let image = CIImage(cvPixelBuffer: buffer)
            let width = image.extent.width, height = image.extent.height
            var pixels = [UInt8](repeating: 0, count: 256)
            let space = CGColorSpaceCreateDeviceRGB()
            ci.render(image.transformed(by: CGAffineTransform(scaleX: 8 / width, y: 8 / height)), toBitmap: &pixels,
                      rowBytes: 32, bounds: CGRect(x: 0, y: 0, width: 8, height: 8), format: .RGBA8, colorSpace: space)
            let tiles = diff.compare(pixels)
            next = time + (tiles.isEmpty ? 1_000_000_000 : 125_000_000)
            try context.authority.check(epoch)
            try writer?.append(sample)
        } catch let error as ProtocolError {
            if error.code != "stale_request" { interrupt(error.code ?? "filter_uncertain") }
        } catch { interrupt("filter_uncertain") }
    }
}

// Match element identities and tree shape without retaining labels or values.
struct ImageNode: Equatable {
    let element: AXUIElement
    let role: String
    let subrole: String?
    let childCount: Int

    static func == (lhs: Self, rhs: Self) -> Bool {
        CFEqual(lhs.element, rhs.element) && lhs.role == rhs.role && lhs.subrole == rhs.subrole &&
            lhs.childCount == rhs.childCount
    }
}

func inspectImageNode(_ element: AXUIElement, read: (String) -> (AXError, CFTypeRef?)) throws -> (ImageNode, [AXUIElement]) {
    let (role, subrole) = try validatedRole(read)
    let children: [AXUIElement]
    if let value = try securityAttribute(kAXChildrenAttribute, read) {
        guard let array = value as? [AnyObject], array.count <= maximumScannedElements,
              array.allSatisfy({ CFGetTypeID($0) == AXUIElementGetTypeID() }),
              let elements = array as? [AXUIElement] else { throw rejected }
        children = elements
    } else {
        guard [kAXButtonRole, kAXStaticTextRole, kAXImageRole, kAXCheckBoxRole, kAXRadioButtonRole].contains(role)
        else { throw rejected }
        children = []
    }
    return (ImageNode(element: element, role: role, subrole: subrole, childCount: children.count), children)
}

private func imageTree(_ context: LiveContext) throws -> [ImageNode] {
    guard case .window(let target) = context.authority.grant.scope else { throw rejected }
    let root = try targetElement(target)
    var nodes: [ImageNode] = []
    let complete = completeTree(root) { element in
        let (node, children) = try inspectImageNode(element) { name in
            var value: CFTypeRef?
            let status = AXUIElementCopyAttributeValue(element, name as CFString, &value)
            return (status, value)
        }
        nodes.append(node)
        return children
    }
    guard complete, nodes.first?.role == kAXWindowRole else { throw rejected }
    return nodes
}

func imageSafe(_ context: LiveContext) -> Bool {
    (try? imageTree(context)) != nil
}

func checkedScreenshot<Image>(inspect: () throws -> [ImageNode], capture: () async throws -> Image) async throws -> Image {
    let before = try inspect()
    let image = try await capture()
    guard try inspect() == before else { throw rejected }
    return image
}

func completeTree<Node>(_ root: Node, inspect: (Node) throws -> [Node]) -> Bool {
    var budget = maximumScannedElements
    func visit(_ element: Node, depth: Int) -> Bool {
        guard depth <= maximumObservationDepth, budget > 0 else { return false }
        budget -= 1
        guard let children = try? inspect(element), children.count <= budget else { return false }
        return children.allSatisfy { visit($0, depth: depth + 1) }
    }
    return visit(root, depth: 0)
}

extension FrameStream {
    func screenshot(epoch: Int64) async throws -> String {
        try context.authority.check(epoch)
        guard context.authority.grant.capabilities.vision, case .window = context.authority.grant.scope else { throw rejected }
        let (filter, _) = try await filter()
        let config = SCStreamConfiguration()
        let scale = min(1, 1280 / context.bounds.width, 800 / context.bounds.height)
        config.width = max(1, Int(context.bounds.width * scale))
        config.height = max(1, Int(context.bounds.height * scale))
        config.showsCursor = false
        try context.verify()
        try context.authority.check(epoch)
        let image = try await checkedScreenshot(inspect: {
            try context.authority.check(epoch)
            return try imageTree(context)
        }) {
            try context.authority.check(epoch)
            return try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
        }
        try context.verify()
        try context.authority.check(epoch)
        guard let jpeg = ci.jpegRepresentation(of: CIImage(cgImage: image), colorSpace: CGColorSpaceCreateDeviceRGB(),
            options: [CIImageRepresentationOption(rawValue: kCGImageDestinationLossyCompressionQuality as String): 0.65]),
            jpeg.count <= 512000 else { throw rejected }
        try context.authority.check(epoch)
        return jpeg.base64EncodedString()
    }
}

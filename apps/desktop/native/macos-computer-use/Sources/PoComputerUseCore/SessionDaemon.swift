import AppKit
import os

struct LiveContext: Sendable {
    let authority: Authority
    let pin: PinnedDisplayTarget
    let bounds: CGRect
    let watchdog: TakeoverWatchdog

    @MainActor init(authority: Authority, watchdog: TakeoverWatchdog) throws {
        self.authority = authority
        self.watchdog = watchdog
        let screens = try displays()
        switch authority.grant.scope {
        case .desktop: throw rejected
        case .display(let target):
            guard screens.contains(target) else { throw drift }
            pin = target
            bounds = target.bounds.rect
        case .window(let target):
            let window = try targetElement(target)
            try watchdog.observeGeometry(window, pid: target.processId)
            guard let frame = axFrame(window), !frame.isEmpty,
                  let display = screens.first(where: { $0.bounds.rect.contains(frame) }) else { throw changed }
            pin = display
            bounds = frame
        }
        try verify()
    }
    func verify() throws {
        guard watchdog.healthy else { throw lost }
        try verifyDisplay(pin)
        if case .window(let target) = authority.grant.scope {
            guard let window = try? targetElement(target), !axBool(window, kAXMinimizedAttribute), axFrame(window) == bounds,
                  try WindowInfo.visible().contains(where: { String($0.id) == target.windowId && $0.pid == target.processId && $0.frame == bounds })
            else { throw changed }
        }
    }
}

struct BrowserWindowBounds: Decodable {
    let pid: Int32
    let left, top, width, height: Int

    func match(_ target: Target, pinned: CGRect, visible: [WindowInfo]) -> UInt32? {
        guard target.bundleId == "com.google.Chrome", pid > 0, pid == target.processId,
              width > 0, height > 0, CGRect(x: left, y: top, width: width, height: height) == pinned else { return nil }
        // Count candidates before comparing IDs: an approved ID cannot resolve coincident windows.
        let candidates = visible.filter { $0.pid == pid && $0.frame == pinned }
        guard candidates.count == 1, let window = candidates.first, window.layer == 0,
              window.id > 0, String(window.id) == target.windowId else { return nil }
        return window.id
    }
}

private struct Request: Sendable {
    struct Header: Decodable { let id, method: String }
    struct Params: Decodable {
        let grantId: String
        let epoch, sequence, expectedEpoch, minEpoch: Int64?
        let expectedRequestId: String?
        let expectedPhase: Phase?
        let verifyUnsealed, includeScreenshot: Bool?
        let helperDeadline: Int64?
        let cursorSpeed: CursorSpeed?
        let executionFence: ExecutionFence?
        let windowIds: [UInt32]?
        let bounds: BrowserWindowBounds?
        let annotation: Annotation?
        let root, label, role: String?
        let offset, limit: Int?
        let action: OperationEnvelope.Request?
    }
    let receivedAt = nowMs
    let resolution: AXResolution?
    let id, method: String
    let params: Data
    init(_ line: String, channel: Channel) throws {
        let clock = DispatchTime.now()
        guard line.utf8.count <= 262144 else { throw stale }
        let bytes = Data(line.utf8)
        let header = try JSONDecoder().decode(Header.self, from: bytes)
        id = header.id
        method = header.method
        guard let object = try JSONSerialization.jsonObject(with: bytes) as? [String: Any],
              let body = object["params"] as? [String: Any] else { throw stale }
        params = try JSONSerialization.data(withJSONObject: body)
        resolution = method == "act" ? AXResolution(deadline: clock + .seconds(5)) { [id] in
            channel.fail(id, rejected, preExecution: true)
        } : nil
    }
    func decode() throws -> Params { try JSONDecoder().decode(Params.self, from: params) }
}

private struct DisplayList: Encodable { let displays: [PinnedDisplayTarget] }
private struct Reply<T: Encodable>: Encodable { let id: String?; let ok = true; let result: T }
private struct Event: Encodable { let grantId: String; let event: String; let epoch: Int64 }
private struct Failure: Encodable {
    struct Body: Encodable { let code, message: String; let details: [String: JSONValue]? }
    let id: String
    let ok = false
    let error: Body
}
struct Receipt: Encodable {
    struct Artifact: Encodable {
        let path: String
        let kind = "screen_recording", contentType = "video/mp4", audioScope = "none"
    }
    let stopped = true
    let artifact: Artifact?
}

/// One reader can terminate even while a priority RPC awaits macOS. Writes are
/// serialized, but neither the tap nor the input reader waits on a reply.
private final class Channel: Sendable {
    func terminate(_ status: Int32) -> Never {
        _exit(status)
    }
    private let queue = DispatchQueue(label: "po.live.control.output", qos: .userInteractive)
    func send(_ value: some Encodable, exitAfter: Bool = false) {
        guard var data = try? JSONEncoder().encode(value) else { self.terminate(1) }
        data.append(10)
        queue.async { [data] in
            do { try FileHandle.standardOutput.write(contentsOf: data) } catch { self.terminate(1) }
            if exitAfter { self.terminate(0) }
        }
    }
    func fail(_ id: String, _ error: Error, preExecution: Bool = false, sequence: Int64? = nil) {
        let code = (error as? ProtocolError)?.code ?? "error"
        let message = code == "outcome_uncertain" ? "Action outcome unconfirmed." : "Live request rejected."
        send(Failure(id: id, error: .init(code: code, message: message,
            details: preExecution ? ["preExecution": JSONValue(value: true)] : sequence.map { ["sequence": JSONValue(value: Int($0))] })))
    }
}

private enum Control: Sendable { case request(Request), suspend(Int64), refilter(Int64) }

package enum SessionDaemon {
    @MainActor package static func displaysReply() throws -> Data {
        try JSONEncoder().encode(Reply(id: nil, result: DisplayList(displays: displays())))
    }
    @MainActor package static func run() -> Never {
        signal(SIGTERM, SIG_DFL)
        let (commands, input) = AsyncStream<Control>.makeStream(bufferingPolicy: .bufferingOldest(64))
        let channel = Channel()
        let controller = Controller(channel: channel, input: input, overlay: OverlayController())
        Task.detached(priority: .high) {
            for await command in commands { await controller.receive(command) }
        }
        DispatchQueue.global(qos: .userInteractive).async {
            while let line = readLine() {
                guard let request = try? Request(line, channel: channel) else { channel.terminate(1) }
                if request.method == "emergency_stop" { channel.terminate(0) }
                guard case .enqueued = input.yield(.request(request)) else { channel.terminate(1) }
            }
            channel.terminate(0)
        }
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        app.run()
        channel.terminate(0)
    }
}

private actor Controller {
    let channel: Channel
    let input: AsyncStream<Control>.Continuation
    let overlay: OverlayController
    let data = DispatchQueue(label: "po.live.data", qos: .userInitiated)
    var context: LiveContext?
    var frames: FrameStream?
    var attempted = false
    var exclusions = Set<UInt32>()
    init(channel: Channel, input: AsyncStream<Control>.Continuation, overlay: OverlayController) {
        self.channel = channel; self.input = input; self.overlay = overlay
    }
    func receive(_ command: Control) async {
        switch command {
        case .suspend(let epoch):
            guard let context, context.authority.state.epoch >= epoch, context.authority.state.phase != .active else { return }
            await overlay.clear()
            do { try await frames?.stop() } catch { context.watchdog.interrupt("filter_uncertain"); return }
            let state = context.authority.state
            if state.epoch == epoch && state.phase == .sealed {
                channel.send(Event(grantId: context.authority.grant.grantId, event: "seal_ack", epoch: epoch))
            }
        case .refilter(let epoch):
            guard let context, context.authority.state.epoch == epoch, context.authority.state.phase == .active else { return }
            do { try await frames?.hideNewWindows() } catch { context.watchdog.interrupt("filter_uncertain") }
        case .request(let request):
            do { try await handle(request) }
            catch {
                if let code = (error as? ProtocolError)?.code, ["display_changed", "permission_lost", "target_changed", "filter_uncertain"].contains(code) {
                    context?.watchdog.interrupt(code)
                }
                if request.resolution?.finish() != false { channel.fail(request.id, error) }
            }
        }
    }
    func activate(_ grant: LiveGrant) async throws {
        guard !attempted, grant.expiresAt > nowMs, grant.expiresAt <= nowMs + 1_800_000 else { throw stale }
        attempted = true
        let authority = Authority(grant)
        let publish: @Sendable (String, Int64) -> Void = { [channel, input] reason, epoch in
            channel.send(Event(grantId: grant.grantId, event: reason, epoch: epoch))
            guard case .enqueued = input.yield(.suspend(epoch)) else { channel.terminate(1) }
        }
        let interrupt: @Sendable (String) -> Void = { reason in
            if let epoch = authority.interrupt(.stopped) { publish(reason, epoch) }
        }
        let watchdog = TakeoverWatchdog(authority: authority, interrupt: interrupt) { publish("takeover", $0) }
        try await watchdog.install()
        let context = try await LiveContext(authority: authority, watchdog: watchdog)
        self.context = context
        let frames = FrameStream(context: context, interrupt: interrupt) { [channel, input] epoch in
            guard case .enqueued = input.yield(.refilter(epoch)) else { channel.terminate(1) }
        }
        self.frames = frames
        Task.detached(priority: .high) {
            while authority.state.phase != .stopped {
                watchdog.checkLifecycle(time: nowMs, permissions: watchdog.healthy)
                if case .window(let target) = grant.scope {
                    watchdog.checkGeometry(target, bounds: context.bounds, windows: try? WindowInfo.visible())
                }
                try? await Task.sleep(for: .milliseconds(200))
            }
        }
        do { try await frames.start(epoch: 1); try authority.check(1) }
        catch {
            let code = (error as? ProtocolError)?.code
            if let code, ["display_changed", "target_changed", "permission_lost"].contains(code) { interrupt(code) }
            else { interrupt("filter_uncertain") }
            throw error
        }
    }
    func handle(_ request: Request) async throws {
        let id = request.id
        if request.method == "list_displays" {
            guard !attempted else { throw stale }
            channel.send(Reply(id: id, result: DisplayList(displays: try await displays())))
            return
        }
        if request.method == "hello" {
            try await activate(JSONDecoder().decode(LiveGrant.self, from: request.params))
            channel.send(Reply(id: id, result: ["epoch": 1, "liveDesktopProtocol": 11]))
            return
        }
        guard let context, let frames else { throw stale }
        let auth = context.authority
        let p: Request.Params
        do { p = try request.decode() }
        catch where request.method == "act" {
            if request.resolution?.finish() == true { channel.fail(id, rejected, preExecution: true) }
            return
        }
        guard p.grantId == auth.grant.grantId else {
            if request.method == "resume" { throw ProtocolError.coded("stale_resume", "Grant mismatch.") }
            if request.resolution?.finish() != false { channel.fail(id, stale, preExecution: request.method == "act") }
            return
        }
        let epoch: Int64
        switch request.method {
        case "observe", "verify_window", "act":
            let received = auth.state.epoch
            Task { [channel, data] in
                var image: String?
                if request.method == "observe", p.includeScreenshot == true, p.epoch == received {
                    image = try? await frames.screenshot(epoch: received)
                }
                data.async { [image] in
                    AXResolution.$current.withValue(request.resolution) {
                        process(request, params: p, context: context, received: received, channel: channel, image: image)
                    }
                }
            }
            return
        case "shutdown":
            auth.interrupt(.stopped)
            await overlay.clear()
            let url = try await frames.finish()
            channel.send(Reply(id: id, result: Receipt(artifact: url.map { .init(path: $0.path) })), exitAfter: true)
            return
        case "pause", "seal":
            let seal = request.method == "seal"
            let floor = seal ? p.minEpoch ?? 0 : 0
            guard 0...9_007_199_254_740_990 ~= floor,
                  let next = auth.interrupt(seal ? .sealed : .paused_takeover, floor: floor) else { throw stale }
            epoch = next
            if seal { channel.send(Event(grantId: p.grantId, event: "seal", epoch: epoch)) }
            await overlay.clear()
            do { try await frames.stop() } catch { throw uncertain }
            channel.send(Event(grantId: p.grantId, event: seal ? "seal_ack" : "pause_ack", epoch: epoch))
        case "resume":
            guard let requestId = p.expectedRequestId, let expected = p.expectedEpoch, let phase = p.expectedPhase, auth.state.phase == phase,
                  phase == .sealed || phase == .paused_takeover else { throw ProtocolError.coded("stale_resume", "Phase mismatch.") }
            // A tap interrupt can arrive before its asynchronous stop reaches this consumer.
            do { try await frames.stop() } catch { throw uncertain }
            epoch = try auth.resume(grantId: p.grantId, expectedRequestId: requestId, expected: expected, phase: phase, verify: p.verifyUnsealed == true) {
                try context.verify()
                if phase == .paused_takeover, case .window = auth.grant.scope { return }
                _ = try recipient(focusedElement(), grant: auth.grant, pin: context.pin)
            }
            do { try await frames.start(epoch: epoch); try auth.check(epoch) } catch { throw uncertain }
        case "set_cursor_speed":
            guard let speed = p.cursorSpeed else { throw stale }
            auth.speed(speed)
            epoch = auth.state.epoch
        case "annotate", "update_filter":
            guard let current = p.epoch else { throw stale }
            epoch = current
            try auth.check(epoch)
            try context.verify()
            guard auth.grant.capabilities.vision else { throw rejected }
            var panelID: UInt32?
            if request.method == "annotate", let annotation = p.annotation {
                panelID = try await overlay.prepare(annotation, pin: context.pin, bounds: context.bounds)
            } else if request.method == "update_filter", let windows = p.windowIds {
                await overlay.clear()
                exclusions = Set(windows)
            } else { throw stale }
            do { try await frames.update(exclusions, overlay: panelID) } catch { throw uncertain }
            if request.method == "annotate", let annotation = p.annotation {
                try await overlay.show(annotation, authority: auth, epoch: epoch)
            }
        default: throw stale
        }
        channel.send(Reply(id: id, result: ["epoch": epoch]))
    }
}

private func process(_ request: Request, params p: Request.Params, context: LiveContext, received: Int64, channel: Channel, image: String?) {
    let auth = context.authority
    let before = auth.state.sequence
    do {
        let epoch = p.epoch ?? received
        try auth.check(epoch)
        if let resolution = AXResolution.current, DispatchTime.now() >= resolution.deadline { throw rejected }
        try context.verify()
        if request.method == "verify_window" {
            guard p.epoch == received, let bounds = p.bounds, auth.grant.capabilities.vision,
                  case .window(let target) = auth.grant.scope else { throw rejected }
            let app = AXUIElementCreateApplication(target.processId)
            guard axBool(app, kAXFrontmostAttribute), let focused = axValue(app, kAXFocusedWindowAttribute),
                  CFEqual(focused, try targetElement(target)),
                  let windowId = bounds.match(target, pinned: context.bounds, visible: try WindowInfo.visible())
            else { throw rejected }
            try context.verify()
            try auth.check(epoch)
            channel.send(Reply(id: request.id, result: windowId))
            return
        }
        if request.method == "observe" {
            guard auth.grant.capabilities.vision, p.epoch == received else { throw rejected }
            let query = try ObservationQuery(root: p.root, label: p.label, role: p.role, offset: p.offset, limit: p.limit)
            var result = try semanticObservation(scope: auth.grant.scope, query: query, pin: context.pin)
            result["observedAt"] = JSONValue(value: Int(nowMs))
            if let image, imageSafe(context) {
                result["screenshot"] = JSONValue(value: ["mimeType": JSONValue(value: "image/jpeg"), "data": JSONValue(value: image)])
            }
            try context.verify()
            try auth.check(epoch)
            channel.send(Reply(id: request.id, result: result))
            return
        }
        guard auth.grant.capabilities.control, let sequence = p.sequence, sequence > before, p.epoch != nil,
              let action = p.action, let kind = action.kind, action.sensitiveBundleId == nil else { throw stale }
        guard let semantic = SemanticKind(rawValue: kind), semantic.allowed(in: auth.grant.scope),
              let fence = p.executionFence, let helperDeadline = p.helperDeadline, helperDeadline > nowMs + 1500 else { throw rejected }
        let deadline = min(request.receivedAt + 5000, helperDeadline - 1500)
        while true {
            let ticket = try auth.waitForStillness(epoch: epoch, fence: fence, deadline: deadline)
            do {
                _ = try semanticAction(scope: auth.grant.scope, request: action, fingerprint: fence.fingerprint) { element, reference, mutate in
                    try context.verify()
                    let target = try recipient(element, grant: auth.grant, pin: context.pin, reference: reference)
                    // Recipient checks involve other AX calls. Resolve again afterwards: neither a replacement
                    // at the same path nor a change during those calls may redirect this mutation.
                    let (current, _) = try checkedControl(scope: auth.grant.scope, reference: reference,
                                                          fingerprint: fence.fingerprint, kind: semantic)
                    guard CFEqual(element, current), AXUIElementSetMessagingTimeout(element, Float(actionReplyMilliseconds) / 1000) == .success,
                          !hardwareHeld(), context.watchdog.healthy else { throw rejected }
                    return try auth.dispatch(epoch: epoch, sequence: sequence, ticket: ticket, recipient: target, fence: fence, takeover: context.watchdog.takeover) {
                        let start = DispatchTime.now().uptimeNanoseconds
                        let result = mutate()
                        let elapsed = (DispatchTime.now().uptimeNanoseconds - start) / 1_000_000
                        Logger(subsystem: "ai.agimon.po", category: "LiveAction").info("AX status=\(result.rawValue) elapsedMs=\(elapsed)")
                        try confirmAX(result, elapsed: elapsed)
                        return result
                    }
                }
                break
            } catch let error as ProtocolError where error.code == moved.code { continue }
        }
        guard AXResolution.current?.finish() == true else { return }
        channel.send(Reply(id: request.id, result: ["applied": true]))
    } catch {
        guard AXResolution.current?.finish() != false else { return }
        if let code = (error as? ProtocolError)?.code, ["permission_lost", "target_changed", "display_changed", "filter_uncertain"].contains(code) {
            context.watchdog.interrupt(code)
        }
        // AX can time out even when the application handles the mutation. Never invite a retry.
        if request.method == "act", before != auth.state.sequence {
            let code = (error as? ProtocolError)?.code
            if code == "app_reply_timeout" || code == "action_refused" {
                channel.fail(request.id, error, sequence: auth.state.sequence)
            } else { channel.fail(request.id, ProtocolError.coded("outcome_uncertain", "Action outcome unconfirmed.")) }
        } else {
            channel.fail(request.id, request.method == "act" ? rejected : error, preExecution: before == auth.state.sequence)
        }
    }
}

// Offline comparison helper only. Normal Desktop builds never define this flag.
#if DEBUG && PO_TEST_AX_10MS
let actionReplyMilliseconds: UInt64 = 10
#else
let actionReplyMilliseconds: UInt64 = 1000
#endif

func confirmAX(_ result: AXError, elapsed: UInt64) throws {
    switch result {
    case .success: return
    case .attributeUnsupported, .actionUnsupported, .notImplemented, .illegalArgument, .invalidUIElement:
        throw ProtocolError.coded("action_refused", "The application refused the action.")
    case .cannotComplete where elapsed >= actionReplyMilliseconds:
        throw ProtocolError.coded("app_reply_timeout", "Application reply timed out.")
    default: throw ProtocolError.coded("outcome_uncertain", "Action outcome unconfirmed.")
    }
}

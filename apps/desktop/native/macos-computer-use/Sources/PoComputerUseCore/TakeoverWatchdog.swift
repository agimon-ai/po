import AppKit
import os


var nowMs: Int64 { Int64(Date().timeIntervalSince1970 * 1000) }

enum Phase: String, Decodable { case active, paused_takeover, sealed, stopped }
struct LeaseState {
    var epoch: Int64 = 1
    var phase = Phase.active
    var sequence: Int64 = -1
    var acting = false
    var touches: UInt64 = 0
    var lastTouch = nowMs
    var lastPress: Int64 = 0
    var held = Set<Int>()
    var speed: CursorSpeed
}

let moved = ProtocolError.coded("pointer_moved", "Wait for stillness.")
struct Stillness {
    let touches: UInt64
    let deadline: Int64
    var sampledAt: Int64 = nowMs
}

/// Input and admission share one linearization point. AX never runs under the lock.
final class Authority: Sendable {
    let grant: LiveGrant
    private let lock: OSAllocatedUnfairLock<LeaseState>
    private let history: InputHistory
    init(_ grant: LiveGrant, started: Int64 = nowMs, history: InputHistory = .session) {
        self.history = history
        self.grant = grant
        lock = .init(initialState: LeaseState(lastTouch: started, speed: grant.cursorSpeed))
    }
    var state: LeaseState { lock.withLock { $0 } }
    func speed(_ value: CursorSpeed) { lock.withLock { $0.speed = value } }
    func check(_ epoch: Int64) throws {
        try lock.withLock {
            guard $0.epoch == epoch, $0.phase == .active, grant.expiresAt > nowMs else { throw stale }
        }
    }
    func touch(at time: Int64, press: Bool, down: Int? = nil, up: Int? = nil) -> Int64? {
        lock.withLock { s in
            s.touches &+= 1
            s.lastTouch = max(s.lastTouch, time)
            if press { s.lastPress = max(s.lastPress, time) }
            if let down { s.held.insert(down) }
            if let up { s.held.remove(up) }
            guard s.acting, s.phase == .active else { return nil }
            s.phase = .paused_takeover
            s.epoch += 1
            return s.epoch
        }
    }
    private func checkAdmission(_ s: LeaseState, epoch: Int64, fence: ExecutionFence, deadline: Int64, time: Int64) throws {
        guard grant.capabilities.control, s.phase == .active, s.epoch == epoch, !s.acting, time < deadline,
              fence.grantId == grant.grantId, fence.epoch == epoch,
              fence.authorizedAt > s.lastPress, fence.authorizedAt <= time,
              min(fence.expiresAt, grant.expiresAt, fence.authorizedAt + 60000) > time + 1500 else { throw rejected }
    }
    func ready(epoch: Int64, fence: ExecutionFence, deadline: Int64, time: Int64, held: Bool) throws -> Stillness? {
        let s = state
        try checkAdmission(s, epoch: epoch, fence: fence, deadline: deadline, time: time)
        guard !held, s.held.isEmpty, time - s.lastTouch >= 1500,
              try history.still(authorizedAt: fence.authorizedAt, since: time, time: time) else { return nil }
        return Stillness(touches: s.touches, deadline: deadline, sampledAt: time)
    }
    func waitForStillness(epoch: Int64, fence: ExecutionFence, deadline: Int64,
                          held: () -> Bool = hardwareHeld) throws -> Stillness {
        while true {
            if let end = AXResolution.current?.deadline, DispatchTime.now() >= end { throw rejected }
            if let ticket = try ready(epoch: epoch, fence: fence, deadline: deadline, time: nowMs, held: held()) {
                return ticket
            }
            Thread.sleep(forTimeInterval: 0.01)
        }
    }
    func dispatch<Result>(epoch: Int64, sequence: Int64, ticket: Stillness, recipient: Recipient,
                  fence: ExecutionFence, takeover: (Int64) -> Void = { _ in }, post: () throws -> Result) throws -> Result {
        let admitted = try lock.withLock { s in
            let time = nowMs
            try checkAdmission(s, epoch: epoch, fence: fence, deadline: ticket.deadline, time: time)
            guard sequence > s.sequence, recipient.matches(fence) else { throw rejected }
            guard s.touches == ticket.touches, s.held.isEmpty, time - s.lastTouch >= 1500 else { throw moved }
            guard try history.still(authorizedAt: fence.authorizedAt, since: ticket.sampledAt, time: time) else { throw moved }
            try checkAdmission(s, epoch: epoch, fence: fence, deadline: ticket.deadline, time: nowMs)
            try AXResolution.current?.admit()
            s.sequence = sequence
            s.acting = true
            return time
        }
        defer {
            let paused = lock.withLock { s -> Int64? in
                s.acting = false
                guard s.phase == .active, (try? history.idle(milliseconds: nowMs - admitted + 1)) != true else { return nil }
                s.phase = .paused_takeover
                s.epoch += 1
                return s.epoch
            }
            if let paused { takeover(paused) }
        }
        return try post()
    }
    @discardableResult func interrupt(_ phase: Phase, floor: Int64 = 0) -> Int64? {
        lock.withLock { s in
            guard s.phase != .stopped else { return nil }
            s.epoch = max(s.epoch + 1, floor)
            if phase != .paused_takeover || s.phase != .sealed { s.phase = phase }
            return s.epoch
        }
    }
    func resume(grantId: String, expectedRequestId: String, expected: Int64, phase: Phase, verify: Bool, probe: () throws -> Void) throws -> Int64 {
        let failure = ProtocolError.coded("stale_resume", "The lease changed or is not safe to resume.")
        @Sendable func compare(_ s: LeaseState) throws {
            guard grant.grantId == grantId, grant.requestId.utf8.elementsEqual(expectedRequestId.utf8),
                  grant.expiresAt > nowMs, !s.acting, s.epoch == expected, s.phase == phase,
                  phase == .paused_takeover || (phase == .sealed && verify) else { throw failure }
        }
        try compare(state)
        do { try probe() } catch { throw failure }
        return try lock.withLock { s in
            try compare(s)
            s.phase = .active
            s.epoch += 1
            return s.epoch
        }
    }
}

// Include buttons or keys already down when the tap was installed.
func hardwareHeld() -> Bool {
    (0..<128).contains { CGEventSource.keyState(.combinedSessionState, key: CGKeyCode($0)) } ||
    (0..<32).contains { CGMouseButton(rawValue: UInt32($0)).map { CGEventSource.buttonState(.combinedSessionState, button: $0) } ?? false }
}

final class TakeoverWatchdog: @unchecked Sendable {
    let interrupt: @Sendable (String) -> Void
    let authority: Authority
    let takeover: @Sendable (Int64) -> Void
    private var tap: CFMachPort?
    init(authority: Authority, interrupt: @escaping @Sendable (String) -> Void, takeover: @escaping @Sendable (Int64) -> Void) {
        self.interrupt = interrupt
        self.authority = authority
        self.takeover = takeover
    }
    func checkLifecycle(time: Int64, permissions: Bool) {
        if time >= authority.grant.expiresAt { interrupt("error") }
        else if !permissions { interrupt("permission_lost") }
    }
    @MainActor private var geometryObserver: AXObserver?

    // Observe the pinned window, not its app or the recording stream. A notification
    // is evidence of drift even if the original frame has already returned.
    @MainActor func observeGeometry(_ window: AXUIElement, pid: pid_t) throws {
        var observer: AXObserver?
        guard AXObserverCreate(pid, { _, _, _, context in
            guard let context else { return }
            Unmanaged<TakeoverWatchdog>.fromOpaque(context).takeUnretainedValue().geometryChanged()
        }, &observer) == .success, let observer else { throw changed }
        let context = Unmanaged.passUnretained(self).toOpaque()
        for name in [kAXWindowMovedNotification, kAXWindowResizedNotification] {
            guard AXObserverAddNotification(observer, window, name as CFString, context) == .success else { throw changed }
        }
        geometryObserver = observer
        CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(observer), .commonModes)
    }

    func geometryChanged() { interrupt("target_changed") }

    // WindowServer also sees intermediate frames before AX reports drag completion.
    func checkGeometry(_ target: Target, bounds: CGRect, windows: [WindowInfo]?) {
        guard windows?.contains(where: {
            $0.pid == target.processId && String($0.id) == target.windowId && $0.frame == bounds
        }) == true else { geometryChanged(); return }
    }

    func note(_ type: CGEventType, _ event: CGEvent) {
        if type == .keyDown && event.getIntegerValueField(.keyboardEventKeycode) == 53 && event.flags.contains([.maskCommand, .maskShift]) {
            interrupt("error"); return
        }
        let id: Int
        let press: Bool
        let release: Bool
        switch type {
        case .keyDown, .keyUp, .flagsChanged:
            id = Int(event.getIntegerValueField(.keyboardEventKeycode))
            press = type == .keyDown || (type == .flagsChanged && CGEventSource.keyState(.combinedSessionState, key: CGKeyCode(truncatingIfNeeded: id)))
            release = !press
        default:
            id = 256 + Int(event.getIntegerValueField(.mouseEventButtonNumber))
            press = [.leftMouseDown, .rightMouseDown, .otherMouseDown].contains(type)
            release = [.leftMouseUp, .rightMouseUp, .otherMouseUp].contains(type)
        }
        // Quartz timestamps are nanoseconds since boot. Round toward a later press;
        // malformed stamps use delivery time to fail closed.
        let stamp = event.timestamp
        let uptime = DispatchTime.now().uptimeNanoseconds
        let age = stamp > 0 && stamp <= uptime ? (uptime - stamp) / 1_000_000 : 0
        if let epoch = authority.touch(at: nowMs - Int64(age), press: press || type == .scrollWheel,
                                       down: press ? id : nil, up: release ? id : nil) { takeover(epoch) }
    }
    var healthy: Bool {
        guard let tap else { return false }
        return CGPreflightListenEventAccess() && AXIsProcessTrusted() && CGPreflightScreenCaptureAccess() && CGEvent.tapIsEnabled(tap: tap)
    }
    @MainActor func install() throws {
        guard CGPreflightListenEventAccess() else { throw lost }
        let context = Unmanaged.passRetained(self).toOpaque()
        let types: [CGEventType] = [.mouseMoved, .leftMouseDown, .rightMouseDown, .otherMouseDown, .leftMouseDragged,
                                    .rightMouseDragged, .otherMouseDragged, .scrollWheel, .keyDown, .flagsChanged,
                                    .keyUp, .leftMouseUp, .rightMouseUp, .otherMouseUp]
        guard let port = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .headInsertEventTap, options: .listenOnly,
            eventsOfInterest: types.reduce(0) { $0 | 1 << $1.rawValue }, callback: { _, type, event, context in
                guard let context else { return nil }
                let owner = Unmanaged<TakeoverWatchdog>.fromOpaque(context).takeUnretainedValue()
                if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput { owner.interrupt("permission_lost") }
                else { owner.note(type, event) }
                return nil
            }, userInfo: context) else { throw lost }
        tap = port
        for name in [NSWorkspace.willSleepNotification, NSWorkspace.sessionDidResignActiveNotification, NSWorkspace.screensDidSleepNotification] {
            _ = NSWorkspace.shared.notificationCenter.addObserver(forName: name, object: nil, queue: nil) { [interrupt] _ in interrupt("error") }
        }
        _ = DistributedNotificationCenter.default().addObserver(forName: .init("com.apple.screenIsLocked"), object: nil, queue: nil) { [interrupt] _ in interrupt("error") }
        CFRunLoopAddSource(CFRunLoopGetMain(), CFMachPortCreateRunLoopSource(nil, port, 0), .commonModes)
        CGEvent.tapEnable(tap: port, enable: true)
        guard healthy, CGDisplayRegisterReconfigurationCallback({ _, _, context in
            if let context { Unmanaged<TakeoverWatchdog>.fromOpaque(context).takeUnretainedValue().interrupt("display_changed") }
        }, context) == .success else { throw lost }
    }
}

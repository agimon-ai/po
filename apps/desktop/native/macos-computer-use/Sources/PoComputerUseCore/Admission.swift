import AppKit
import os

// Session history is maintained by WindowServer, independently of the main run loop's tap.
struct InputHistory: Sendable {
    let age: @Sendable (CGEventType) -> Double
    static let session = InputHistory { CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: $0) }

    func still(authorizedAt: Int64, since: Int64, time: Int64) throws -> Bool {
        let started = DispatchTime.now().uptimeNanoseconds
        // A completed modifier transition cannot safely be distinguished from a press.
        for type in [CGEventType.keyDown, .flagsChanged, .leftMouseDown, .rightMouseDown, .otherMouseDown, .scrollWheel] {
            let seconds = age(type)
            let elapsed = (DispatchTime.now().uptimeNanoseconds - started) / 1_000_000
            guard seconds.isFinite, seconds * 1000 > Double(time - authorizedAt + 2) + Double(elapsed) else { throw rejected }
        }
        let elapsed = Int64((DispatchTime.now().uptimeNanoseconds - started) / 1_000_000)
        return try idle(milliseconds: max(1500, time - since + elapsed + 2))
    }

    func idle(milliseconds: Int64) throws -> Bool {
        // kCGAnyInputEventType is a C macro, not a named Swift enum case.
        guard let any = CGEventType(rawValue: UInt32.max) else { throw rejected }
        let seconds = age(any)
        guard seconds.isFinite, seconds >= 0 else { throw rejected }
        return seconds * 1000 >= Double(milliseconds)
    }
}

// One deadline covers queueing, stillness and every AX read. Even a wedged synchronous
// lookup cannot delay refusal or later admit the action after the timeout reply.
final class AXResolution: Sendable {
    @TaskLocal static var current: AXResolution?
    private enum State { case resolving, admitted, finished }
    private let state = OSAllocatedUnfairLock(initialState: State.resolving)
    let deadline: DispatchTime

    init(deadline: DispatchTime, timeout: @escaping @Sendable () -> Void) {
        self.deadline = deadline
        DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: deadline) { [weak self] in
            if self?.finish(resolvingOnly: true) == true { timeout() }
        }
    }

    func admit() throws {
        try state.withLock {
            guard $0 == .resolving, DispatchTime.now() < deadline else { throw rejected }
            $0 = .admitted
        }
    }

    func finish(resolvingOnly: Bool = false) -> Bool {
        state.withLock {
            guard $0 != .finished, !resolvingOnly || $0 == .resolving else { return false }
            $0 = .finished
            return true
        }
    }

    static func prepare(_ element: AXUIElement) -> Bool {
        guard let current else { return true }
        let now = DispatchTime.now().uptimeNanoseconds
        let end = current.deadline.uptimeNanoseconds
        guard end > now + 2_000_000 else { return false }
        let seconds = min(0.25, Float(end - now) / 1_000_000_000)
        return AXUIElementSetMessagingTimeout(element, seconds) == .success
    }
}

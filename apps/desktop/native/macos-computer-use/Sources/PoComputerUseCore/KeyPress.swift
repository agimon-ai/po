import AppKit

enum FieldKey: String {
    case enter = "Enter", tab = "Tab", escape = "Escape"

    init(_ request: OperationEnvelope.Request) throws {
        guard request.value == nil, request.sensitiveBundleId == nil,
              let name = request.key, let key = FieldKey(rawValue: name) else {
            throw refused("A field accepts Enter, Tab or Escape without a value.")
        }
        self = key
    }

    var code: CGKeyCode {
        switch self { case .enter: 36; case .tab: 48; case .escape: 53 }
    }

    // Allocate both halves before final admission. Never type the expected text,
    // inherit modifiers, repeat, or fall back to a global event tap.
    func prepare(pid: pid_t) throws -> () -> AXError {
        guard pid > 0, CGPreflightPostEventAccess(),
              let down = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true),
              let up = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false) else { throw lost }
        down.flags = []
        up.flags = []
        let receipt = FieldKeyReceipt()
        down.setIntegerValueField(.eventSourceUserData, value: receipt.tag)
        up.setIntegerValueField(.eventSourceUserData, value: receipt.tag)
        // Only the recipient's stream. Match the helper's own events by metadata, never by key contents.
        let mask: CGEventMask = 1 << CGEventType.keyDown.rawValue | 1 << CGEventType.keyUp.rawValue
        guard let port = CGEvent.tapCreateForPid(pid: pid, place: .tailAppendEventTap, options: .listenOnly,
            eventsOfInterest: mask, callback: { _, type, event, context in
                if let context, event.getIntegerValueField(.eventSourceUnixProcessID) == getpid() {
                    let receipt = Unmanaged<FieldKeyReceipt>.fromOpaque(context).takeUnretainedValue()
                    receipt.note(type, tag: event.getIntegerValueField(.eventSourceUserData))
                }
                return nil
            }, userInfo: Unmanaged.passUnretained(receipt).toOpaque()),
            let source = CFMachPortCreateRunLoopSource(nil, port, 0) else {
            throw refused("Not sent: macOS could not verify key delivery to this app.")
        }
        return {
            let loop = CFRunLoopGetCurrent()
            let mode = CFRunLoopMode(rawValue: "PoFieldKeyReceipt" as CFString)
            CFRunLoopAddSource(loop, source, mode)
            defer {
                CFMachPortInvalidate(port)
                CFRunLoopRemoveSource(loop, source, mode)
            }
            down.postToPid(pid)
            up.postToPid(pid)
            return receipt.wait(in: mode)
        }
    }
}

/// postToPid returns before Quartz finishes routing. If this helper exits then, the pair can disappear.
/// A receipt confirms routing, not what the app did. An incomplete pair is uncertain, never a retry.
final class FieldKeyReceipt {
    let tag = Int64.random(in: 1...Int64.max)
    private var down = false
    private(set) var complete = false

    func note(_ type: CGEventType, tag: Int64) {
        guard tag == self.tag else { return }
        if type == .keyDown { down = true }
        if type == .keyUp && down { complete = true }
    }

    func wait(in mode: CFRunLoopMode, timeout: TimeInterval = 1) -> AXError {
        let deadline = ProcessInfo.processInfo.systemUptime + timeout
        while !complete {
            let remaining = deadline - ProcessInfo.processInfo.systemUptime
            guard remaining > 0, CFRunLoopRunInMode(mode, remaining, true) == .handledSource else {
                return .cannotComplete
            }
        }
        return .success
    }
}

func matchesExpectedText(_ expected: String?, current: String?) -> Bool {
    guard let expected else { return true }
    return current?.utf8.elementsEqual(expected.utf8) == true
}

struct KeyRecipient: Equatable {
    let pid: pid_t
    let launch: Date
    let window: AXUIElement
}

func keyRecipient(_ element: AXUIElement, expected: String? = nil) -> KeyRecipient? {
    var pid: pid_t = 0
    guard AXUIElementGetPid(element, &pid) == .success, pid > 0,
          let app = NSRunningApplication(processIdentifier: pid), controllable(app), let launch = app.launchDate,
          let window = axElement(axValue(element, kAXWindowAttribute)),
          let focused = axElement(axValue(AXUIElementCreateApplication(pid), kAXFocusedWindowAttribute)),
          CFEqual(window, focused) else { return nil }
    // A subtree observation may start inside a protected control.
    var parent = element
    var depth = 0
    while !CFEqual(parent, window) {
        var owner: pid_t = 0
        guard depth < maximumObservationDepth, let next = axElement(axValue(parent, kAXParentAttribute)),
              AXUIElementGetPid(next, &owner) == .success, owner == pid,
              (try? safeRole(next)) != nil else { return nil }
        depth += 1
        parent = next
    }
    guard let role = try? safeRole(element), fieldRole(role),
          axBool(element, kAXEnabledAttribute), matchesExpectedText(expected, current: axString(element, kAXValueAttribute)),
          hasKeyboardFocus(element), !app.isTerminated,
          NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else { return nil }
    return KeyRecipient(pid: pid, launch: launch, window: window)
}

/// Why a key cannot reach a field now. It only says what is so: the caller chooses what to do about it.
func keyObstacle(app: String, front: String?, windowHasKeyboard: Bool, fieldHasKeyboard: Bool) -> String {
    guard let front else { return "Not sent: no app is in front, so the key would not reach \(app)." }
    if front != app { return "Not sent: \(app) is not in front, \(front) is. Keys go to the window in front." }
    if !windowHasKeyboard { return "Not sent: another window of \(app) is in front. Keys go to the window in front." }
    if !fieldHasKeyboard { return "Not sent: the field does not have the keyboard." }
    return "Not sent: the field does not accept keys now."
}

func keyObstacle(_ element: AXUIElement) -> String {
    var pid: pid_t = 0
    guard AXUIElementGetPid(element, &pid) == .success, let app = NSRunningApplication(processIdentifier: pid) else {
        return "Not sent: the field is gone."
    }
    let front = NSWorkspace.shared.frontmostApplication
    let name = app.localizedName ?? "that app"
    // Two copies of one app have the same name.
    let other = front.map { ($0.localizedName ?? "another app") + ($0.localizedName == app.localizedName ? " (another copy)" : "") }
    return keyObstacle(app: name, front: front?.processIdentifier == pid ? name : other,
                       windowHasKeyboard: axElement(axValue(element, kAXWindowAttribute)).map(isFrontWindow) ?? false,
                       fieldHasKeyboard: hasKeyboardFocus(element))
}

func deliverFieldKey<Recipient: Equatable>(_ recipient: Recipient, current: () -> Recipient?,
                                            authorizedSend: () throws -> AXError) throws -> AXError {
    guard current() == recipient else { throw stale }
    return try authorizedSend()
}

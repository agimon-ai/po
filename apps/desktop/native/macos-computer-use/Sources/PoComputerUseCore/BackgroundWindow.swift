import AppKit
import ApplicationServices
import Foundation

// A separate wire command prevents an older helper from treating a background request as
// an ordinary one. Only the host supplies the process generation and private AX fingerprint.
package struct BackgroundWindow: Decodable {
    package let target: Target
    let generation: Int?
    let fingerprint: String?
    let authorizationPath: String?
    package let request: OperationEnvelope.Request?

    package func verify() throws -> Int {
        guard AXIsProcessTrusted(), CGPreflightScreenCaptureAccess(),
              let running = NSRunningApplication(processIdentifier: target.processId), controllable(running),
              running.bundleIdentifier == target.bundleId, running.localizedName == target.applicationName,
              !running.isHidden, let launch = running.launchDate,
              windowTitle(target) == target.windowTitle else { throw changed }
        let instance = Int(launch.timeIntervalSince1970 * 1000)
        guard generation == nil || generation == instance else { throw changed }
        return instance
    }

    func authorized() throws {
        guard generation != nil, let authorizationPath,
              FileManager.default.fileExists(atPath: authorizationPath) else { throw rejected }
        _ = try verify()
    }

    package func observe() throws -> [String: JSONValue] {
        try authorized()
        guard let request else { throw rejected }
        let query = try ObservationQuery(root: request.root, label: request.label, role: request.role,
                                         offset: request.offset, limit: request.limit)
        // Do not enable enhanced UI or toggle application attributes to obtain a larger tree.
        let budget = AXResolution(deadline: .now() + .seconds(5)) {}
        return try AXResolution.$current.withValue(budget) {
            try semanticObservation(scope: .window(target), query: query, background: true)
        }
    }

    package func confirmObservation() throws { try authorized() }

    package func act() throws -> [String: JSONValue] {
        try authorized()
        guard let request, let kind = request.kind, let fingerprint, request.sensitiveBundleId == nil,
              let ref = request.elementRef, !ref.isEmpty, let action = SemanticKind(rawValue: kind),
              backgroundKinds.contains(action) else { throw refused("Not a background operation.") }
        var sent = false
        let budget = AXResolution(deadline: .now() + .seconds(3)) {}
        do {
            return try AXResolution.$current.withValue(budget) {
                let scope = ControlScope.window(target)
                let initial = try foreground(excluding: target.processId)
                let result = try semanticAction(scope: scope, request: request, fingerprint: fingerprint) { element, _, mutate in
                    // Check the exact recipient again after resolving its ancestors. A timeout, another
                    // process, a new dialog or an intervening edit must never turn into a blind write.
                    let (current, node) = try checkedControl(scope: scope, reference: ref, fingerprint: fingerprint, kind: action)
                    var pid: pid_t = 0
                    guard CFEqual(current, element), AXUIElementGetPid(element, &pid) == .success, pid == target.processId,
                          let window = axElement(axValue(element, kAXWindowAttribute)),
                          CFEqual(window, try targetElement(target)), !axBool(window, kAXMinimizedAttribute),
                          !axBool(window, kAXModalAttribute),
                          let contents = axValue(window, kAXChildrenAttribute) as? [AXUIElement],
                          !contents.contains(where: { axString($0, kAXRoleAttribute) == "AXSheet" }),
                          backgroundActions(node).contains(kind) else { throw rejected }
                    if action == .scroll {
                        guard let direction = request.direction, let amount = request.amount,
                              axActions(element).contains("AXScroll\(direction.capitalized)By\(amount.capitalized)") else {
                            throw refused("That scroll direction is unavailable in the background.")
                        }
                    }
                    try authorized()
                    guard try foreground(excluding: pid) == initial else { throw rejected }
                    try budget.admit()
                    sent = true
                    let outcome = mutate()
                    // The caller cannot see non-empty field values. Verify here, where the value
                    // is available, without returning it or attempting another write on failure.
                    if outcome == .success, action == .set_value {
                        guard let expected = request.value, axString(element, kAXValueAttribute) == expected else {
                            throw unconfirmed(.cannotComplete)
                        }
                    }
                    return outcome
                }
                // An application can still activate itself. Do not steal focus back or retry.
                guard (try? foreground(excluding: target.processId)) == initial else {
                    throw ProtocolError.coded("action_unconfirmed", "Focus changed during the background action. Stop and verify it.")
                }
                return result
            }
        } catch let error as ProtocolError where !sent && error.code == "fence_rejected" {
            throw ProtocolError.coded("stale_request", "The background target changed. Inspect it again. Nothing ran.")
        }
    }
}

func foreground(excluding target: pid_t) throws -> pid_t {
    var focusedPid: pid_t = 0
    guard let focused = axElement(axValue(AXUIElementCreateSystemWide(), kAXFocusedApplicationAttribute)),
          AXUIElementGetPid(focused, &focusedPid) == .success, focusedPid > 0,
          let front = NSWorkspace.shared.frontmostApplication, front.processIdentifier == focusedPid, focusedPid != target,
          front.isActive, controllable(front) else {
        throw refused("The app is in use or the foreground is unavailable. No background action was sent.")
    }
    return front.processIdentifier
}

// Do not translate a missing capability into a click, a focus change or simulated input.
private let backgroundKinds: Set<SemanticKind> = [.set_value, .expand, .collapse, .scroll]
func backgroundActions(_ node: [String: JSONValue]) -> [String] {
    guard node["secure"]?.value as? Bool == false, node["enabled"]?.value as? Bool == true,
          let role = node["role"]?.value as? String, let actions = node["actions"]?.value as? [JSONValue],
          node["bounds"] != nil, node["fingerprint"]?.value is String else { return [] }
    return actions.compactMap { item in
        guard let raw = item.value as? String, let kind = SemanticKind(rawValue: raw), backgroundKinds.contains(kind) else { return nil }
        if kind == .scroll { return role == "AXScrollArea" ? raw : nil }
        guard let label = node["label"]?.value as? String, !label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        if kind == .set_value {
            // The ordinary window surface hides field contents. Never replace text we did not show.
            guard ["AXTextField", "AXTextArea"].contains(role), node["value"]?.value as? String == "" else { return nil }
        } else {
            guard ["AXRow", "AXDisclosureTriangle", "AXGroup"].contains(role),
                  node["expanded"]?.value as? Int == (kind == .expand ? 0 : 1) else { return nil }
        }
        return raw
    }
}

func backgroundNode(_ node: [String: JSONValue]) -> [String: JSONValue] {
    var result = node.filter { ["ref", "label", "role", "enabled", "secure", "fingerprint"].contains($0.key) }
    result["actions"] = JSONValue(value: backgroundActions(node).map { JSONValue(value: $0) })
    return result
}

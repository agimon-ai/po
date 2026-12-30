import AppKit
import CryptoKit

// A parent chain, never siblings. Sorted JSON preserves field boundaries even for arbitrary AX labels.
func controlDigest(parent: String, node: [String: JSONValue]) throws -> String {
    let encoder = JSONEncoder()
    encoder.outputFormatting = .sortedKeys
    var fields = node
    for key in ["value", "focused", "identity"] { fields.removeValue(forKey: key) }
    fields["parent"] = JSONValue(value: parent)
    return SHA256.hash(data: try encoder.encode(fields)).map { String(format: "%02x", $0) }.joined()
}

// Never infer a binary state by truncating an NSNumber or treating an unknown string as false.
func binaryState(_ raw: CFTypeRef?) throws -> Int {
    if let number = raw as? NSNumber, number.doubleValue.isFinite {
        if number.compare(0) == .orderedSame { return 0 }
        if number.compare(1) == .orderedSame { return 1 }
    } else if let string = raw as? String {
        switch string.lowercased() {
        case "0", "false", "off", "unchecked": return 0
        case "1", "true", "on", "checked": return 1
        default: break
        }
    }
    throw rejected
}

func controlState(role: String, value: CFTypeRef?) throws -> JSONValue? {
    if ["AXCheckBox", "AXSwitch", "AXRadioButton", "AXToggleButton", "AXDisclosureTriangle"].contains(role) {
        return JSONValue(value: try binaryState(value))
    }
    guard let value else { return nil }
    if let string = value as? String { return JSONValue(value: "text:" + string) }
    if let number = value as? NSNumber, number.doubleValue.isFinite {
        return JSONValue(value: "number:" + number.stringValue)
    }
    throw rejected
}

private func stateAttribute(_ element: AXUIElement, _ name: String) throws -> CFTypeRef? {
    guard AXResolution.prepare(element) else { throw rejected }
    var value: CFTypeRef?
    switch AXUIElementCopyAttributeValue(element, name as CFString, &value) {
    case .success: guard let value else { throw rejected }; return value
    case .attributeUnsupported, .noValue: return nil
    default: throw rejected
    }
}

func liveControl(_ element: AXUIElement, ref: String, parent: String) throws -> [String: JSONValue] {
    let role = try safeRole(element)
    let label = firstName(axString(element, kAXTitleAttribute), axString(element, kAXDescriptionAttribute))
    var node = describe(element, ref: ref, role: role, label: label, secure: false)
    node["focused"] = JSONValue(value: axBool(element, kAXFocusedAttribute))
    if let frame = axFrame(element), !frame.isEmpty, !frame.isInfinite {
        node["bounds"] = JSONValue(value: ScreenBounds(frame))
    }
    for (key, attribute) in [("expanded", kAXExpandedAttribute), ("selected", kAXSelectedAttribute)] {
        if let raw = try stateAttribute(element, attribute) { node[key] = JSONValue(value: try binaryState(raw)) }
    }
    let rawValue = try stateAttribute(element, kAXValueAttribute)
    let state = try controlState(role: role, value: rawValue)
    node["value"] = (rawValue as? String ?? scrollPosition(role: role, value: rawValue))
        .map { JSONValue(value: String($0.prefix(2048))) }
    if state?.value is Int { node["state"] = state }
    var fields = node
    // Include untruncated scalar state in the digest, not in the public observation.
    fields["state"] = state
    fields["label"] = label.map { JSONValue(value: $0) }
    fields["nativeActions"] = JSONValue(value: axActions(element).sorted().map { JSONValue(value: $0) })
    node["fingerprint"] = JSONValue(value: try controlDigest(parent: parent, node: fields))
    return node
}

/// Some apps return an empty title and put the real name in the description.
func firstName(_ candidates: String?...) -> String? {
    candidates.lazy.compactMap { $0 }.first { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
}

/// A scroll bar reports its position as a number. Without it, a list that reuses its rows looks unchanged.
func scrollPosition(role: String, value: CFTypeRef?) -> String? {
    guard role == "AXScrollBar", let number = value as? NSNumber else { return nil }
    return String(format: "%.4f", number.doubleValue)
}

func checkedControl(scope: ControlScope, reference: String, fingerprint: String, kind: SemanticKind) throws -> (AXUIElement, [String: JSONValue]) {
    guard case .window = scope else { throw rejected }
    let (roots, signature) = try observationRoots(scope)
    guard var element = roots.first?.element else { throw rejected }
    var node = try liveControl(element, ref: "", parent: signature)
    var path: [String] = []
    for component in reference.split(separator: ".", omittingEmptySubsequences: false) {
        let items = children(element)
        guard let index = Int(component), items.indices.contains(index), path.count < maximumObservationDepth,
              let parent = node["fingerprint"]?.value as? String else { throw rejected }
        path.append(String(index))
        element = items[index]
        node = try liveControl(element, ref: path.joined(separator: "."), parent: parent)
    }
    try verifyActionTarget(node, fingerprint: fingerprint, kind: kind)
    return (element, node)
}

/// Scroll areas usually have no name. Every other action needs one the person can recognize.
func verifyActionTarget(_ node: [String: JSONValue], fingerprint: String, kind: SemanticKind) throws {
    let label = node["label"]?.value as? String ?? ""
    guard kind == .scroll || !label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
          node["bounds"] != nil, node["fingerprint"]?.value as? String == fingerprint else { throw rejected }
}

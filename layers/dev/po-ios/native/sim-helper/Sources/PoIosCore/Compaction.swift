import Foundation

/// One accessibility node as a backend reads it, before compaction. Frames are in screen points.
public struct RawNode: Sendable, Equatable {
  public var role: String
  public var label: String?
  public var value: String?
  public var identifier: String?
  public var x: Double
  public var y: Double
  public var width: Double
  public var height: Double
  public var enabled: Bool
  public var focused: Bool
  /// A secure text field: its value is never read or returned.
  public var secure: Bool
  public var children: [RawNode]

  public init(
    role: String, label: String? = nil, value: String? = nil, identifier: String? = nil,
    x: Double = 0, y: Double = 0, width: Double = 0, height: Double = 0,
    enabled: Bool = true, focused: Bool = false, secure: Bool = false, children: [RawNode] = []
  ) {
    self.role = role
    self.label = label
    self.value = value
    self.identifier = identifier
    self.x = x
    self.y = y
    self.width = width
    self.height = height
    self.enabled = enabled
    self.focused = focused
    self.secure = secure
    self.children = children
  }
}

/// Bounds the caller chose for one observation. `nil` is unlimited; nothing is trimmed unless asked.
public struct CompactLimits: Sendable, Equatable {
  public var maxElements: Int?
  /// Counts levels of emitted elements, so collapsed unlabeled containers never use it up.
  public var maxDepth: Int?
  public var maxScanned: Int?

  public init(maxElements: Int? = nil, maxDepth: Int? = nil, maxScanned: Int? = nil) {
    self.maxElements = maxElements
    self.maxDepth = maxDepth
    self.maxScanned = maxScanned
  }
}

public struct CompactElement: Sendable, Equatable {
  /// Raw child indexes from the root, such as `0.3.1`, so a path survives collapsed containers.
  public let path: String
  public let role: String
  public let label: String?
  public let value: String?
  public let identifier: String?
  public let x: Int
  public let y: Int
  public let width: Int
  public let height: Int
  public let enabled: Bool
  public let focused: Bool

  public func json() -> [String: Any] {
    var object: [String: Any] = [
      "path": path,
      "role": role,
      "frame": ["x": x, "y": y, "width": width, "height": height],
    ]
    if let label { object["label"] = label }
    if let value { object["value"] = value }
    if let identifier { object["id"] = identifier }
    if !enabled { object["enabled"] = false }
    if focused { object["focused"] = true }
    return object
  }
}

public struct CompactResult: Sendable, Equatable {
  public let elements: [CompactElement]
  public let truncated: Bool
}

/// Normalize Apple's AX role names before any backend decides whether reading a value is safe.
public func normalizedAccessibilityRole(_ role: String, subrole: String?) -> String {
  if role == "AXSecureTextField" || subrole == "AXSecureTextField" { return "SecureTextField" }
  return role.hasPrefix("AX") ? String(role.dropFirst(2)) : role
}

/// Roles a person can act on, kept even without a label.
let interactiveRoles: Set<String> = [
  "Button", "TextField", "SecureTextField", "SearchField", "TextView", "Switch", "Toggle", "Slider",
  "Stepper", "Link", "Cell", "Tab", "MenuItem", "Picker", "PickerWheel", "SegmentedControl", "Key",
]

func clip(_ text: String?) -> String? {
  guard let text else { return nil }
  let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
  return trimmed.isEmpty ? nil : trimmed
}

/// Keeps what a script needs to see and act: on-screen nodes only, unlabeled containers collapsed into their
/// children, secure values dropped, frames rounded to whole points. Text is never shortened. `truncated` is true
/// only when one of the caller's limits cut nodes.
public func compact(
  _ root: RawNode, screenWidth: Double, screenHeight: Double, limits: CompactLimits = CompactLimits()
) -> CompactResult {
  var elements: [CompactElement] = []
  var scanned = 0
  var truncated = false

  func visit(_ node: RawNode, path: String, depth: Int) {
    if let max = limits.maxElements, elements.count >= max { truncated = true; return }
    if let max = limits.maxScanned, scanned >= max { truncated = true; return }
    scanned += 1
    let onScreen =
      node.width > 0 && node.height > 0 && node.x < screenWidth && node.y < screenHeight
      && node.x + node.width > 0 && node.y + node.height > 0
    let label = clip(node.label)
    let value = node.secure ? nil : clip(node.value)
    let identifier = clip(node.identifier)
    let meaningful = label != nil || value != nil || identifier != nil || interactiveRoles.contains(node.role)
    let emitted = onScreen && meaningful
    if emitted {
      elements.append(
        CompactElement(
          path: path, role: node.role, label: label, value: value, identifier: identifier,
          x: Int(node.x.rounded()), y: Int(node.y.rounded()),
          width: Int(node.width.rounded()), height: Int(node.height.rounded()),
          enabled: node.enabled, focused: node.focused))
    }
    // Secure descendants may expose the same secret as text or labels. Never serialize them either.
    if node.secure { return }
    let childDepth = depth + (emitted ? 1 : 0)
    if let max = limits.maxDepth, childDepth > max {
      if !node.children.isEmpty { truncated = true }
      return
    }
    for (index, child) in node.children.enumerated() {
      visit(child, path: "\(path).\(index)", depth: childDepth)
    }
  }

  visit(root, path: "0", depth: 0)
  return CompactResult(elements: elements, truncated: truncated)
}

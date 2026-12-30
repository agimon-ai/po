import Foundation

public let maximumObservedElements = 500
/// Web pages nest far deeper than native windows.
public let maximumObservationDepth = 60
/// Largest recording the server accepts. A full Retina screen reaches it after about 17 minutes.
public let maximumRecordingBytes = 1024 * 1024 * 1024
/// Capture stops here, so finishing the file and mixing the microphone cannot push it over the limit.
public let recordingStopBytes = maximumRecordingBytes - 32 * 1024 * 1024

/// Every pixel of the screen, so text stays sharp. H.264 encodes at most 4096 x 2304, and only even sides.
public func recordingSize(width: Double, height: Double, scale: Double) -> (width: Int, height: Int) {
    let long = max(width, height, 1), short = max(min(width, height), 1)
    let fitted = min(max(scale, 1), 4096 / long, 2304 / short)
    func even(_ side: Double) -> Int { max(2, Int((side * fitted).rounded()) / 2 * 2) }
    return (even(width), even(height))
}

/// Screens hold still most of the time. The system default spends about three times this and fills the limit early.
public func recordingBitRate(width: Int, height: Int) -> Int {
    min(8_000_000, max(1_000_000, width * height * 4 / 3))
}
/// Elements one observation may walk before it stops and reports `truncated`; narrow with `root`, `label` or `role`.
public let maximumScannedElements = 2000

/// Apps a grant never reaches: where macOS keeps and asks for passwords.
/// ponytail: a fixed deny list. Codex makes this a per-bundle allow/deny policy (`computer_use.macos.bundle_ids`);
/// move it into the Desktop config when people need to fence off their own apps.
public let protectedBundleIds: Set<String> = [
    "com.apple.SecurityAgent", "com.apple.Passwords",
    "com.apple.keychainaccess", "com.apple.loginwindow", "com.apple.UserNotificationCenter",
]

public func controllableBundle(_ bundleId: String) -> Bool {
    !bundleId.isEmpty && !protectedBundleIds.contains { $0.caseInsensitiveCompare(bundleId) == .orderedSame }
}

/// What one observation looks at: a subtree, an optional label or role filter, and one page of the matches.
/// The query rides inside the snapshot id, so `act` re-runs exactly the page the caller saw.
public struct ObservationQuery: Codable, Equatable, Sendable {
    public let root: String?
    public let label: String?
    public let role: String?
    public let offset: Int?
    public let limit: Int?

    public init(root: String? = nil, label: String? = nil, role: String? = nil, offset: Int? = nil, limit: Int? = nil) throws {
        self.root = try root.map { try boundedString($0, maximum: 256, label: "root") }
        self.label = try label.map { try boundedString($0, maximum: 256, label: "label") }
        self.role = try role.map { try boundedString($0, maximum: 64, label: "role") }
        guard (0...maximumScannedElements).contains(offset ?? 0), (1...maximumObservedElements).contains(limit ?? 1) else {
            throw ProtocolError.invalid("offset or limit is outside its permitted bounds.")
        }
        self.offset = offset
        self.limit = limit
    }

    public var isEmpty: Bool { root == nil && label == nil && role == nil && offset == nil && limit == nil }
    public var filters: Bool { label != nil || role != nil }

    /// Role matches exactly, label as a substring, both ignoring case.
    public func matches(role candidateRole: String, label candidateLabel: String?) -> Bool {
        if let role, role.caseInsensitiveCompare(candidateRole) != .orderedSame { return false }
        guard let label else { return true }
        return candidateLabel?.range(of: label, options: [.caseInsensitive, .diacriticInsensitive]) != nil
    }

    public func snapshotId(hash: String) throws -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        return isEmpty ? hash : hash + "~" + (try encoder.encode(self)).base64EncodedString()
    }

    /// The query a snapshot id was taken with. Bounds are checked again: the id comes back from the caller.
    public static func of(snapshotId: String) throws -> ObservationQuery {
        let parts = snapshotId.split(separator: "~", maxSplits: 1).map(String.init)
        guard parts.count == 2 else { return try ObservationQuery() }
        guard let data = Data(base64Encoded: parts[1]),
              let query = try? JSONDecoder().decode(ObservationQuery.self, from: data) else {
            throw ProtocolError.coded("stale_request", "The semantic snapshot is stale.")
        }
        return try ObservationQuery(root: query.root, label: query.label, role: query.role, offset: query.offset, limit: query.limit)
    }
}

public struct Target: Codable, Equatable, Sendable {
    public let bundleId: String
    public let applicationName: String
    public let processId: Int32
    public let windowId: String
    public let windowTitle: String

    public init(bundleId: String, applicationName: String, processId: Int32, windowId: String, windowTitle: String) {
        self.bundleId = bundleId
        self.applicationName = applicationName
        self.processId = processId
        self.windowId = windowId
        self.windowTitle = windowTitle
    }
}

/// Only legacy grants admit the unpinned desktop.
public enum ControlScope: Equatable, Sendable {
    case window(Target)
    case display(PinnedDisplayTarget)
    case desktop
}

public struct ActivationEnvelope: Decodable, Sendable {
    public struct Payload: Decodable, Sendable {
        public let scope: ControlScope
        package let exclusiveControl: Bool
        private enum CodingKeys: String, CodingKey { case target, grantMode, execution, access }
        private struct DesktopTarget: Decodable { let scope: String }

        public init(scope: ControlScope) { self.scope = scope; exclusiveControl = true }

        public init(from decoder: Decoder) throws {
            let container = try decoder.container(keyedBy: CodingKeys.self)
            // One-shot commands cannot enforce a Live grant's session fences.
            guard !container.contains(.grantMode) else { throw rejected }
            // Legacy approvals without an access list include control. Background
            // execution has a separate command and can never authorize a key.
            let access = container.contains(.access) ? try container.decode([String].self, forKey: .access) : ["see", "control"]
            exclusiveControl = !container.contains(.execution) && access.contains("see") && access.contains("control")
            if let desktop = try? container.decode(DesktopTarget.self, forKey: .target), desktop.scope == "desktop" {
                scope = .desktop
            } else {
                scope = .window(try container.decode(Target.self, forKey: .target))
            }
        }
    }
    public let grantId: String
    /// Nil when access lasts until it is stopped.
    public let expiresAt: Int64?
    public let payload: Payload
}

public struct OperationEnvelope: Decodable, Sendable {
    public let activation: ActivationEnvelope.Payload
    public let authorizationPath: String
    public let request: Request
    public struct Request: Decodable, Sendable {
        public let includeScreenshot: Bool?
        public let root: String?
        public let label: String?
        public let role: String?
        public let offset: Int?
        public let limit: Int?
        public let kind: String?
        public let snapshotId: String?
        public let elementRef: String?
        public let value: String?
        public let text: String?
        public let key: String?
        /// Host-stamped approved recipient for sensitive input; never a model-selected target.
        public let sensitiveBundleId: String?
        public let direction: String?
        public let amount: String?
        /// A native accessibility action name for `perform`, such as `AXShowMenu`.
        public let action: String?
        /// A bundle id or an installed app name for `launch`.
        public let app: String?
    }
}

public func validateSensitiveRecipient(scope: ControlScope, expected: String, ownerBundleId: String?) throws {
    guard case .window(let target) = scope, target.bundleId == expected, ownerBundleId == expected else {
        throw ProtocolError.invalid("The sensitive input recipient changed.")
    }
}

public func boundedString(_ value: String, maximum: Int, label: String) throws -> String {
    guard !value.isEmpty, value.count <= maximum else { throw ProtocolError.invalid("\(label) is outside its permitted bounds.") }
    return value
}

public enum ProtocolError: Error, LocalizedError {
    case invalid(String)
    /// A failure raised before any dispatch that the broker may recover from; `code` is one of
    /// stale_request, unsupported_action.
    case coded(String, String)
    public var errorDescription: String? {
        switch self {
        case .invalid(let message): message
        case .coded(_, let message): message
        }
    }
    public var code: String? {
        switch self {
        case .invalid: nil
        case .coded(let code, _): code
        }
    }
}

public struct ScreenBounds: Codable, Equatable, Sendable {
    let x, y, width, height: Double
    var rect: CGRect { CGRect(x: x, y: y, width: width, height: height) }
    init(_ rect: CGRect) {
        x = rect.minX; y = rect.minY; width = rect.width; height = rect.height
    }
}

public struct PinnedDisplayTarget: Codable, Equatable, Sendable {
    let scope: String
    let displayId: UInt32
    let displayName: String
    let bounds: ScreenBounds
    let backingScaleFactor: Double
    let topologyFingerprint: String
}

enum CursorSpeed: String, Codable { case slow, normal, fast, instant }
struct Capabilities: Decodable, Sendable {
    let vision, control, hybridInput: Bool
}
struct LiveGrant: Decodable, Sendable {
    enum Retention: String, Decodable { case ephemeral, record }
    let grantId: String
    let requestId: String
    let expiresAt: Int64
    let capabilities: Capabilities
    let retention: Retention
    var streamApproved: Bool { retention == .record && capabilities.vision }
    let cursorSpeed: CursorSpeed
    let scope: ControlScope

    enum CodingKeys: String, CodingKey { case grantId, requestId, expiresAt, capabilities, retention, cursorSpeed, target, grantMode }
    enum TargetKey: String, CodingKey { case scope }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        grantId = try c.decode(String.self, forKey: .grantId)
        expiresAt = try c.decode(Int64.self, forKey: .expiresAt)
        requestId = try c.decode(String.self, forKey: .requestId)
        guard (1...128).contains(requestId.utf16.count) else { throw stale }
        capabilities = try c.decode(Capabilities.self, forKey: .capabilities)
        retention = try c.decode(Retention.self, forKey: .retention)
        cursorSpeed = try c.decode(CursorSpeed.self, forKey: .cursorSpeed)
        guard try c.decode(String.self, forKey: .grantMode) == "live_desktop",
              grantId.wholeMatch(of: /[a-zA-Z0-9-]{1,128}/) != nil,
              capabilities.vision || capabilities.control, !capabilities.hybridInput,
              retention == .ephemeral || capabilities.vision else { throw stale }
        let target = try c.nestedContainer(keyedBy: TargetKey.self, forKey: .target)
        switch try target.decodeIfPresent(String.self, forKey: .scope) {
        case "display" where !capabilities.control: scope = .display(try c.decode(PinnedDisplayTarget.self, forKey: .target))
        case "window", nil:
            let window = try c.decode(Target.self, forKey: .target)
            guard controllableBundle(window.bundleId) else { throw stale }
            scope = .window(window)
        default: throw stale
        }
    }
}

let stale = ProtocolError.coded("stale_request", "The request is not current.")
package let gone = ProtocolError.coded("stale_request", "That window is closed or has changed. Choose another target.")
/// Nothing was sent to the app, so access continues and the model can choose something else.
package func refused(_ message: String) -> ProtocolError { .coded("unsupported_action", message) }
let rejected = ProtocolError.coded("fence_rejected", "The live target could not be verified.")
let lost = ProtocolError.coded("permission_lost", "Required permission unavailable.")
let drift = ProtocolError.coded("display_changed", "Display configuration changed.")
let uncertain = ProtocolError.coded("filter_uncertain", "Capture exclusion unconfirmed.")
let changed = ProtocolError.coded("target_changed", "Window identity changed.")

enum SemanticKind: String, CaseIterable {
    case press, set_value, type, key_press, focus, expand, collapse, toggle, check, uncheck, select, scroll, scroll_to, perform, launch
    case enter_fullscreen, exit_fullscreen
    func allowed(in scope: ControlScope, exclusiveControl: Bool = false) -> Bool {
        switch self {
        case .key_press:
            guard exclusiveControl else { return false }
            switch scope {
            case .desktop: return true
            case .window(let target): return controllableBundle(target.bundleId) && target.processId > 0
            case .display: return false
            }
        case .launch, .enter_fullscreen, .exit_fullscreen: return scope == .desktop
        default: return true
        }
    }
}

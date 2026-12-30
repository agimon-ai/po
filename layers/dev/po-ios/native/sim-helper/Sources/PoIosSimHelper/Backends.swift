import CoreGraphics
import Darwin
import Foundation
import ObjectiveC
import PoIosCore

/// Reads one simulator's accessibility tree, in top-left-origin screen points.
protocol AccessibilityBackend {
  func observe(udid: String, deviceSet: String, developerDir: String, limits: CompactLimits) throws -> (root: RawNode, width: Double, height: Double, truncated: Bool)
  func inputTarget(udid: String, deviceSet: String, developerDir: String) throws -> String
}

protocol TouchBackend {
  func perform(udid: String, deviceSet: String, developerDir: String, action: [String: Any]) throws
}

private struct UnavailableBackend: AccessibilityBackend, TouchBackend {
  let reason: String

  func observe(udid: String, deviceSet: String, developerDir: String, limits: CompactLimits) throws -> (root: RawNode, width: Double, height: Double, truncated: Bool) {
    throw PrivateApis.unavailable(reason)
  }

  func inputTarget(udid: String, deviceSet: String, developerDir: String) throws -> String {
    throw PrivateApis.unavailable(reason)
  }

  func perform(udid: String, deviceSet: String, developerDir: String, action: [String: Any]) throws {
    throw PrivateApis.unavailable(reason)
  }
}

/// Completion writes happen before semaphore.signal; successful wait is the only reader.
private final class NativeReply: @unchecked Sendable {
  var response: NSObject?
  var error: NSError?
}

/// The translator keeps its delegate weakly. SimulatorBackend owns this object for its entire lifetime.
private final class AccessibilityBridge: NSObject {
  var devices: [String: NSObject] = [:]
  var deadline = DispatchTime.now()
  var failure: HelperError?
  private let queue = DispatchQueue(label: "po.ios.accessibility.completions")

  func check() throws {
    if let failure { throw failure }
    if DispatchTime.now() >= deadline { throw PrivateApis.unavailable("Simulator accessibility request timed out.") }
  }

  @objc(accessibilityTranslationDelegateBridgeCallbackWithToken:)
  func callback(_ token: NSString) -> AnyObject {
    let callback: @convention(block) (NSObject) -> NSObject? = { [self] request in
      do {
        try check()
        guard let device = devices[token as String] else { throw PrivateApis.unavailable("Unknown accessibility token.") }
        let reply = NativeReply()
        let semaphore = DispatchSemaphore(value: 0)
        // Apple SimulatorKit passes the request object directly and receives one response object.
        try PrivateApis.sendAccessibility(device, request: request, queue: queue) { response in
          reply.response = response
          semaphore.signal()
        }
        guard semaphore.wait(timeout: min(deadline, .now() + 2)) == .success else {
          throw PrivateApis.unavailable("The simulator did not answer its accessibility request.")
        }
        guard let response = reply.response else { throw PrivateApis.unavailable("The simulator returned no accessibility response.") }
        return response
      } catch {
        failure = (error as? HelperError) ?? PrivateApis.unavailable(error.localizedDescription)
        return nil
      }
    }
    return callback as AnyObject
  }

  @objc(accessibilityTranslationConvertPlatformFrameToSystem:withToken:)
  func convertFrame(_ frame: CGRect, token: NSString) -> CGRect {
    // No macOS window: keep the guest's top-left-origin points instead of mapping into desktop coordinates.
    frame
  }

  @objc(accessibilityTranslationRootParentWithToken:)
  func rootParent(_ token: NSString) -> AnyObject? { nil }
}

private struct SimulatorTarget {
  let device: NSObject
  let token: NSObject
  var hidClient: NSObject?
}

/// One serial request loop owns all state. Only completion boxes cross into the private callback queues.
private final class SimulatorBackend: AccessibilityBackend, TouchBackend {
  private let translator: NSObject
  private let bridge = AccessibilityBridge()
  private var targets: [String: SimulatorTarget] = [:]
  private let mouse: PrivateApis.MouseMessage
  private let keyboard: PrivateApis.KeyboardMessage
  private let button: PrivateApis.ButtonMessage
  private let hidQueue = DispatchQueue(label: "po.ios.hid.completions")

  init() throws {
    guard let translator = try PrivateApis.object(PrivateApis.classObject("AXPTranslator"), "sharedInstance") else {
      throw PrivateApis.unavailable("AXPTranslator returned no shared instance.")
    }
    self.translator = translator
    mouse = unsafeBitCast(try PrivateApis.symbol("IndigoHIDMessageForMouseNSEvent"), to: PrivateApis.MouseMessage.self)
    keyboard = unsafeBitCast(try PrivateApis.symbol("IndigoHIDMessageForKeyboardArbitrary"), to: PrivateApis.KeyboardMessage.self)
    button = unsafeBitCast(try PrivateApis.symbol("IndigoHIDMessageForButton"), to: PrivateApis.ButtonMessage.self)
    _ = try PrivateApis.classObject("SimulatorKit.SimDeviceLegacyHIDClient")
    if let protocolType = objc_getProtocol("AXPTranslationTokenDelegateHelper") {
      class_addProtocol(AccessibilityBridge.self, protocolType)
    } else { throw PrivateApis.unavailable("Missing AXPTranslationTokenDelegateHelper protocol.") }
    try PrivateApis.setBool(translator, "setSupportsDelegateTokens:", true)
    try PrivateApis.setObject(translator, "setBridgeTokenDelegate:", bridge)
    try PrivateApis.setBool(translator, "setAccessibilityEnabled:", true)
  }

  private func target(udid: String, deviceSet: String, developerDir: String) throws -> SimulatorTarget {
    let key = deviceSet + "/" + udid.uppercased()
    if let cached = targets[key] { return cached }
    let context = try PrivateApis.objectWithError(
      PrivateApis.classObject("SimServiceContext"), "sharedServiceContextForDeveloperDir:error:", developerDir as NSString)
    let set = try PrivateApis.objectWithError(context, "deviceSetWithPath:error:", deviceSet as NSString)
    guard let devices = try PrivateApis.object(set, "devicesByUDID") as? NSDictionary else {
      throw PrivateApis.unavailable("The simulator device set returned no devices.")
    }
    for case let device as NSObject in devices.allValues {
      guard let uuid = try PrivateApis.object(device, "UDID") as? NSUUID,
        uuid.uuidString.caseInsensitiveCompare(udid) == .orderedSame
      else { continue }
      guard let token = try PrivateApis.object(device, "accessibilityPlatformTranslationToken") as? NSString else {
        throw PrivateApis.unavailable("The simulator has no accessibility token.")
      }
      let target = SimulatorTarget(device: device, token: token)
      bridge.devices[token as String] = device
      targets[key] = target
      return target
    }
    throw PrivateApis.unavailable("The requested simulator is not in its supplied device set.")
  }

  func forget(udid: String) {
    for key in targets.keys.filter({ $0.hasSuffix("/" + udid.uppercased()) }) {
      if let token = targets[key]?.token as? String { bridge.devices.removeValue(forKey: token) }
      targets.removeValue(forKey: key)
    }
  }

  private func root(for target: SimulatorTarget, waitForApplication: Bool = false) throws -> (element: NSObject, screen: CGRect) {
    bridge.deadline = .now() + 10
    repeat {
      // A new app can have an AX object before its window has a nonzero frame.
      bridge.failure = nil
      if let translation = try PrivateApis.frontmost(translator, token: target.token),
        let element = try PrivateApis.object(translator, "macPlatformElementFromTranslation:", translation) {
        let screen = try PrivateApis.frame(element)
        try bridge.check()
        guard screen.width.isFinite, screen.height.isFinite, screen.width >= 0, screen.height >= 0,
          screen.width <= 10_000, screen.height <= 10_000
        else { throw PrivateApis.unavailable("The simulator returned an invalid screen frame: \(screen).") }
        if screen.width > 0, screen.height > 0 { return (element, screen) }
      }
      if !waitForApplication || DispatchTime.now() >= bridge.deadline {
        try bridge.check()
        throw PrivateApis.unavailable("The simulator's frontmost application has no ready screen frame.")
      }
      Thread.sleep(forTimeInterval: 0.1)
    } while true
  }

  private func bundleId(for target: SimulatorTarget) throws -> String {
    let element = try root(for: target).element
    guard let translation = try PrivateApis.object(element, "translation") else {
      throw PrivateApis.unavailable("The simulator cannot prove the foreground app identity for sensitive input.")
    }
    let pid = try PrivateApis.processId(translation)
    var path = [CChar](repeating: 0, count: 4 * Int(MAXPATHLEN))
    guard pid > 0, proc_pidpath(pid, &path, UInt32(path.count)) > 0 else {
      throw PrivateApis.unavailable("The simulator cannot identify the foreground app process.")
    }
    var app = URL(fileURLWithPath: String(decoding: path.prefix { $0 != 0 }.map { UInt8(bitPattern: $0) }, as: UTF8.self))
    while app.pathExtension != "app" && app.path != "/" { app.deleteLastPathComponent() }
    guard app.pathExtension == "app", let bundleId = Bundle(url: app)?.bundleIdentifier,
      bundleId.range(of: #"^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$"#, options: .regularExpression) != nil
    else { throw PrivateApis.unavailable("The simulator cannot prove the foreground app bundle identity.") }
    try bridge.check()
    return bundleId
  }

  func inputTarget(udid: String, deviceSet: String, developerDir: String) throws -> String {
    try bundleId(for: target(udid: udid, deviceSet: deviceSet, developerDir: developerDir))
  }

  func observe(udid: String, deviceSet: String, developerDir: String, limits: CompactLimits) throws -> (root: RawNode, width: Double, height: Double, truncated: Bool) {
    let target = try target(udid: udid, deviceSet: deviceSet, developerDir: developerDir)
    // Readiness waiting belongs to observation, never to an input operation's dispatch budget.
    let (element, screen) = try root(for: target, waitForApplication: true)
    var seen = Set<NSObject>()
    var scanned = 0
    var truncated = false
    // Only the caller's maxScanned bounds the read; the bridge deadline bounds its time.
    func read(_ element: NSObject) throws -> RawNode? {
      try bridge.check()
      // A node seen before is a cycle or a shared child, not something a limit cut.
      guard seen.insert(element).inserted else { return nil }
      scanned += 1
      func attribute(_ name: String) throws -> NSObject? {
        try bridge.check()
        let value = try PrivateApis.object(element, "accessibilityAttributeValue:", name as NSString)
        try bridge.check()
        return value
      }
      let role = normalizedAccessibilityRole(try attribute("AXRole") as? String ?? "Unknown", subrole: try attribute("AXSubrole") as? String)
      let secure = role == "SecureTextField"
      // Check the secure role before any value or value-derived label getter.
      let label = secure ? try attribute("AXTitle") as? String : try PrivateApis.object(element, "accessibilityLabel") as? String
      let value = secure ? nil : try attribute("AXValue")
      let scalarValue = (value as? String) ?? (value as? NSNumber)?.stringValue
      let identifier = try attribute("AXIdentifier") as? String
      let frame = try PrivateApis.frame(element)
      guard [frame.minX, frame.minY, frame.width, frame.height].allSatisfy({ $0.isFinite }) else {
        throw PrivateApis.unavailable("The simulator returned a non-finite element frame.")
      }
      let enabled = (try attribute("AXEnabled") as? NSNumber)?.boolValue ?? true
      let focused = (try attribute("AXFocused") as? NSNumber)?.boolValue ?? false
      var children: [RawNode] = []
      if !secure, let list = try attribute("AXChildren") as? [NSObject] {
        for child in list {
          if let max = limits.maxScanned, scanned >= max { truncated = true; break }
          if let child = try read(child) { children.append(child) }
        }
      }
      return RawNode(role: role, label: label, value: scalarValue, identifier: identifier,
        x: frame.minX, y: frame.minY, width: frame.width, height: frame.height,
        enabled: enabled, focused: focused, secure: secure, children: children)
    }
    guard let root = try read(element) else { throw PrivateApis.unavailable("The accessibility tree is empty.") }
    try bridge.check()
    return (root, screen.width, screen.height, truncated)
  }

  private func send(_ message: UnsafeMutableRawPointer?, client: NSObject, deadline: DispatchTime) throws {
    guard let message else { throw PrivateApis.unavailable("The simulator HID builder produced no event.") }
    if DispatchTime.now() >= deadline {
      free(message)
      throw PrivateApis.unavailable("Simulator input exceeded its deadline.")
    }
    let reply = NativeReply()
    let semaphore = DispatchSemaphore(value: 0)
    do {
      try PrivateApis.sendHID(client, message: message, queue: hidQueue) { error in
        reply.error = error
        semaphore.signal()
      }
    } catch { free(message); throw error }
    // A timed-out queued send must never execute after a successful forget/release. Exit, do not acknowledge it.
    guard semaphore.wait(timeout: min(deadline, .now() + 2)) == .success else { _exit(70) }
    if let error = reply.error { throw PrivateApis.unavailable("Simulator input failed: \(error.localizedDescription)") }
  }

  func perform(udid: String, deviceSet: String, developerDir: String, action: [String: Any]) throws {
    // Validate the entire text before acquiring a client or emitting any prefix of an unsupported string.
    let keystrokes = action["kind"] as? String == "type" ? try hidKeystrokes(action["text"] as? String ?? "") : []
    var target = try target(udid: udid, deviceSet: deviceSet, developerDir: developerDir)
    if target.hidClient == nil {
      target.hidClient = try PrivateApis.hidClient(target.device)
      targets[deviceSet + "/" + udid.uppercased()] = target
    }
    guard let client = target.hidClient else { throw PrivateApis.unavailable("No simulator HID client.") }
    let deadline = DispatchTime.now() + 10
    func key(_ usage: UInt32, down: Bool) throws {
      if let expected = action["expectedBundleId"] as? String, try bundleId(for: target) != expected {
        throw PrivateApis.unavailable("The sensitive input target app changed.")
      }
      try send(keyboard(usage, down ? 1 : 2), client: client, deadline: deadline)
    }
    func touch(_ point: CGPoint, phase: UInt64, size: CGSize) throws {
      var point = point
      try send(mouse(&point, nil, 50, phase, size, 0), client: client, deadline: deadline)
    }
    switch action["kind"] as? String {
    case "type":
      for stroke in keystrokes {
        if stroke.shift { try key(225, down: true) }
        do {
          try key(stroke.usage, down: true)
          try key(stroke.usage, down: false)
        } catch {
          if stroke.shift { try? key(225, down: false) }
          throw error
        }
        if stroke.shift { try key(225, down: false) }
      }
    case "tap", "swipe":
      let screen = try root(for: target).screen
      let size = screen.size
      // Live trials found no identity or rotated mapping that reached a landscape interface. Refuse rather than acknowledge lost input.
      guard size.width <= size.height else {
        throw PrivateApis.unavailable("Simulator touch input has no confirmed mapping for a landscape interface.")
      }
      func point(_ object: [String: Any]) throws -> CGPoint {
        guard let x = object["x"] as? Double, let y = object["y"] as? Double,
          x >= 0, y >= 0, x < size.width, y < size.height
        else { throw HelperError("IOS_INVALID_ARGUMENT", "Touch coordinates are outside the simulator screen.") }
        return CGPoint(x: x, y: y)
      }
      let isTap = action["kind"] as? String == "tap"
      let from = try point(isTap ? action : action["from"] as? [String: Any] ?? [:])
      let to = try point(isTap ? action : action["to"] as? [String: Any] ?? [:])
      let duration = isTap ? 0.05 : (action["durationMs"] as? Double ?? 0) / 1000
      let steps = isTap ? 1 : max(1, Int(ceil(duration * 60)))
      try touch(from, phase: 1, size: size)
      for step in 1...steps {
        Thread.sleep(forTimeInterval: duration / Double(steps))
        let progress = Double(step) / Double(steps)
        let next = CGPoint(x: from.x + (to.x - from.x) * progress, y: from.y + (to.y - from.y) * progress)
        try touch(next, phase: step == steps ? 2 : 6, size: size)
      }
    case "button":
      // SimulatorKit maps the internal display's home/power consumer events to these button codes.
      let usages: [String: UInt32] = ["home": 0, "lock": 1]
      guard let name = action["button"] as? String, let usage = usages[name] else {
        throw PrivateApis.unavailable("This simulator hardware button has no confirmed HID mapping.")
      }
      try send(button(usage, 1, 51), client: client, deadline: deadline)
      Thread.sleep(forTimeInterval: 0.05)
      try send(button(usage, 2, 51), client: client, deadline: deadline)
    default: throw HelperError("IOS_INVALID_ARGUMENT", "Unknown action kind.")
    }
  }
}

struct Backends {
  let accessibility: AccessibilityBackend
  let touch: TouchBackend
  let missing: [String]
  private let native: SimulatorBackend?

  func forget(udid: String) { native?.forget(udid: udid) }

  static func make(developerDir: String) -> Backends {
    let unloaded = PrivateApis.load(developerDir: developerDir).map { "framework:\($0)" }
    do {
      guard unloaded.isEmpty else { throw PrivateApis.unavailable(unloaded.joined(separator: "; ")) }
      let native = try SimulatorBackend()
      return Backends(accessibility: native, touch: native, missing: ["unicodeText", "landscapeTouch", "button:siri", "button:volumeUp", "button:volumeDown"], native: native)
    } catch {
      let failure = UnavailableBackend(reason: (error as? HelperError)?.message ?? error.localizedDescription)
      return Backends(accessibility: failure, touch: failure, missing: ["accessibility", "touch"] + unloaded, native: nil)
    }
  }
}

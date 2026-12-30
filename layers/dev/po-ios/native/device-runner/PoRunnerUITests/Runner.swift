import Foundation
import Network
import XCTest

/// XCUIElement.ElementType raw values from Apple's public XCUIElementTypes.h, named as the simulator AX roles are.
private let roleNames = [
  "Any", "Other", "Application", "Group", "Window", "Sheet", "Drawer", "Alert", "Dialog", "Button", "RadioButton",
  "RadioGroup", "CheckBox", "DisclosureTriangle", "PopUpButton", "ComboBox", "MenuButton", "ToolbarButton", "Popover",
  "Keyboard", "Key", "NavigationBar", "TabBar", "TabGroup", "Toolbar", "StatusBar", "Table", "TableRow", "TableColumn",
  "Outline", "OutlineRow", "Browser", "CollectionView", "Slider", "PageIndicator", "ProgressIndicator",
  "ActivityIndicator", "SegmentedControl", "Picker", "PickerWheel", "Switch", "Toggle", "Link", "Image", "Icon",
  "SearchField", "ScrollView", "ScrollBar", "StaticText", "TextField", "SecureTextField", "DatePicker", "TextView",
  "Menu", "MenuItem", "MenuBar", "MenuBarItem", "Map", "WebView", "IncrementArrow", "DecrementArrow", "Timeline",
  "RatingIndicator", "ValueIndicator", "SplitGroup", "Splitter", "RelevanceIndicator", "ColorWell", "HelpTag", "Matte",
  "DockItem", "Ruler", "RulerMarker", "Grid", "LevelIndicator", "Cell", "LayoutArea", "LayoutItem", "Handle", "Stepper",
  "Tab", "TouchBar", "StatusItem",
]

private let springboard = "com.apple.springboard"

/// Status lines on stdout, which xcodebuild relays to the host; the host waits for `po-runner: listener ready`.
private func say(_ message: String) {
  print("po-runner: \(message)")
  fflush(stdout)
}

/// The phone's IPv4 and IPv6 interface addresses, printed so the host knows where the listener can be reached.
private func interfaceAddresses() -> [String] {
  var first: UnsafeMutablePointer<ifaddrs>?
  guard getifaddrs(&first) == 0 else { return [] }
  defer { freeifaddrs(first) }
  var found: [String] = []
  var cursor = first
  while let entry = cursor {
    cursor = entry.pointee.ifa_next
    guard let address = entry.pointee.ifa_addr,
      address.pointee.sa_family == UInt8(AF_INET) || address.pointee.sa_family == UInt8(AF_INET6)
    else { continue }
    var host = [CChar](repeating: 0, count: Int(NI_MAXHOST))
    if getnameinfo(address, socklen_t(address.pointee.sa_len), &host, socklen_t(host.count), nil, 0, NI_NUMERICHOST) == 0 {
      found.append("\(String(cString: entry.pointee.ifa_name))=\(String(cString: host))")
    }
  }
  return found
}

private func rawNode(_ snapshot: XCUIElementSnapshot) -> RawNode {
  let type = Int(snapshot.elementType.rawValue)
  let secure = snapshot.elementType == .secureTextField
  let value: String? =
    secure ? nil : (snapshot.value as? String) ?? (snapshot.value as? NSNumber).map { $0.stringValue }
  return RawNode(
    role: type < roleNames.count ? roleNames[type] : "Other",
    label: snapshot.label, value: value, identifier: snapshot.identifier,
    x: snapshot.frame.minX, y: snapshot.frame.minY, width: snapshot.frame.width, height: snapshot.frame.height,
    enabled: snapshot.isEnabled, focused: snapshot.hasFocus, secure: secure,
    children: secure ? [] : snapshot.children.map(rawNode))
}

/// The phone side of Po's device runner: a UI test that serves the sim-helper line protocol until it is stopped.
/// It drops any connection that does not first send the run token.
final class PoRunnerTests: XCTestCase {
  private var issue: String?
  /// The app the last observe or action selected, or the home screen before any.
  private lazy var current = XCUIApplication(bundleIdentifier: springboard)

  /// XCUITest reports a failed interaction as a test issue. Keep it as the request's error instead of failing the run.
  override func record(_ issue: XCTIssue) {
    self.issue = issue.compactDescription
  }

  func testServe() throws {
    continueAfterFailure = true
    let environment = ProcessInfo.processInfo.environment
    guard let port = environment["PO_RUNNER_PORT"].flatMap(NWEndpoint.Port.init),
      let token = environment["PO_RUNNER_TOKEN"], token.count >= 32
    else {
      say("PO_RUNNER_PORT and PO_RUNNER_TOKEN are required.")
      return
    }
    // USB link-local only: never expose device control on the person's Wi-Fi network.
    let addresses = interfaceAddresses()
    guard let host = addresses.compactMap({ $0.split(separator: "=").last.map(String.init) })
      .first(where: { $0.hasPrefix("169.254.") })
    else {
      say("no USB IPv4 link-local address; connect the phone by cable")
      return
    }
    let parameters = NWParameters.tcp
    parameters.allowLocalEndpointReuse = true
    parameters.requiredLocalEndpoint = .hostPort(host: NWEndpoint.Host(host), port: port)
    say("addresses \(addresses.joined(separator: " "))")
    let listener = try NWListener(using: parameters)
    let stopped = expectation(description: "listener stopped")
    listener.stateUpdateHandler = { state in
      say("listener \(state)")
      switch state {
      case .failed, .cancelled: stopped.fulfill()
      default: break
      }
    }
    listener.newConnectionHandler = { [weak self] connection in self?.serve(connection, token: token) }
    // Every callback runs on the main queue, where XCUITest must be driven; wait(for:) keeps that queue turning.
    listener.start(queue: .main)
    wait(for: [stopped], timeout: 7 * 24 * 3600)
  }

  private func serve(_ connection: NWConnection, token: String) {
    var buffer = Data()
    var authorized = false
    func receive() {
      connection.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { [weak self] data, _, complete, error in
        guard let self else { return }
        if let data { buffer.append(data) }
        while let newline = buffer.firstIndex(of: 0x0A) {
          let line = String(decoding: buffer[buffer.startIndex..<newline], as: UTF8.self)
          buffer.removeSubrange(buffer.startIndex...newline)
          if !authorized {
            guard line == token else {
              connection.cancel()
              return
            }
            authorized = true
            continue
          }
          connection.send(content: Data((self.handle(line) + "\n").utf8), completion: .idempotent)
        }
        // A request line is small; anything this long without a newline is not Po.
        if complete || error != nil || buffer.count > 1_048_576 {
          connection.cancel()
          return
        }
        receive()
      }
    }
    connection.start(queue: .main)
    receive()
  }

  private func handle(_ line: String) -> String {
    let request: Request
    do {
      request = try parseRequest(line)
    } catch let error as HelperError {
      return encodeError(id: requestId(line), error: error)
    } catch {
      return encodeError(id: requestId(line), error: HelperError("IOS_INVALID_ARGUMENT", "\(error)"))
    }
    guard request.version == protocolVersion else {
      return encodeError(id: request.id, error: HelperError("IOS_HELPER_UNAVAILABLE", "Runner protocol mismatch."))
    }
    issue = nil
    do {
      let result = try perform(request)
      if let issue { throw HelperError("IOS_COMMAND_FAILED", issue) }
      return encodeReply(id: request.id, result: result, maxBytes: request.params["maxReplyBytes"] as? Int)
    } catch let error as HelperError {
      return encodeError(id: request.id, error: error)
    } catch {
      return encodeError(id: request.id, error: HelperError("IOS_COMMAND_FAILED", issue ?? "\(error)"))
    }
  }

  private func perform(_ request: Request) throws -> Any {
    switch request.op {
    case "probe":
      return ["protocolVersion": protocolVersion, "missing": ["button.home", "button.lock", "button.siri"]]
    case "observe":
      return try observe(request.params["bundleIds"] as? [String] ?? [], limits: compactLimits(request.params))
    case "inputTarget":
      let apps = request.params["bundleIds"] as? [String] ?? []
      guard let bundleId = apps.first(where: { XCUIApplication(bundleIdentifier: $0).state == .runningForeground }) else {
        throw HelperError("IOS_HELPER_UNAVAILABLE", "The runner cannot identify an approved foreground app.")
      }
      return ["bundleId": bundleId]
    case "act":
      try validateAction(request.params)
      // Choosing the target app needs no tree read, so a coordinate action works on any screen size.
      current = select(request.params["bundleIds"] as? [String] ?? [])
      if let expected = request.params["expectedBundleId"] as? String {
        let candidate = XCUIApplication(bundleIdentifier: expected)
        guard (request.params["bundleIds"] as? [String] ?? []).contains(expected),
          candidate.state == .runningForeground
        else { throw HelperError("IOS_HELPER_UNAVAILABLE", "The sensitive input target app changed.") }
        current = candidate
      }
      try act(request.params)
      return [String: Any]()
    case "forget":
      current = XCUIApplication(bundleIdentifier: springboard)
      return [String: Any]()
    default:
      throw HelperError("IOS_INVALID_ARGUMENT", "Unknown op \(request.op).")
    }
  }

  /// The first of the given apps that is in the foreground, else the home screen. There is no public API for the
  /// frontmost app, so an app Po did not launch reads as the home screen.
  private func select(_ bundleIds: [String]) -> XCUIApplication {
    bundleIds.lazy.map(XCUIApplication.init(bundleIdentifier:)).first { $0.state == .runningForeground }
      ?? XCUIApplication(bundleIdentifier: springboard)
  }

  private func observe(_ bundleIds: [String], limits: CompactLimits) throws -> [String: Any] {
    current = select(bundleIds)
    let snapshot = try current.snapshot()
    let screen = snapshot.frame
    let result = compact(rawNode(snapshot), screenWidth: screen.width, screenHeight: screen.height, limits: limits)
    return [
      "screen": ["width": Int(screen.width.rounded()), "height": Int(screen.height.rounded())],
      "elements": result.elements.map { $0.json() },
      "truncated": result.truncated,
    ]
  }

  private func point(_ object: Any?) -> XCUICoordinate {
    let values = object as? [String: Any] ?? [:]
    return current.coordinate(withNormalizedOffset: CGVector(dx: 0, dy: 0))
      .withOffset(CGVector(dx: values["x"] as? Double ?? 0, dy: values["y"] as? Double ?? 0))
  }

  private func act(_ action: [String: Any]) throws {
    switch action["kind"] as? String {
    case "tap":
      point(action).tap()
    case "swipe":
      let from = point(action["from"])
      let to = point(action["to"])
      let seconds = max((action["durationMs"] as? Double ?? 300) / 1000, 0.05)
      let dx = to.screenPoint.x - from.screenPoint.x
      let dy = to.screenPoint.y - from.screenPoint.y
      let velocity = XCUIGestureVelocity(max((dx * dx + dy * dy).squareRoot() / seconds, 1))
      from.press(forDuration: 0.05, thenDragTo: to, withVelocity: velocity, thenHoldForDuration: 0)
    case "type":
      current.typeText(action["text"] as? String ?? "")
    case "button":
      switch action["button"] as? String {
      // The public home press ACKed without navigating on the tested phone. Fail rather than promise it worked.
      // Use an explicit bottom-edge swipe when the person wants to leave an app.
      case "volumeUp": XCUIDevice.shared.press(.volumeUp)
      case "volumeDown": XCUIDevice.shared.press(.volumeDown)
      default:
        throw HelperError("IOS_HELPER_UNAVAILABLE", "XCUITest has no public way to press that button on a phone.")
      }
    default:
      break
    }
  }
}

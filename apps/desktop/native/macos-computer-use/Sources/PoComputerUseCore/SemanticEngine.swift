import AppKit
import ApplicationServices
import Foundation

package struct JSONValue: Encodable {
    package init(value: Any) { self.value = value }
    package let value: Any
    package func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch value {
        case let value as String: try container.encode(value)
        case let value as ScreenBounds: try container.encode(value)
        case let value as Int: try container.encode(value)
        case let value as Bool: try container.encode(value)
        case let value as [JSONValue]: try container.encode(value)
        case let value as [String: JSONValue]: try container.encode(value)
        default: try container.encodeNil()
        }
    }
}

func axValue(_ element: AXUIElement, _ attribute: String) -> CFTypeRef? {
    var value: CFTypeRef?
    guard AXResolution.prepare(element), AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success else { return nil }
    return value
}

/// Several attributes in one round trip. One that the element does not report is left out.
func axValues(_ element: AXUIElement, _ attributes: [String]) -> [String: CFTypeRef] {
    var raw: CFArray?
    guard AXResolution.prepare(element),
          AXUIElementCopyMultipleAttributeValues(element, attributes as CFArray, AXCopyMultipleAttributeOptions(), &raw) == .success,
          let values = raw as? [CFTypeRef], values.count == attributes.count else { return [:] }
    var found: [String: CFTypeRef] = [:]
    for (attribute, value) in zip(attributes, values) {
        // What is missing comes back as null, or as an error wrapped in a value.
        if CFGetTypeID(value) == CFNullGetTypeID() { continue }
        if CFGetTypeID(value) == AXValueGetTypeID(), AXValueGetType(value as! AXValue) == .axError { continue }
        found[attribute] = value
    }
    return found
}

func axString(_ element: AXUIElement, _ attribute: String) -> String? { axValue(element, attribute) as? String }

func axBool(_ element: AXUIElement, _ attribute: String) -> Bool {
    (axValue(element, attribute) as? NSNumber)?.boolValue == true
}

/// The app was asked and did not say yes. Opening a dialog often looks like this, so it must not end access.
package func unconfirmed(_ result: AXError) -> ProtocolError {
    .coded("action_unconfirmed", "The app did not confirm the action (AX error \(result.rawValue)). It may still have worked. Read the screen before doing anything else.")
}

/// Dock icons report no enabled state at all, which is not the same as disabled. An unreadable element stays disabled.
package func reportsEnabled(status: AXError, value: Any?) -> Bool {
    switch status {
    case .success: (value as? NSNumber)?.boolValue == true
    case .noValue, .attributeUnsupported: true
    default: false
    }
}

func axEnabled(_ element: AXUIElement) -> Bool {
    var value: CFTypeRef?
    guard AXResolution.prepare(element) else { return false }
    let status = AXUIElementCopyAttributeValue(element, kAXEnabledAttribute as CFString, &value)
    return reportsEnabled(status: status, value: value)
}

/// Pressing a Dock icon opens its app, so it follows the same deny list as launching.
/// Folders, the Bin and minimized windows name no app.
package func dockItemAllowed(_ url: URL?) -> Bool {
    guard let url, let bundleId = Bundle(url: url)?.bundleIdentifier else { return true }
    return controllableBundle(bundleId)
}

func axFrame(_ element: AXUIElement) -> CGRect? {
    guard let positionValue = axValue(element, kAXPositionAttribute),
          let sizeValue = axValue(element, kAXSizeAttribute),
          CFGetTypeID(positionValue) == AXValueGetTypeID(),
          CFGetTypeID(sizeValue) == AXValueGetTypeID() else { return nil }
    var position = CGPoint.zero
    var size = CGSize.zero
    guard AXValueGetValue(positionValue as! AXValue, .cgPoint, &position),
          AXValueGetValue(sizeValue as! AXValue, .cgSize, &size) else { return nil }
    return CGRect(origin: position, size: size)
}

func axActions(_ element: AXUIElement) -> [String] {
    var names: CFArray?
    guard AXResolution.prepare(element), AXUIElementCopyActionNames(element, &names) == .success else { return [] }
    return names as? [String] ?? []
}

/// Which accessibility window a listed window is. Its place on the screen decides, because apps such as Chrome add
/// their own name and profile to one title and not the other. The title only separates windows in the same place.
package func windowIndex(title: String, frame: CGRect, among windows: [(title: String?, frame: CGRect?)]) -> Int? {
    let placed = windows.indices.filter { index in
        guard let candidate = windows[index].frame else { return false }
        return abs(candidate.minX - frame.minX) <= 2 && abs(candidate.minY - frame.minY) <= 2 &&
            abs(candidate.width - frame.width) <= 2 && abs(candidate.height - frame.height) <= 2
    }
    if placed.count == 1 { return placed[0] }
    let titled = placed.filter { windows[$0].title?.hasPrefix(title) == true }
    return titled.count == 1 ? titled[0] : nil
}

func matchingWindow(_ windows: [AXUIElement], title: String, frame: CGRect) -> AXUIElement? {
    windowIndex(title: title, frame: frame, among: windows.map { (axString($0, kAXTitleAttribute), axFrame($0)) }).map { windows[$0] }
}

package func targetElement(_ target: Target) throws -> AXUIElement {
    guard AXIsProcessTrusted() else { throw ProtocolError.invalid("Accessibility permission is not granted.") }
    guard let windowNumber = UInt32(target.windowId) else { throw ProtocolError.invalid("The verified target window id is invalid.") }
    let windowInfo = CGWindowListCopyWindowInfo([.optionIncludingWindow, .excludeDesktopElements], CGWindowID(windowNumber)) as? [[String: Any]] ?? []
    guard windowInfo.count == 1,
          let current = windowInfo.first,
          current[kCGWindowOwnerPID as String] as? Int32 == target.processId,
          let bounds = current[kCGWindowBounds as String] as? NSDictionary,
          let expectedFrame = CGRect(dictionaryRepresentation: bounds) else {
        throw gone
    }
    // A browser window is renamed by every page it opens, so its number identifies it and not its title.
    let title = current[kCGWindowName as String] as? String ?? target.windowTitle
    guard let running = NSRunningApplication(processIdentifier: target.processId),
          running.bundleIdentifier == target.bundleId, running.localizedName == target.applicationName else {
        throw gone
    }
    publishPages([running])
    let app = AXUIElementCreateApplication(target.processId)
    guard let windows = axValue(app, kAXWindowsAttribute) as? [AXUIElement] else {
        throw gone
    }
    guard let window = matchingWindow(windows, title: title, frame: expectedFrame) else { throw gone }
    return window
}

package func discoverTargets() throws -> [[String: JSONValue]] {
    guard AXIsProcessTrusted() else { throw ProtocolError.invalid("Accessibility permission is not granted.") }
    guard CGPreflightScreenCaptureAccess() else { throw ProtocolError.invalid("Screen Recording permission is not granted.") }
    let info = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
    var seen = Set<String>()
    return info.compactMap { window in
        guard let pid = window[kCGWindowOwnerPID as String] as? Int32,
              let windowId = window[kCGWindowNumber as String] as? Int,
              let title = window[kCGWindowName as String] as? String, !title.isEmpty,
              let app = NSRunningApplication(processIdentifier: pid),
              let bundleId = app.bundleIdentifier, let name = app.localizedName,
              let bounds = window[kCGWindowBounds as String] as? NSDictionary,
              let frame = CGRect(dictionaryRepresentation: bounds),
              let axWindows = axValue(AXUIElementCreateApplication(pid), kAXWindowsAttribute) as? [AXUIElement],
              matchingWindow(axWindows, title: title, frame: frame) != nil,
              seen.insert("\(pid):\(windowId)").inserted else { return nil }
        return [
            "bundleId": JSONValue(value: bundleId), "applicationName": JSONValue(value: name),
            "processId": JSONValue(value: Int(pid)), "windowId": JSONValue(value: String(windowId)),
            "windowTitle": JSONValue(value: title),
        ]
    }
}

func children(_ element: AXUIElement) -> [AXUIElement] { axValue(element, kAXChildrenAttribute) as? [AXUIElement] ?? [] }

func stableHash(_ value: String) -> String {
    var hash: UInt64 = 14_695_981_039_346_656_037
    for byte in value.utf8 { hash = (hash ^ UInt64(byte)) &* 1_099_511_628_211 }
    return String(hash, radix: 16)
}

func controllable(_ app: NSRunningApplication) -> Bool {
    guard let bundleId = app.bundleIdentifier, app.processIdentifier != getpid() else {
        return false
    }
    return controllableBundle(bundleId)
}

func axElement(_ value: CFTypeRef?) -> AXUIElement? {
    guard let value, CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
    return (value as! AXUIElement)
}

func windowTitle(_ target: Target) -> String? {
    guard let number = UInt32(target.windowId) else { return nil }
    let info = CGWindowListCopyWindowInfo([.optionIncludingWindow], CGWindowID(number)) as? [[String: Any]]
    return info?.first?[kCGWindowName as String] as? String
}

/// Chrome, Electron and other Chromium apps publish only their toolbar until an assistive tool asks for the page.
package func hidesPages(_ bundle: URL?) -> Bool {
    guard let frameworks = bundle?.appendingPathComponent("Contents/Frameworks"),
          let names = try? FileManager.default.contentsOfDirectory(atPath: frameworks.path) else { return false }
    return names.contains { name in
        name.hasSuffix(" Framework.framework") && FileManager.default.fileExists(
            atPath: frameworks.appendingPathComponent(name).appendingPathComponent("Helpers/chrome_crashpad_handler").path)
    }
}

private func hasPage(_ app: AXUIElement) -> Bool {
    var queue = axValue(app, kAXWindowsAttribute) as? [AXUIElement] ?? []
    var next = 0
    while next < queue.count, next < 400 {
        let element = queue[next]
        next += 1
        if axString(element, kAXRoleAttribute) == "AXWebArea" { return !children(element).isEmpty }
        queue += children(element)
    }
    return false
}

/// The helper runs once per request, so an app that was already asked is remembered on disk until it restarts.
private func pageMarker(_ app: NSRunningApplication) -> URL {
    let started = Int(app.launchDate?.timeIntervalSince1970 ?? 0)
    return FileManager.default.temporaryDirectory.appendingPathComponent("po-computer-use-page-\(app.processIdentifier)-\(started)")
}

/// Whether other windows hide this frame completely. A few points of it are enough to tell.
package func isCovered(_ frame: CGRect, by above: [CGRect]) -> Bool {
    let steps = 8
    return !above.isEmpty && !frame.isEmpty && (0...steps).allSatisfy { row in
        (0...steps).allSatisfy { column in
            let point = CGPoint(x: frame.minX + 1 + (frame.width - 2) * CGFloat(column) / CGFloat(steps),
                                y: frame.minY + 1 + (frame.height - 2) * CGFloat(row) / CGFloat(steps))
            return above.contains { $0.contains(point) }
        }
    }
}

package struct ScreenWindow {
    let pid: Int32, layer: Int, opaque: Bool, frame: CGRect
    package init(pid: Int32, layer: Int, opaque: Bool, frame: CGRect) {
        (self.pid, self.layer, self.opaque, self.frame) = (pid, layer, opaque, frame)
    }
}

/// Whether any window of this app can be seen. The windows are listed front to back.
/// Only ordinary windows count as hiding others: a floating one is often a see-through overlay.
package func canSee(_ pid: Int32, in windows: [ScreenWindow]) -> Bool {
    var above: [CGRect] = []
    for window in windows where window.layer >= 0 {
        if window.pid == pid, !isCovered(window.frame, by: above) { return true }
        if window.layer == 0, window.opaque { above.append(window.frame) }
    }
    return false
}

/// Chromium publishes no page while other windows hide all of an app's windows, so there is nothing to wait for.
/// It appears by itself once a window can be seen.
private func canShowPage(_ app: NSRunningApplication) -> Bool {
    let info = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
    return canSee(app.processIdentifier, in: info.compactMap { window in
        guard let pid = window[kCGWindowOwnerPID as String] as? Int32, let layer = window[kCGWindowLayer as String] as? Int,
              let bounds = window[kCGWindowBounds as String] as? NSDictionary,
              let frame = CGRect(dictionaryRepresentation: bounds) else { return nil }
        return ScreenWindow(pid: pid, layer: layer, opaque: window[kCGWindowAlpha as String] as? Double == 1, frame: frame)
    })
}

/// The app answers with an error and still publishes its page about two seconds later. A busy app can drop the request
/// while remembering it, so it is asked again from the start. Only the first look at an app waits for its page.
func publishPages(_ apps: [NSRunningApplication]) {
    // A Live request has its own short deadline.
    guard AXResolution.current == nil else { return }
    let attribute = "AXEnhancedUserInterface"
    func ask(_ app: AXUIElement) {
        if axBool(app, attribute) {
            AXUIElementSetAttributeValue(app, attribute as CFString, kCFBooleanFalse)
            usleep(200_000)
        }
        AXUIElementSetAttributeValue(app, attribute as CFString, kCFBooleanTrue)
    }
    var waiting: [AXUIElement] = []
    for app in apps where hidesPages(app.bundleURL) {
        let element = AXUIElementCreateApplication(app.processIdentifier)
        let windows = axValue(element, kAXWindowsAttribute) as? [AXUIElement] ?? []
        guard !windows.isEmpty, !hasPage(element) else { continue }
        let marker = pageMarker(app)
        let asked = (try? FileManager.default.attributesOfItem(atPath: marker.path))?[.modificationDate] as? Date
        if let asked, Date().timeIntervalSince(asked) < 30 { continue }
        ask(element)
        FileManager.default.createFile(atPath: marker.path, contents: nil, attributes: [.posixPermissions: 0o600])
        if asked == nil, canShowPage(app) { waiting.append(element) }
    }
    let start = Date()
    var retried = false
    while true {
        waiting.removeAll(where: hasPage)
        let elapsed = Date().timeIntervalSince(start)
        guard !waiting.isEmpty, elapsed < 8 else { return }
        if elapsed > 3.5, !retried {
            retried = true
            waiting.forEach(ask)
        }
        usleep(100_000)
    }
}

// Chrome inserts its suggestion popup at AXWindows[0]. Keep the focused browser
// first when assigning desktop roots so a scoped re-read still sees the toolbar.
// Never add a window that wasn't actually enumerated, or redirect a stale action.
func chromeWindowOrder<Window>(_ windows: [Window], focused: (Window) -> Bool) -> [Window] {
    guard let index = windows.firstIndex(where: focused), index != 0 else { return windows }
    var ordered = windows
    let browser = ordered.remove(at: index)
    ordered.insert(browser, at: 0)
    return ordered
}

typealias ObservationRoot = (id: String, label: String?, element: AXUIElement)

/// Everything a desktop grant observes: the Dock first, so launching from it stays one page away,
/// then app windows frontmost first, then the frontmost menu bar.
func desktopRoots() throws -> [ObservationRoot] {
    guard AXIsProcessTrusted() else { throw ProtocolError.invalid("Accessibility permission is not granted.") }
    var roots: [ObservationRoot] = []
    if let dock = NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.dock").first {
        roots.append(("dock", "Dock", AXUIElementCreateApplication(dock.processIdentifier)))
    }
    let info = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
    var processIds: [Int32] = []
    for window in info where window[kCGWindowLayer as String] as? Int == 0 {
        if let pid = window[kCGWindowOwnerPID as String] as? Int32, !processIds.contains(pid) { processIds.append(pid) }
    }
    publishPages(processIds.compactMap { NSRunningApplication(processIdentifier: $0) }.filter(controllable))
    for pid in processIds {
        guard let app = NSRunningApplication(processIdentifier: pid), controllable(app) else { continue }
        let application = AXUIElementCreateApplication(pid)
        var windows = axValue(application, kAXWindowsAttribute) as? [AXUIElement] ?? []
        if app.bundleIdentifier == "com.google.Chrome", windows.count > 1,
           let focused = axElement(axValue(application, kAXFocusedWindowAttribute)) {
            windows = chromeWindowOrder(windows) { CFEqual($0, focused) }
        }
        for (index, window) in windows.enumerated() where !axBool(window, kAXMinimizedAttribute) {
            let title = axString(window, kAXTitleAttribute) ?? "Window"
            roots.append(("\(pid)-\(index)", "\(app.localizedName ?? "Application"): \(title)", window))
        }
    }
    if let front = NSWorkspace.shared.frontmostApplication, controllable(front),
       let menuBar = axElement(axValue(AXUIElementCreateApplication(front.processIdentifier), kAXMenuBarAttribute)) {
        roots.append(("menubar", "\(front.localizedName ?? "Application") menu bar", menuBar))
    }
    return roots
}

/// The roots a grant reaches, with the signature its snapshot starts from. A window grant has one unnamed root.
func observationRoots(_ scope: ControlScope) throws -> (roots: [ObservationRoot], signature: String) {
    switch scope {
    case .window(let target):
        return ([("", nil, try targetElement(target))], "\(target.processId)|\(target.windowId)|\(target.windowTitle)")
    case .display(let pin):
        return (try pinnedRoots(pin), pin.topologyFingerprint + String(pin.displayId))
    case .desktop:
        return (try desktopRoots(), "desktop|\(NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0)")
    }
}

/// A reference carries what the caller saw, so an action can check its own element instead of the whole screen.
package func markedReference(_ path: String, window: String, role: String, label: String?) -> String {
    path + "@" + String(stableHash([window, role, label ?? ""].joined(separator: "\u{1F}")).suffix(8))
}

/// The window a root reference names. A popup renumbers the windows of its app, so the one that carries the same mark
/// wins. A page that changed its title keeps its number.
package func rootNamed(_ reference: String, in roots: [(id: String, label: String)]) -> String? {
    let id = plainReference(reference)
    guard roots.contains(where: { $0.id == id }) else { return nil }
    let mark = reference.split(separator: "@", maxSplits: 1).dropFirst().first
    guard let mark else { return id }
    let app = id.split(separator: "-").first
    return roots.first { root in
        root.id.split(separator: "-").first == app &&
            markedReference(root.id, window: root.label, role: kAXWindowRole, label: root.label).hasSuffix("@" + mark)
    }?.id ?? id
}

package func plainReference(_ reference: String) -> String {
    reference.split(separator: "@", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? ""
}

/// The element the caller saw. A clock, a video or a live call elsewhere on the screen is no reason to refuse it.
func markedElement(_ roots: [ObservationRoot], reference: String, desktop: Bool, allowWheel: Bool = false) throws -> (AXUIElement, [String: JSONValue]) {
    let path = plainReference(reference)
    let element = try resolve(roots, reference: path)
    let top = path.split(separator: ".").first.map(String.init) ?? ""
    let root = roots.first { $0.id == top }
    let role = axString(element, kAXRoleAttribute) ?? "unknown"
    let secure = secureRole(role, subrole: axString(element, kAXSubroleAttribute)) || axBool(element, "AXProtectedContent")
    let label = (path == top ? root?.label : nil) ??
        firstName(axString(element, kAXTitleAttribute), axString(element, kAXDescriptionAttribute))
    guard reference == markedReference(path, window: root?.label ?? "", role: role, label: label) else {
        throw ProtocolError.coded("stale_request", "That element changed or moved. Read the screen again.")
    }
    return (element, describe(element, ref: reference, role: role, label: label, secure: secure,
                              desktopRoot: desktop && path == top && root != nil, allowWheel: allowWheel))
}

/// Walks a reference down from the grant's roots. Every element a grant reaches is under one of them.
func resolve(_ roots: [ObservationRoot], reference: String) throws -> AXUIElement {
    var components = reference.split(separator: ".").map(String.init)
    var element: AXUIElement
    if let window = roots.first, roots.count == 1, window.id.isEmpty {
        element = window.element
    } else {
        guard let rootId = components.first, let root = roots.first(where: { $0.id == rootId }) else {
            throw ProtocolError.coded("stale_request", "The semantic element reference is stale.")
        }
        element = root.element
        components.removeFirst()
    }
    for component in components {
        guard !secureRole(axString(element, kAXRoleAttribute) ?? "", subrole: axString(element, kAXSubroleAttribute)),
              !axBool(element, "AXProtectedContent") else { throw refused("Po does not act inside a password field.") }
        let descendants = children(element)
        guard let index = Int(component), descendants.indices.contains(index) else {
            throw ProtocolError.coded("stale_request", "The semantic element reference is stale.")
        }
        element = descendants[index]
    }
    return element
}

package func semanticObservation(scope: ControlScope, query: ObservationQuery, pin: PinnedDisplayTarget? = nil, background: Bool = false,
                                 exclusiveControl: Bool = false,
                                 observedKey: ((String, AXUIElement, String?) -> Void)? = nil) throws -> [String: JSONValue] {
    // A Live fingerprint needs every ancestor, including secure-field checks. Subtree
    // queries remain ordinary-only until the full chain can be proven for each root.
    if (pin != nil || background), query.root != nil {
        throw ProtocolError.invalid("Use the full window or display. Omit root.")
    }
    var (roots, signature) = try observationRoots(scope)
    let windowSignature = signature
    var identities: [String: [String: JSONValue]] = [:]
    if let pin {
        for root in roots {
            var pid: Int32 = 0
            guard AXUIElementGetPid(root.element, &pid) == .success,
                  let app = NSRunningApplication(processIdentifier: pid), controllable(app),
                  let bundle = app.bundleIdentifier, let launched = app.launchDate else { throw changed }
            let id: String
            if case .window(let target) = scope { id = target.windowId } else { id = root.id }
            identities[root.id] = ["processId": JSONValue(value: Int(pid)), "bundleId": JSONValue(value: bundle),
                "windowId": JSONValue(value: id), "displayId": JSONValue(value: Int(pin.displayId)),
                "topologyFingerprint": JSONValue(value: pin.topologyFingerprint),
                "targetGeneration": JSONValue(value: Int(launched.timeIntervalSince1970 * 1000))]
        }
    }
    let windows = Dictionary(roots.map { ($0.id, $0.label ?? "") }, uniquingKeysWith: { first, _ in first })
    var wholeWindow = query.root == nil
    if let reference = query.root {
        if let id = rootNamed(reference, in: roots.map { ($0.id, $0.label ?? "") }), let root = roots.first(where: { $0.id == id }) {
            roots = [root]
            wholeWindow = true
        } else {
            let root = plainReference(reference)
            roots = [(root, nil, try resolve(roots, reference: root))]
        }
    }
    let offset = query.offset ?? 0
    let limit = query.limit ?? maximumObservedElements
    var nodes: [[String: JSONValue]] = []
    var matched = 0
    var scanned = 0
    var hidden = 0
    var truncated = false
    var hasMore = false
    // With several roots, one busy window may use at most half the scan so the rest stay reachable.
    let rootBudget = roots.count > 1 ? maximumScannedElements / 2 : maximumScannedElements
    // Everything is on one list, so content scrolled out of a window would crowd out what the person sees.
    // A label, a role or an element inside the window still finds it.
    let onlyVisible = exclusiveControl && pin == nil && !background && wholeWindow && !query.filters
    func visit(_ element: AXUIElement, path: [String], depth: Int, rootLabel: String?, budget: Int, parent: String, window: CGRect?) {
        guard !hasMore else { return }
        guard scanned < budget else { truncated = true; return }
        guard depth <= maximumObservationDepth else { truncated = true; return }
        if depth > 0, let window, let frame = axFrame(element) {
            if scrolledAway(frame, from: window) { return }
            if squashed(frame), !(fieldRole(axString(element, kAXRoleAttribute) ?? "") && hasKeyboardFocus(element)) {
                hidden += 1
                guard hidden < maximumScannedElements * 2 else { truncated = true; return }
                // Its children can still be visible, so only this element is left out.
                guard !secureRole(axString(element, kAXRoleAttribute) ?? "", subrole: axString(element, kAXSubroleAttribute)),
                      !axBool(element, "AXProtectedContent") else { return }
                let inside = children(element).prefix(100)
                // A section whose first and last parts are gone too is scrolled out as a whole.
                let gone = { (child: AXUIElement?) in
                    child.flatMap(axFrame).map { squashed($0) || scrolledAway($0, from: window) } ?? false
                }
                if gone(inside.first), gone(inside.last) { return }
                for (index, child) in inside.enumerated() {
                    visit(child, path: path + [String(index)], depth: depth + 1, rootLabel: nil, budget: budget,
                          parent: parent, window: window)
                }
                return
            }
        }
        scanned += 1
        let ref = path.joined(separator: ".")
        let live = pin != nil || background
        let control = live ? try? liveControl(element, ref: ref, parent: parent) : nil
        if live && control == nil { truncated = true; return }
        let role = axString(element, kAXRoleAttribute) ?? "unknown"
        let subrole = axString(element, kAXSubroleAttribute)
        let secure = secureRole(role, subrole: subrole) || axBool(element, "AXProtectedContent")
        let title = axString(element, kAXTitleAttribute)
        let label = rootLabel ?? firstName(title, axString(element, kAXDescriptionAttribute))
        let fieldValue = secure ? nil : axString(element, kAXValueAttribute)
        signature += "|\(ref)|\(role)|\(title ?? "")|\(secure ? "<secure>" : fieldValue ?? "")|\(children(element).count)"
        if live && secure { truncated = true; return }
        // Pages wrap everything in unnamed groups. They say nothing and would fill the list.
        let wrapper = window != nil && depth > 0 && role == kAXGroupRole && (label ?? "").isEmpty &&
            (fieldValue ?? "").isEmpty && !axActions(element).contains(kAXPressAction)
        if !wrapper, query.matches(role: role, label: label) {
            matched += 1
            if matched > offset + limit {
                hasMore = true
                return
            }
            if matched > offset {
                let root = ref.split(separator: ".").first.map(String.init) ?? ""
                let marked = markedReference(ref, window: windows[root] ?? "", role: role, label: label)
                var node = control ?? describe(element, ref: marked, role: role, label: label, secure: secure,
                                               desktopRoot: scope == .desktop && windows[ref] != nil, allowKeyPress: !live && exclusiveControl,
                                               allowWheel: !live && exclusiveControl)
                if !secure, var identity = identities[root] ?? identities[""] {
                    identity["role"] = JSONValue(value: role)
                    node["identity"] = JSONValue(value: identity)
                }
                // A key press requires a snapshot that advertised it, not just a matching marked path.
                if !live, (node["actions"]?.value as? [JSONValue])?.contains(where: {
                    $0.value as? String == SemanticKind.key_press.rawValue
                }) == true {
                    signature += "|key_press"
                    observedKey?(marked, element, fieldValue)
                }
                nodes.append(background ? backgroundNode(node) : node)
            }
        }
        if !secure {
            let descendants = children(element)
            let cap = live ? maximumScannedElements : 100
            if descendants.count > cap { truncated = true }
            for (index, child) in descendants.prefix(cap).enumerated() {
                visit(child, path: path + [String(index)], depth: depth + 1, rootLabel: nil, budget: budget,
                      parent: control?["fingerprint"]?.value as? String ?? parent, window: window)
            }
        }
    }
    // A slow app gives a partial, truncated result. It must not hold the session until Desktop gives up on it.
    let scan = pin == nil ? AXResolution.current : AXResolution.current ?? AXResolution(deadline: .now() + .seconds(3)) {}
    AXResolution.$current.withValue(scan) {
        for root in roots {
            guard !hasMore else { break }
            guard scanned < maximumScannedElements else { truncated = true; break }
            visit(root.element, path: root.id.isEmpty ? [] : [root.id], depth: 0, rootLabel: root.label,
                  budget: min(maximumScannedElements, scanned + rootBudget), parent: windowSignature,
                  window: onlyVisible && axString(root.element, kAXRoleAttribute) == kAXWindowRole ? axFrame(root.element) : nil)
        }
    }
    var result: [String: JSONValue] = [
        "snapshotId": JSONValue(value: try query.snapshotId(hash: stableHash(signature))),
        "truncated": JSONValue(value: truncated || hasMore),
        "elements": JSONValue(value: nodes.map { JSONValue(value: $0) }),
    ]
    // The way back to an app is not in the window an agent works in, and its own window can be on another desktop.
    if scope == .desktop { result["openApps"] = JSONValue(value: openAppNames().map { JSONValue(value: $0) }) }
    // A next page exists only when this one filled up; a scan that ran out of budget needs a narrower root or filter.
    if hasMore { result["nextOffset"] = JSONValue(value: offset + limit) }
    return result
}

/// Whether an element lies completely outside its window. An element without a size may still hold visible ones.
package func scrolledAway(_ frame: CGRect?, from window: CGRect) -> Bool {
    guard let frame, frame.width > 0, frame.height > 0, !window.isEmpty else { return false }
    return !frame.intersects(window)
}

/// Chrome keeps scrolled-out content at the edge of the page, one point high or wide.
package func squashed(_ frame: CGRect) -> Bool { frame.width <= 1 || frame.height <= 1 }

/// AXScrollToVisible only reveals an item. It does not make the item a scroll area.
package func scrolls(_ nativeActions: [String]) -> Bool {
    nativeActions.contains { $0.hasPrefix("AXScroll") && $0 != "AXScrollToVisible" }
}

/// One observed element. Secure elements never carry a value or an action.
/// Full screen is a Boolean window attribute, not a toggle, Zoom, or an invented AX action.
func fullscreenAction(current: Bool, writable: Bool) -> SemanticKind? {
    guard writable else { return nil }
    return current ? .exit_fullscreen : .enter_fullscreen
}

/// An app can retain its own AXFocused flag after another app takes keyboard focus.
func hasKeyboardFocus(_ element: AXUIElement) -> Bool {
    guard axBool(element, kAXFocusedAttribute),
          let current = axElement(axValue(AXUIElementCreateSystemWide(), kAXFocusedUIElementAttribute)) else { return false }
    return CFEqual(current, element)
}

/// True for the one window that receives the keyboard.
func isFrontWindow(_ window: AXUIElement) -> Bool {
    var pid: pid_t = 0
    guard AXUIElementGetPid(window, &pid) == .success, NSWorkspace.shared.frontmostApplication?.processIdentifier == pid,
          let focused = axElement(axValue(AXUIElementCreateApplication(pid), kAXFocusedWindowAttribute)) else { return false }
    return CFEqual(focused, window)
}

func missingAction(_ kind: String, offered: [String]) -> String {
    "Not sent: that element does not offer \(kind). It offers \(offered.isEmpty ? "nothing" : offered.joined(separator: ", "))."
}

func fieldRole(_ role: String) -> Bool { role == kAXTextFieldRole || role == kAXTextAreaRole }

func advertisedActions(role: String, enabled: Bool, native: [String], checked: Int?, expanded: @autoclosure () -> Int?,
                       writable: (String) -> Bool) -> [SemanticKind] {
    guard enabled else { return [] }
    var actions: [SemanticKind] = []
    if native.contains(kAXPressAction) {
        actions.append(.press)
        if ["AXCheckBox", "AXSwitch"].contains(role) {
            if checked != 1 { actions.append(.check) }
            if checked != 0 { actions.append(.uncheck) }
        }
    }
    if native.contains("AXScrollToVisible") { actions.append(.scroll_to) }
    if fieldRole(role), writable(kAXSelectedTextAttribute) { actions.append(.type) }
    if writable(kAXExpandedAttribute) {
        let expanded = expanded()
        if expanded != 1 { actions.append(.expand) }
        if expanded != 0 { actions.append(.collapse) }
    }
    if writable(kAXSelectedAttribute) { actions.append(.select) }
    if writable(kAXValueAttribute) { actions.append(.set_value) }
    if writable(kAXFocusedAttribute) { actions.append(.focus) }
    if scrolls(native) { actions.append(.scroll) }
    if native.contains(where: { $0 != kAXPressAction && $0 != "AXScrollToVisible" }) { actions.append(.perform) }
    return actions
}

// Older callers may use an alias or request an already-satisfied state. Never
// infer a capability unless the corresponding native operation is still offered.
func supportsAction(_ kind: SemanticKind, offered: [String], role: String?, nativeName: String?) -> Bool {
    if offered.contains(kind.rawValue) { return true }
    switch kind {
    case .toggle: return ["AXCheckBox", "AXSwitch"].contains(role ?? "") && offered.contains("press")
    case .check: return offered.contains("uncheck")
    case .uncheck: return offered.contains("check")
    case .expand: return offered.contains("collapse")
    case .collapse: return offered.contains("expand")
    case .perform: return (nativeName == kAXPressAction && offered.contains("press")) ||
        (nativeName == "AXScrollToVisible" && offered.contains("scroll_to"))
    default: return false
    }
}

/// Web pages mark the open page or step of a list this way.
private let currentAttribute = "AXARIACurrent"
let stateAttributes = [kAXExpandedAttribute, kAXDisclosingAttribute, kAXSelectedAttribute, kAXMenuItemMarkCharAttribute, currentAttribute]

/// The state a control is in now, for every control that reports one. A missing state stays out: it is not the same as off.
func controlStates(role: String, values: [String: CFTypeRef]) -> [String: Bool] {
    var states: [String: Bool] = [:]
    if let expanded = try? binaryState(values[kAXExpandedAttribute] ?? values[kAXDisclosingAttribute]) { states["expanded"] = expanded == 1 }
    if ["AXCheckBox", "AXSwitch", "AXRadioButton", "AXToggleButton"].contains(role),
       let checked = try? binaryState(values[kAXValueAttribute]) {
        states["checked"] = checked == 1
    } else if let mark = values[kAXMenuItemMarkCharAttribute] as? String, !mark.isEmpty {
        states["checked"] = true
    }
    // Lists report "not selected" on every row, which says nothing.
    if (try? binaryState(values[kAXSelectedAttribute])) == 1 {
        states["selected"] = true
    } else if let current = values[currentAttribute] as? String, !current.isEmpty, current != "false" {
        states["selected"] = true
    }
    return states
}

func describe(_ element: AXUIElement, ref: String, role: String, label: String?, secure: Bool,
              desktopRoot: Bool = false, allowKeyPress: Bool = false, allowWheel: Bool = false) -> [String: JSONValue] {
    let offLimits = role == "AXDockItem" && !dockItemAllowed(axValue(element, kAXURLAttribute) as? URL)
    var node: [String: JSONValue] = [
        "ref": JSONValue(value: ref),
        "role": JSONValue(value: role),
        "enabled": JSONValue(value: !offLimits && axEnabled(element)),
        "secure": JSONValue(value: secure),
    ]
    if let label { node["label"] = JSONValue(value: String(label.prefix(2048))) }
    guard !secure, !offLimits else {
        node["actions"] = JSONValue(value: [JSONValue]())
        return node
    }
    let reported = axValues(element, [kAXValueAttribute] + stateAttributes)
    if let value = reported[kAXValueAttribute] as? String { node["value"] = JSONValue(value: String(value.prefix(2048))) }
    for (key, state) in controlStates(role: role, values: reported) { node[key] = JSONValue(value: state) }
    if fieldRole(role) {
        node["focused"] = JSONValue(value: hasKeyboardFocus(element))
    }
    // A fact for the agent, which decides what to do about it. Nothing here brings a window forward.
    if desktopRoot, role == kAXWindowRole { node["front"] = JSONValue(value: isFrontWindow(element)) }
    guard node["enabled"]?.value as? Bool == true else {
        node["actions"] = JSONValue(value: [JSONValue]())
        return node
    }
    let nativeActions = axActions(element)
    var actions: [JSONValue] = []
    if desktopRoot, role == kAXWindowRole, let state = axValue(element, "AXFullScreen") as? NSNumber,
       CFGetTypeID(state) == CFBooleanGetTypeID() {
        node["fullscreen"] = JSONValue(value: state.boolValue)
        var writable = DarwinBoolean(false)
        if node["enabled"]?.value as? Bool == true, AXResolution.prepare(element),
           AXUIElementIsAttributeSettable(element, "AXFullScreen" as CFString, &writable) == .success,
           let kind = fullscreenAction(current: state.boolValue, writable: writable.boolValue) {
            actions.append(JSONValue(value: kind.rawValue))
        }
    }
    let checked = ["AXCheckBox", "AXSwitch"].contains(role) ? try? binaryState(reported[kAXValueAttribute]) : nil
    let kinds = advertisedActions(role: role, enabled: true, native: nativeActions, checked: checked,
                                  expanded: try? binaryState(reported[kAXExpandedAttribute])) { attribute in
        var writable = DarwinBoolean(false)
        return AXResolution.prepare(element) &&
            AXUIElementIsAttributeSettable(element, attribute as CFString, &writable) == .success && writable.boolValue
    }
    actions += kinds.map { JSONValue(value: $0.rawValue) }
    if allowWheel, wheelRole(role), !kinds.contains(.scroll) { actions.append(JSONValue(value: SemanticKind.scroll.rawValue)) }
    if allowKeyPress, node["focused"]?.value as? Bool == true, keyRecipient(element) != nil {
        actions.append(JSONValue(value: SemanticKind.key_press.rawValue))
    }
    if kinds.contains(.perform) {
        let extra = nativeActions.filter { $0 != kAXPressAction && $0 != "AXScrollToVisible" }
        node["nativeActions"] = JSONValue(value: extra.prefix(16).map { JSONValue(value: $0) })
    }
    node["actions"] = JSONValue(value: actions)
    return node
}

package func act(_ envelope: OperationEnvelope) throws -> [String: JSONValue] {
    try semanticAction(scope: envelope.activation.scope, request: envelope.request, exclusiveControl: envelope.activation.exclusiveControl) { element, _, mutate in
        guard FileManager.default.fileExists(atPath: envelope.authorizationPath) else {
            throw ProtocolError.invalid("The computer-use authorization was revoked.")
        }
        if envelope.activation.exclusiveControl, let kind = envelope.request.kind.flatMap(SemanticKind.init) {
            showPointer(on: element, kind: kind)
        }
        return mutate()
    }
}

func semanticAction(scope: ControlScope, request: OperationEnvelope.Request, fingerprint: String? = nil,
                    exclusiveControl: Bool = false, dispatch: (AXUIElement, String, () -> AXError) throws -> AXError) throws -> [String: JSONValue] {
    guard let kind = request.kind, let actionKind = SemanticKind(rawValue: kind), actionKind.allowed(in: scope, exclusiveControl: exclusiveControl && fingerprint == nil),
          let reference = request.elementRef,
          let snapshotId = request.snapshotId else {
        throw refused("A bounded semantic action is required.")
    }
    let key = actionKind == .key_press ? try FieldKey(request) : nil
    var observedField: (AXUIElement, String?)?
    let node: [String: JSONValue]?
    let element: AXUIElement
    if let fingerprint {
        (element, node) = try checkedControl(scope: scope, reference: reference, fingerprint: fingerprint, kind: actionKind)
    } else if reference.contains("@"), actionKind != .key_press {
        (element, node) = try markedElement(try observationRoots(scope).roots,
            reference: try boundedString(reference, maximum: 256, label: "elementRef"), desktop: scope == .desktop,
            allowWheel: exclusiveControl)
    } else {
        // Re-run the exact page the caller saw: the element must still be there, unchanged.
        let current = try semanticObservation(scope: scope, query: try ObservationQuery.of(snapshotId: snapshotId),
                                              exclusiveControl: exclusiveControl) { ref, input, value in
            if ref == reference { observedField = (input, value) }
        }
        guard snapshotId == current["snapshotId"]?.value as? String else { throw ProtocolError.coded("stale_request", "The semantic snapshot is stale.") }
        let nodes = (current["elements"]?.value as? [JSONValue]) ?? []
        node = nodes.compactMap { $0.value as? [String: JSONValue] }.first { $0["ref"]?.value as? String == reference }
        let path = try boundedString(reference, maximum: 256, label: "elementRef")
        element = try resolve(try observationRoots(scope).roots, reference: plainReference(path))
    }
    let actions = (node?["actions"]?.value as? [JSONValue]) ?? []
    let offered = actions.compactMap { $0.value as? String }
    guard let node else { throw refused("That element is not on the screen that was read.") }
    guard node["secure"]?.value as? Bool == false else { throw refused("That element is secure.") }
    guard node["enabled"]?.value as? Bool == true else { throw refused("That element is disabled.") }
    guard supportsAction(actionKind, offered: offered, role: node["role"]?.value as? String, nativeName: request.action) else {
        throw refused(actionKind == .key_press ? keyObstacle(element) : missingAction(kind, offered: offered))
    }
    func perform(_ name: String) throws -> AXError {
        try dispatch(element, reference) { AXUIElementPerformAction(element, name as CFString) }
    }
    func set(_ attribute: String, _ value: CFTypeRef) throws -> AXError {
        try dispatch(element, reference) { AXUIElementSetAttributeValue(element, attribute as CFString, value) }
    }
    let result: AXError
    switch actionKind {
    case .enter_fullscreen, .exit_fullscreen:
        // The re-resolved root must still advertise this direction. Never toggle a changed window.
        let desired = actionKind == .enter_fullscreen
        guard node["role"]?.value as? String == kAXWindowRole,
              node["fullscreen"]?.value as? Bool == !desired else { throw rejected }
        result = try set("AXFullScreen", desired as CFTypeRef)
    case .press: result = try perform(kAXPressAction)
    case .focus: result = try set(kAXFocusedAttribute, true as CFTypeRef)
    case .toggle: result = try perform(kAXPressAction)
    case .check, .uncheck:
        let checked: Int
        if fingerprint != nil {
            guard let observed = node["state"]?.value as? Int else { throw rejected }
            checked = observed
        } else {
            checked = try binaryState(axValue(element, kAXValueAttribute))
        }
        if (checked == 1) == (kind == "check") {
            result = try dispatch(element, reference) { .success }
        } else { result = try perform(kAXPressAction) }
    case .expand, .collapse:
        let desired = actionKind == .expand
        if (try? binaryState(axValue(element, kAXExpandedAttribute))) == (desired ? 1 : 0) {
            result = try dispatch(element, reference) { .success }
        } else { result = try set(kAXExpandedAttribute, desired as CFTypeRef) }
    case .select: result = try set(kAXSelectedAttribute, true as CFTypeRef)
    case .scroll_to: result = try perform("AXScrollToVisible")
    case .key_press:
        guard let key, let (observed, value) = observedField, CFEqual(observed, element),
              matchesExpectedText(request.text, current: value), let recipient = keyRecipient(element) else { throw stale }
        if case .window(let target) = scope {
            guard target.processId == recipient.pid, CFEqual(recipient.window, try targetElement(target)) else { throw stale }
        }
        let send = try key.prepare(pid: recipient.pid)
        // Recheck the actual system recipient after all other AX work, then the grant.
        result = try deliverFieldKey(recipient, current: { keyRecipient(element, expected: value) }) {
            try dispatch(element, reference, send)
        }
    case .set_value, .type:
        guard let value = request.value, value.count <= 16_384 else { throw refused("The value is too long.") }
        if let expected = request.sensitiveBundleId {
            var pid: pid_t = 0
            guard AXUIElementGetPid(element, &pid) == .success else {
                throw ProtocolError.invalid("The sensitive input recipient is unavailable.")
            }
            // A saved password goes only to the page the person approved.
            if case .window(let target) = scope, windowTitle(target) != target.windowTitle {
                throw refused("The window shows a different page than the one approved, so the saved secret was not typed.")
            }
            try validateSensitiveRecipient(scope: scope, expected: expected,
                                           ownerBundleId: NSRunningApplication(processIdentifier: pid)?.bundleIdentifier)
        }
        // A selection insertion belongs only to the current keyboard recipient, even if the
        // previously observed element still exists. Background set_value never uses keyboard focus.
        if kind == "type", node["focused"] != nil, !hasKeyboardFocus(element) {
            throw ProtocolError.coded("stale_request", "The input no longer has keyboard focus. Read the screen again.")
        }
        result = try set(kind == "type" ? kAXSelectedTextAttribute : kAXValueAttribute, value as CFTypeRef)
    case .scroll:
        guard let direction = request.direction, let amount = request.amount,
              ["up", "down", "left", "right"].contains(direction), ["line", "page"].contains(amount) else {
            throw refused("The semantic scroll action is invalid.")
        }
        let suffix = direction.prefix(1).uppercased() + direction.dropFirst()
        let native = "AXScroll\(suffix)By\(amount == "line" ? "Line" : "Page")"
        if axActions(element).contains(native) || fingerprint != nil || !exclusiveControl {
            result = try perform(native)
        } else {
            let turn = try prepareWheel(element, direction: direction, amount: amount)
            result = try dispatch(element, reference) {
                turn()
                return .success
            }
        }
    case .perform:
        // Only an action the element itself advertises, such as AXShowMenu, AXIncrement or AXRaise.
        guard let action = request.action, action.range(of: "^AX[A-Za-z]{1,62}$", options: .regularExpression) != nil,
              axActions(element).contains(action) else {
            throw refused("The element does not offer this native action.")
        }
        result = try perform(action)
    case .launch: throw rejected
    }
    if kind == "focus" {
        // Only statuses that definitively reject focus; cannotComplete, timeouts and generic failures stay terminal.
        switch result {
        case .attributeUnsupported, .notImplemented:
            throw ProtocolError.coded("unsupported_action", "The element does not support focus (AX error \(result.rawValue)).")
        case .invalidUIElement:
            throw ProtocolError.coded("stale_request", "The element is no longer valid (AX error \(result.rawValue)).")
        default: break
        }
    }
    guard result == .success else {
        // A Live request has its own receipts for an unconfirmed action.
        guard fingerprint == nil else { throw ProtocolError.invalid("The target rejected the semantic action (AX error \(result.rawValue)).") }
        throw unconfirmed(result)
    }
    return ["applied": JSONValue(value: true)]
}

/// The open apps a person sees in the Dock, oldest first. A grant never reaches the protected ones.
private func openApps() -> [NSRunningApplication] {
    NSWorkspace.shared.runningApplications.filter { $0.activationPolicy == .regular && !$0.isTerminated && controllable($0) }
}

func openAppNames() -> [String] {
    var seen = Set<String>()
    return openApps().compactMap(\.localizedName).filter { !$0.isEmpty && $0.count <= 256 && seen.insert($0).inserted }.prefix(64).map { $0 }
}

/// The open app a name or a bundle id means. Of several copies it is the one opened last.
package func openApp<App>(_ wanted: String, among apps: [(name: String?, bundleId: String?, app: App)]) -> App? {
    let same = { (value: String?) in value?.caseInsensitiveCompare(wanted) == .orderedSame }
    return (apps.last { same($0.name) } ?? apps.last { same($0.bundleId) })?.app
}

/// Brings an open app forward, wherever it was installed and on whichever desktop its window is, or opens one that is not
/// open yet. Desktop grants only, never a protected app.
package func launch(_ envelope: OperationEnvelope) async throws -> [String: JSONValue] {
    guard SemanticKind.launch.allowed(in: envelope.activation.scope) else {
        throw refused("Launching apps needs a whole-desktop grant.")
    }
    let app = try boundedString(envelope.request.app ?? "", maximum: 256, label: "app")
    guard !app.contains("/") else { throw refused("Name an app or bundle id, not a path.") }
    let workspace = NSWorkspace.shared
    let named = ["/Applications", "/System/Applications", "/System/Applications/Utilities", NSHomeDirectory() + "/Applications"]
        .map { URL(fileURLWithPath: $0).appendingPathComponent("\(app).app") }
        .first { FileManager.default.fileExists(atPath: $0.path) }
    // The copy that is open is the one the person means. A lookup by id can find an older copy elsewhere.
    let open = openApp(app, among: openApps().map { ($0.localizedName, $0.bundleIdentifier, $0) })
    guard let url = open?.bundleURL ?? workspace.urlForApplication(withBundleIdentifier: app) ?? named,
          let bundleId = Bundle(url: url)?.bundleIdentifier else {
        throw refused("No installed app matches that name or bundle id.")
    }
    guard controllableBundle(bundleId) else { throw refused("Po may not open this app.") }
    guard FileManager.default.fileExists(atPath: envelope.authorizationPath) else {
        throw ProtocolError.invalid("The computer-use authorization was revoked.")
    }
    let existing = NSRunningApplication.runningApplications(withBundleIdentifier: bundleId)
    let configuration = NSWorkspace.OpenConfiguration()
    configuration.activates = true
    let running = try await workspace.openApplication(at: url, configuration: configuration)
    if existing.contains(running), running.activationPolicy == .regular {
        try await recoverLaunchedWindow(running, bundleId: bundleId, authorizationPath: envelope.authorizationPath)
    }
    return [
        "launched": JSONValue(value: true), "bundleId": JSONValue(value: bundleId),
        "applicationName": JSONValue(value: running.localizedName ?? url.deletingPathExtension().lastPathComponent),
    ]
}


struct WindowInfo {
    let pid: Int32
    let id: UInt32
    let frame: CGRect
    let layer: Int
    static func visible() throws -> [Self] {
        guard let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], 0) as? [[String: Any]]
        else { throw uncertain }
        return windows.compactMap { w in
            guard let pid = w[kCGWindowOwnerPID as String] as? Int32,
                  let id = w[kCGWindowNumber as String] as? UInt32,
                  let layer = w[kCGWindowLayer as String] as? Int,
                  let bounds = w[kCGWindowBounds as String] as? NSDictionary,
                  let frame = CGRect(dictionaryRepresentation: bounds), !frame.isEmpty else { return nil }
            return Self(pid: pid, id: id, frame: frame, layer: layer)
        }
    }
}

func pinnedRoots(_ pin: PinnedDisplayTarget) throws -> [ObservationRoot] {
    try verifyDisplay(pin)
    let visible = try WindowInfo.visible().filter { pin.bounds.rect.contains($0.frame) }
    return try desktopRoots().compactMap { root in
        var pid: pid_t = 0
        guard AXUIElementGetPid(root.element, &pid) == .success,
              let app = NSRunningApplication(processIdentifier: pid), controllable(app) else { return nil }
        let element = root.id == "dock" ? children(root.element).first : root.element
        guard let element, let frame = axFrame(element), pin.bounds.rect.contains(frame),
              !axBool(element, kAXMinimizedAttribute) else { return nil }
        let matches = visible.filter { $0.pid == pid && $0.frame == frame && ($0.layer == 0 || root.id == "dock" || root.id == "menubar") }
        guard matches.count == 1, let match = matches.first else { return nil }
        return (String(match.id), root.label, element)
    }
}

func secureRole(_ role: String, subrole: String?) -> Bool {
    let secure = ["AXSecureTextField", "AXSecureTextArea", "AXPasswordField"]
    return secure.contains(role) || secure.contains(subrole ?? "")
}

func securityAttribute(_ name: String, noValueIsAbsent: Bool = false, _ read: (String) -> (AXError, CFTypeRef?)) throws -> CFTypeRef? {
    let (status, value) = read(name)
    switch status {
    case .success:
        guard let value else { throw rejected }
        return value
    case .attributeUnsupported: return nil
    case .noValue where noValueIsAbsent: return nil
    default: throw rejected
    }
}

// Use the same fail-closed AX classification for control, focus and image inspection.
func validatedRole(_ read: (String) -> (AXError, CFTypeRef?)) throws -> (String, String?) {
    func identifier(_ name: String, noValueIsAbsent: Bool = false) throws -> String? {
        guard let value = try securityAttribute(name, noValueIsAbsent: noValueIsAbsent, read) else { return nil }
        guard let text = value as? String, text.hasPrefix("AX"), text.count > 2,
              text.unicodeScalars.allSatisfy(CharacterSet.alphanumerics.contains) else { throw rejected }
        return text
    }
    guard let role = try identifier(kAXRoleAttribute), role != "AXUnknown" else { throw rejected }
    // Most menus, groups and buttons answer "no value": they have no subrole. A password field always names its own.
    let subrole = try identifier(kAXSubroleAttribute, noValueIsAbsent: true)
    guard !secureRole(role, subrole: subrole) else { throw rejected }
    if let flag = try securityAttribute("AXProtectedContent", read) {
        guard CFGetTypeID(flag) == CFBooleanGetTypeID(), CFEqual(flag, kCFBooleanFalse) else { throw rejected }
    }
    return (role, subrole)
}

func protectionUnsupported(_ names: [String]?) -> Bool {
    guard let names, names.contains(kAXRoleAttribute) else { return false }
    return !names.contains("AXProtectedContent")
}

func safeRole(_ element: AXUIElement) throws -> String {
    try validatedRole { name in
        guard AXResolution.prepare(element) else { return (.cannotComplete, nil) }
        var result: CFTypeRef?
        let status = AXUIElementCopyAttributeValue(element, name as CFString, &result)
        // Chrome returns noValue even for attributes it does not implement.
        // Require independent evidence of absence, never infer it from a failed read.
        if name == "AXProtectedContent", status == .noValue, result == nil {
            var names: CFArray?
            if AXResolution.prepare(element), AXUIElementCopyAttributeNames(element, &names) == .success,
               protectionUnsupported(names as? [String]) { return (.attributeUnsupported, nil) }
        }
        return (status, result)
    }.0
}

struct ExecutionFence: Decodable, Sendable {
    let fingerprint: String
    let authorizedAt: Int64
    let grantId, bundleId, windowId, topologyFingerprint, role: String
    let epoch, targetGeneration, expiresAt: Int64
    let processId: Int32
    let displayId: UInt32
}

struct Recipient: Equatable, Sendable {
    let bundleId, windowId, role: String
    let processId: Int32
    let pin: PinnedDisplayTarget
    let generation: Int64

    func matches(_ fence: ExecutionFence) -> Bool {
        fence.bundleId == bundleId && fence.processId == processId && fence.windowId == windowId &&
        fence.displayId == pin.displayId && fence.topologyFingerprint == pin.topologyFingerprint &&
        fence.targetGeneration == generation && fence.role == role
    }
}

func recipient(_ element: AXUIElement, grant: LiveGrant, pin: PinnedDisplayTarget,
               point: CGPoint? = nil, reference: String? = nil) throws -> Recipient {
    try verifyDisplay(pin)
    var pid: Int32 = 0
    guard AXUIElementGetPid(element, &pid) == .success,
          let app = NSRunningApplication(processIdentifier: pid), controllable(app), let bundle = app.bundleIdentifier,
          let launchDate = app.launchDate,
          let frame = axFrame(element), pin.bounds.rect.contains(frame) else { throw rejected }
    let windows = try WindowInfo.visible()
    let window = axElement(axValue(element, kAXWindowAttribute)) ?? element
    let windowID: UInt32
    switch grant.scope {
    case .desktop: throw rejected
    case .window(let target):
        guard pid == target.processId, let id = UInt32(target.windowId), CFEqual(window, try targetElement(target)) else { throw rejected }
        windowID = id
    case .display:
        if let reference, let root = reference.split(separator: ".").first, let id = UInt32(root) {
            windowID = id
        } else {
            guard let bounds = axFrame(window) else { throw rejected }
            let candidates = windows.filter { $0.pid == pid && $0.frame == bounds }
            guard candidates.count == 1, let match = candidates.first else { throw rejected }
            windowID = match.id
        }
    }
    guard let match = windows.first(where: { $0.pid == pid && $0.id == windowID }), pin.bounds.rect.contains(match.frame),
          match.frame.contains(frame), !axBool(window, kAXMinimizedAttribute) else { throw rejected }
    if let point {
        guard match.frame.contains(point), windows.first(where: { $0.frame.contains(point) && $0.pid != getpid() })?.id == windowID else { throw rejected }
    }
    return Recipient(bundleId: bundle, windowId: String(windowID), role: try safeRole(element), processId: pid,
                     pin: pin, generation: Int64(launchDate.timeIntervalSince1970 * 1000))
}

func focusedElement() throws -> AXUIElement {
    guard let element = axElement(axValue(AXUIElementCreateSystemWide(), kAXFocusedUIElementAttribute)) else { throw rejected }
    _ = try safeRole(element)
    return element
}

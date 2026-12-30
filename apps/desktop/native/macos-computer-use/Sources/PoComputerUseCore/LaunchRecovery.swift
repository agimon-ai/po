import AppKit
import ApplicationServices

// Opening an existing app can activate its menu without bringing back a window.
// Never guess between documents or replay an open or AX write after an uncertain result.
func recoverWindow<Window>(visible: () throws -> Bool, hidden: () -> Bool, authorized: () -> Bool,
                           unhide: () -> Bool, windows: () -> [Window], minimized: (Window) -> Bool,
                           restore: (Window) -> AXError) throws {
    if try visible() { return }
    if hidden() {
        guard authorized(), unhide() else { throw unconfirmed(.cannotComplete) }
    }
    let candidates = windows()
    guard candidates.count == 1, let window = candidates.first, minimized(window), try !visible() else { return }
    guard authorized() else { throw unconfirmed(.cannotComplete) }
    let result = restore(window)
    guard result == .success else { throw unconfirmed(result) }
}

func recoverLaunchedWindow(_ app: NSRunningApplication, bundleId: String, authorizationPath: String) async throws {
    let pid = app.processIdentifier
    func authorized() -> Bool {
        !app.isTerminated && app.bundleIdentifier == bundleId && controllable(app)
            && FileManager.default.fileExists(atPath: authorizationPath)
    }
    func visible() throws -> Bool {
        guard let windows = try? WindowInfo.visible() else { throw unconfirmed(.cannotComplete) }
        return windows.contains { $0.pid == pid && $0.layer == 0 }
    }
    guard authorized() else { throw unconfirmed(.cannotComplete) }
    let application = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(application, 0.25)
    try recoverWindow(visible: visible, hidden: { app.isHidden }, authorized: authorized, unhide: { app.unhide() },
        windows: { axValue(application, kAXWindowsAttribute) as? [AXUIElement] ?? [] },
        minimized: { window in
            AXUIElementSetMessagingTimeout(window, 0.25)
            return axBool(window, kAXMinimizedAttribute)
        }, restore: { window in
            AXUIElementSetAttributeValue(window, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
        })
    // Reopening, deminiaturization and the move to another desktop can finish asynchronously. Only observe while waiting.
    for _ in 0..<40 {
        if try visible() { return }
        try await Task.sleep(for: .milliseconds(50))
    }
    guard try visible() else { throw unconfirmed(.cannotComplete) }
}

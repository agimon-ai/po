import AppKit

/// Any window can be scrolled with a wheel, whatever its app reports to accessibility.
func wheelRole(_ role: String) -> Bool { [kAXWindowRole, kAXScrollAreaRole, "AXWebArea"].contains(role) }

/// Pixels to move, as a wheel reports them: down and right are negative. A page keeps a little overlap.
func wheelDistance(direction: String, amount: String, size: CGSize) -> (x: Int32, y: Int32) {
    let vertical = direction == "up" || direction == "down"
    let length = vertical ? size.height : size.width
    let distance = Int32(amount == "line" ? 60 : min(max(length * 0.8, 60), 4_000))
    let signed = direction == "down" || direction == "right" ? -distance : distance
    return vertical ? (0, signed) : (signed, 0)
}

/// Several small movements, like a hand on a wheel. They add up to exactly the distance.
func wheelSteps(_ distance: Int32, count: Int32 = 10) -> [Int32] {
    (0..<count).map { distance * ($0 + 1) / count - distance * $0 / count }
}

/// A point of the area where its own window is in front. Wheel events go to whatever is under the point.
/// Only ordinary windows count: a floating one is often a see-through overlay. The windows are listed front to back.
func wheelPoint(in area: CGRect, window: CGRect, pid: Int32, windows: [WindowInfo]) -> CGPoint? {
    let visible = area.intersection(window)
    guard !visible.isNull, visible.width > 4, visible.height > 4 else { return nil }
    let near = { (a: CGRect, b: CGRect) in
        abs(a.minX - b.minX) <= 2 && abs(a.minY - b.minY) <= 2 && abs(a.width - b.width) <= 2 && abs(a.height - b.height) <= 2
    }
    for y in [0.5, 0.3, 0.7, 0.15, 0.85] {
        for x in [0.5, 0.3, 0.7, 0.15, 0.85] {
            let point = CGPoint(x: visible.minX + visible.width * x, y: visible.minY + visible.height * y)
            if let front = windows.first(where: { $0.layer == 0 && $0.frame.contains(point) }), front.pid == pid,
               near(front.frame, window) { return point }
        }
    }
    return nil
}

/// Finds where to scroll. A covered window is brought to the front once, as a person would do.
func prepareWheel(_ element: AXUIElement, direction: String, amount: String) throws -> () -> Void {
    var pid: pid_t = 0
    guard CGPreflightPostEventAccess() else { throw lost }
    guard AXUIElementGetPid(element, &pid) == .success, let app = NSRunningApplication(processIdentifier: pid), controllable(app),
          let window = axString(element, kAXRoleAttribute) == kAXWindowRole ? element : axElement(axValue(element, kAXWindowAttribute)),
          let area = axFrame(element), let frame = axFrame(window) else { throw stale }
    var point = wheelPoint(in: area, window: frame, pid: pid, windows: try WindowInfo.visible())
    if point == nil {
        app.activate()
        _ = AXUIElementPerformAction(window, kAXRaiseAction as CFString)
        for _ in 0..<10 where point == nil {
            usleep(60_000)
            point = wheelPoint(in: area, window: frame, pid: pid, windows: try WindowInfo.visible())
        }
    }
    guard let point else { throw refused("Another window covers that area. Bring its window to the front first.") }
    let distance = wheelDistance(direction: direction, amount: amount, size: area.intersection(frame).size)
    let events = zip(wheelSteps(distance.y), wheelSteps(distance.x)).compactMap { y, x -> CGEvent? in
        let event = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2, wheel1: y, wheel2: x, wheel3: 0)
        event?.location = point
        event?.flags = []
        return event
    }
    guard events.count == 10 else { throw lost }
    return {
        // A wheel event carries the pointer to its place. Put it back where the person left it.
        let pointer = CGEvent(source: nil)?.location
        for event in events {
            event.post(tap: .cgSessionEventTap)
            usleep(12_000)
        }
        usleep(20_000)
        // Leave it alone when the person moved it meanwhile.
        if let pointer, let now = CGEvent(source: nil)?.location, abs(now.x - point.x) <= 2, abs(now.y - point.y) <= 2 {
            CGWarpMouseCursorPosition(pointer)
        }
    }
}

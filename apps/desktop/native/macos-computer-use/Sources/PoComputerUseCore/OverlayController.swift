import AppKit

func fingerprint() throws -> String {
    var count: UInt32 = 0
    guard CGGetOnlineDisplayList(0, nil, &count) == .success, count > 0 else { throw drift }
    var ids = [UInt32](repeating: 0, count: Int(count))
    guard CGGetOnlineDisplayList(count, &ids, &count) == .success, count == ids.count else { throw drift }
    return stableHash(ids.sorted().map { id in
        "\(id):\(CGDisplayBounds(id)):\(CGDisplayCopyDisplayMode(id)?.pixelWidth ?? 0):\(CGDisplayRotation(id)):\(CGDisplaySerialNumber(id))"
    }.joined(separator: "|"))
}

extension PinnedDisplayTarget {
    func matches(id: UInt32, frame: CGRect, scale: Double, fingerprint: String) -> Bool {
        displayId == id && bounds.rect == frame && backingScaleFactor == scale && topologyFingerprint == fingerprint
    }
}

func verifyDisplay(_ pin: PinnedDisplayTarget) throws {
    guard CGDisplayIsActive(pin.displayId) != 0, let mode = CGDisplayCopyDisplayMode(pin.displayId),
          try pin.matches(id: pin.displayId, frame: CGDisplayBounds(pin.displayId),
                          scale: Double(mode.pixelWidth) / Double(mode.width), fingerprint: fingerprint()) else { throw drift }
}

@MainActor func displays() throws -> [PinnedDisplayTarget] {
    let hash = try fingerprint()
    return NSScreen.screens.compactMap { screen in
        guard let id = screen.deviceDescription[.init("NSScreenNumber")] as? UInt32 else { return nil }
        return PinnedDisplayTarget(scope: "display", displayId: id, displayName: screen.localizedName,
            bounds: ScreenBounds(CGDisplayBounds(id)), backingScaleFactor: screen.backingScaleFactor, topologyFingerprint: hash)
    }
}

struct Annotation: Decodable, Sendable {
    let rect: ScreenBounds?
    let durationMs: Int?
    var pendingApproval: Bool? = nil
    var clear: Bool? = nil
    var lifetime: Int { max(100, min(60000, durationMs ?? 1500)) }
    func clipped(to approved: CGRect, pin: PinnedDisplayTarget) -> CGRect {
        guard let rect else { return .null }
        return rect.rect.intersection(approved).intersection(pin.bounds.rect)
    }
}

@MainActor final class OverlayController {
    private var panel: NSPanel?
    func clear() { panel?.orderOut(nil); panel = nil }
    func prepare(_ annotation: Annotation, pin: PinnedDisplayTarget, bounds: CGRect) throws -> UInt32? {
        clear()
        if annotation.clear == true { return nil }
        let clipped = annotation.clipped(to: bounds, pin: pin)
        guard !clipped.isNull, !clipped.isEmpty, let screen = NSScreen.screens.first(where: {
            ($0.deviceDescription[.init("NSScreenNumber")] as? UInt32) == pin.displayId
        }) else { throw drift }
        let rect = CGRect(x: screen.frame.minX + clipped.minX - pin.bounds.x,
                          y: screen.frame.maxY - clipped.maxY + pin.bounds.y, width: clipped.width, height: clipped.height)
        let panel = NSPanel(contentRect: rect, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.ignoresMouseEvents = true
        panel.sharingType = .none
        panel.level = .floating
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.contentView?.wantsLayer = true
        panel.contentView?.layer?.borderWidth = 3
        panel.contentView?.layer?.borderColor = NSColor.controlAccentColor.cgColor
        self.panel = panel
        guard let id = UInt32(exactly: panel.windowNumber), id > 0 else { throw uncertain }
        return id
    }
    func show(_ annotation: Annotation, authority: Authority, epoch: Int64) throws {
        try authority.check(epoch)
        guard annotation.clear != true else { clear(); return }
        panel?.orderFrontRegardless()
        if annotation.pendingApproval == true { return }
        Task { [weak panel] in
            try? await Task.sleep(for: .milliseconds(annotation.lifetime))
            panel?.orderOut(nil)
        }
    }
}

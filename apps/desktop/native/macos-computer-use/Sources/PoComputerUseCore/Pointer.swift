import AppKit

/// Shows the person where Po acts. Actions go straight to the control, so the real pointer never moves.
struct PointerMark: Equatable {
    let from: CGPoint, to: CGPoint, press: Bool

    /// The process arguments. Points are in the screen coordinates accessibility uses, from the top left.
    var arguments: [String] {
        ["pointer"] + [from.x, from.y, to.x, to.y].map { String(Double($0)) } + [press ? "press" : "move"]
    }

    init(from: CGPoint, to: CGPoint, press: Bool) { (self.from, self.to, self.press) = (from, to, press) }

    init?(arguments: [String]) {
        let numbers = arguments.dropFirst().prefix(4).compactMap(Double.init).filter { $0.isFinite && abs($0) < 100_000 }
        guard arguments.count == 6, arguments[0] == "pointer", numbers.count == 4 else { return nil }
        self.init(from: CGPoint(x: numbers[0], y: numbers[1]), to: CGPoint(x: numbers[2], y: numbers[3]), press: arguments[5] == "press")
    }
}

/// The middle of the part of a control its window shows. Nothing when another window covers that point:
/// a mark there would point at the wrong app. Windows are listed front to back. Menus and the Dock have no window.
func pointerPoint(_ control: CGRect, window: CGRect?, pid: Int32, windows: [WindowInfo]) -> CGPoint? {
    let shown = window.map(control.intersection) ?? control
    guard !shown.isNull, shown.width > 1, shown.height > 1 else { return nil }
    let point = CGPoint(x: shown.midX, y: shown.midY)
    guard window != nil else { return point }
    return windows.first { $0.layer == 0 && $0.frame.contains(point) }?.pid == pid ? point : nil
}

func pressesControl(_ kind: SemanticKind) -> Bool {
    switch kind {
    case .press, .focus, .toggle, .check, .uncheck, .expand, .collapse, .select, .perform: return true
    default: return false
    }
}

/// Draws in a process of its own, so an action never waits for it and a failure to draw never fails the action.
func showPointer(on element: AXUIElement, kind: SemanticKind, executable: URL? = Bundle.main.executableURL) {
    var pid: pid_t = 0
    guard let executable, AXUIElementGetPid(element, &pid) == .success, let control = axFrame(element) else { return }
    let window = axString(element, kAXRoleAttribute) == kAXWindowRole ? element : axElement(axValue(element, kAXWindowAttribute))
    guard let windows = try? WindowInfo.visible(),
          let to = pointerPoint(control, window: window.flatMap(axFrame), pid: pid, windows: windows) else { return }
    // It glides from the last mark while that is still fresh in the person's mind.
    let memory = FileManager.default.temporaryDirectory.appendingPathComponent("po-computer-use-pointer")
    var from = to
    if let changed = (try? FileManager.default.attributesOfItem(atPath: memory.path))?[.modificationDate] as? Date,
       Date().timeIntervalSince(changed) < 20, let text = try? String(contentsOf: memory, encoding: .utf8) {
        let last = text.split(separator: " ").compactMap { Double($0) }
        if last.count == 2 { from = CGPoint(x: last[0], y: last[1]) }
    }
    try? Data("\(to.x) \(to.y)".utf8).write(to: memory)
    let process = Process()
    process.executableURL = executable
    process.arguments = PointerMark(from: from, to: to, press: pressesControl(kind)).arguments
    // Desktop waits until every copy of the reply pipe is closed.
    process.standardInput = FileHandle.nullDevice
    process.standardOutput = FileHandle.nullDevice
    process.standardError = FileHandle.nullDevice
    try? process.run()
}

/// An arrow whose tip is the exact point, and a ring that marks the press.
final class PointerView: NSView {
    var pressed = false { didSet { needsDisplay = true } }

    override func draw(_ dirtyRect: NSRect) {
        let tip = CGPoint(x: bounds.midX, y: bounds.midY)
        if pressed {
            let ring = NSBezierPath(ovalIn: CGRect(x: tip.x - 17, y: tip.y - 17, width: 34, height: 34))
            NSColor.controlAccentColor.withAlphaComponent(0.22).setFill()
            ring.fill()
            NSColor.controlAccentColor.setStroke()
            ring.lineWidth = 3
            ring.stroke()
        }
        let arrow = NSBezierPath()
        arrow.move(to: tip)
        for (x, y) in [(0, -23), (5.5, -18), (9.5, -27), (14, -25), (10, -16.5), (17, -16.5)] as [(CGFloat, CGFloat)] {
            arrow.line(to: CGPoint(x: tip.x + x, y: tip.y + y))
        }
        arrow.close()
        arrow.lineJoinStyle = .round
        NSGraphicsContext.current?.saveGraphicsState()
        let shadow = NSShadow()
        shadow.shadowBlurRadius = 3
        shadow.shadowOffset = CGSize(width: 0, height: -1)
        shadow.shadowColor = NSColor.black.withAlphaComponent(0.4)
        shadow.set()
        NSColor.controlAccentColor.setFill()
        arrow.fill()
        NSGraphicsContext.current?.restoreGraphicsState()
        NSColor.white.setStroke()
        arrow.lineWidth = 2
        arrow.stroke()
    }
}

public enum PointerOverlay {
    /// Shows one mark for about a second and exits. It takes no clicks, no focus and has no Dock icon.
    @MainActor public static func run(_ arguments: [String]) -> Never {
        guard let mark = PointerMark(arguments: arguments), let main = NSScreen.screens.first else { exit(1) }
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        let side: CGFloat = 80
        func origin(_ point: CGPoint) -> CGPoint { CGPoint(x: point.x - side / 2, y: main.frame.maxY - point.y - side / 2) }
        let panel = NSPanel(contentRect: CGRect(origin: origin(mark.from), size: CGSize(width: side, height: side)),
                            styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        let view = PointerView(frame: CGRect(x: 0, y: 0, width: side, height: side))
        panel.contentView = view
        panel.ignoresMouseEvents = true
        panel.isOpaque = false
        panel.hasShadow = false
        panel.backgroundColor = .clear
        // Above the Dock and open menus, where Po can act too.
        panel.level = .popUpMenu
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
        panel.orderFrontRegardless()
        Task { @MainActor in
            if mark.from != mark.to {
                let steps = 10
                for step in 1...steps {
                    let part = CGFloat(step) / CGFloat(steps), eased = 1 - (1 - part) * (1 - part)
                    panel.setFrameOrigin(origin(CGPoint(x: mark.from.x + (mark.to.x - mark.from.x) * eased,
                                                        y: mark.from.y + (mark.to.y - mark.from.y) * eased)))
                    try? await Task.sleep(for: .milliseconds(14))
                }
            }
            view.pressed = mark.press
            try? await Task.sleep(for: .milliseconds(500))
            view.pressed = false
            try? await Task.sleep(for: .milliseconds(500))
            exit(0)
        }
        app.run()
        exit(0)
    }
}

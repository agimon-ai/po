import AppKit
import Testing
@testable import PoComputerUseCore

@Test func pointerMarksOnlyWhatThePersonCanSee() {
    let window = CGRect(x: 0, y: 0, width: 200, height: 200)
    func info(_ pid: Int32, _ frame: CGRect, layer: Int = 0) -> WindowInfo { WindowInfo(pid: pid, id: 1, frame: frame, layer: layer) }
    let button = CGRect(x: 20, y: 20, width: 40, height: 20)
    let middle = CGPoint(x: 40, y: 30)
    #expect(pointerPoint(button, window: window, pid: 7, windows: [info(7, window)]) == middle)
    #expect(pointerPoint(button, window: window, pid: 7, windows: [info(8, window), info(7, window)]) == nil)
    #expect(pointerPoint(button, window: window, pid: 7, windows: [info(8, window, layer: 25), info(7, window)]) == middle)
    #expect(pointerPoint(button.offsetBy(dx: 0, dy: 900), window: window, pid: 7, windows: [info(7, window)]) == nil)
    // A long page is marked where it shows, and a Dock item has no window.
    #expect(pointerPoint(CGRect(x: 0, y: -5000, width: 200, height: 9000), window: window, pid: 7, windows: [info(7, window)]) == CGPoint(x: 100, y: 100))
    #expect(pointerPoint(button, window: nil, pid: 7, windows: []) == middle)
}

@Test func pointerArgumentsRoundTrip() {
    let mark = PointerMark(from: CGPoint(x: -12.5, y: 3), to: CGPoint(x: 40, y: 30), press: true)
    #expect(PointerMark(arguments: mark.arguments) == mark)
    for bad in [[], ["pointer"], ["pointer", "1", "2", "nan", "4", "press"], ["pointer", "1", "2", "x", "4", "move"]] {
        #expect(PointerMark(arguments: bad) == nil)
    }
}

@Test func pointerRingIsForPressesOnly() {
    for kind in [SemanticKind.press, .focus, .select] { #expect(pressesControl(kind)) }
    for kind in [SemanticKind.scroll, .set_value, .key_press] { #expect(!pressesControl(kind)) }
}

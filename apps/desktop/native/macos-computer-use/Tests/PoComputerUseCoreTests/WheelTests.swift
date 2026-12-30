import AppKit
import Testing
@testable import PoComputerUseCore

@Test func everyWindowScrollsButControlsDoNot() {
    for role in ["AXWindow", "AXScrollArea", "AXWebArea"] { #expect(wheelRole(role)) }
    for role in ["AXButton", "AXTextField", "AXDockItem", "AXMenuBar"] { #expect(!wheelRole(role)) }
}

@Test func wheelMovesTheRightWayAndAddsUp() {
    let size = CGSize(width: 500, height: 1000)
    #expect(wheelDistance(direction: "down", amount: "page", size: size) == (0, -800))
    #expect(wheelDistance(direction: "up", amount: "line", size: size) == (0, 60))
    #expect(wheelDistance(direction: "right", amount: "page", size: size) == (-400, 0))
    for distance: Int32 in [-803, 61, 0] { #expect(wheelSteps(distance).reduce(0, +) == distance) }
}

@Test func wheelNeverLandsOnAnotherWindow() {
    let frame = CGRect(x: 0, y: 0, width: 100, height: 100)
    func window(_ pid: Int32, _ frame: CGRect, layer: Int = 0) -> WindowInfo { WindowInfo(pid: pid, id: 1, frame: frame, layer: layer) }
    let own = window(7, frame)
    #expect(wheelPoint(in: frame, window: frame, pid: 7, windows: [own]) == CGPoint(x: 50, y: 50))
    #expect(wheelPoint(in: frame, window: frame, pid: 7, windows: [window(8, frame), own]) == nil)
    #expect(wheelPoint(in: frame, window: frame, pid: 7, windows: [window(8, frame, layer: 25), own]) != nil)
    let half = CGRect(x: 0, y: 0, width: 60, height: 100)
    #expect(wheelPoint(in: frame, window: frame, pid: 7, windows: [window(8, half), own]).map { $0.x > 60 } == true)
    // A long page reports more height than its window shows.
    let page = CGRect(x: 0, y: -5000, width: 100, height: 9000)
    #expect(wheelPoint(in: page, window: frame, pid: 7, windows: [own]).map(frame.contains) == true)
}

@Test func onlyContentOutsideItsWindowIsLeftOut() {
    let window = CGRect(x: 0, y: 100, width: 800, height: 600)
    #expect(scrolledAway(CGRect(x: 10, y: -400, width: 200, height: 40), from: window))
    #expect(scrolledAway(CGRect(x: 10, y: 900, width: 200, height: 40), from: window))
    #expect(!scrolledAway(CGRect(x: 10, y: 80, width: 200, height: 40), from: window))
    #expect(!scrolledAway(CGRect(x: 0, y: -5000, width: 800, height: 9000), from: window))
    // No size is no evidence: such a group can still hold visible content.
    #expect(!scrolledAway(CGRect(x: 0, y: -900, width: 0, height: 0), from: window))
    #expect(!scrolledAway(nil, from: window))
    #expect(squashed(CGRect(x: 10, y: 699, width: 200, height: 1)))
    #expect(!squashed(CGRect(x: 10, y: 300, width: 200, height: 18)))
}

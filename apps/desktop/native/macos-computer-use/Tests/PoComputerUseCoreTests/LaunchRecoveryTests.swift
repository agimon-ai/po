import ApplicationServices
import Testing
@testable import PoComputerUseCore

@Test func launchRecoveryOnlyRestoresOneKnownMinimizedWindow() throws {
    var actions: [String] = []
    func run(_ windows: [Bool], visible: Bool = false, hidden: Bool = false,
             allowed: Bool = true, result: AXError = .success) throws {
        try recoverWindow(visible: { visible }, hidden: { hidden }, authorized: { allowed },
            unhide: { actions.append("unhide"); return true }, windows: { windows }, minimized: { $0 },
            restore: { _ in actions.append("restore"); return result })
    }
    try run([true], visible: true)
    try run([])
    try run([false])
    try run([true, true])
    #expect(throws: ProtocolError.self) { try run([true], allowed: false) }
    #expect(throws: ProtocolError.self) { try run([], hidden: true, allowed: false) }
    #expect(actions.isEmpty)
    try run([true], hidden: true)
    #expect(actions == ["unhide", "restore"])
    actions.removeAll()
    #expect(throws: ProtocolError.self) { try run([true], result: .cannotComplete) }
    #expect(actions == ["restore"])
}

@Test func aNameMeansTheOpenCopyOfAnAppFirst() {
    let apps: [(name: String?, bundleId: String?, app: Int)] = [
        ("Notes", "com.example.notes", 1), ("Trial", "com.example.trial", 2), ("Trial", "com.example.trial", 3), (nil, nil, 4),
    ]
    #expect(openApp("trial", among: apps) == 3)
    #expect(openApp("com.example.notes", among: apps) == 1)
    #expect(openApp("Not", among: apps) == nil)
}

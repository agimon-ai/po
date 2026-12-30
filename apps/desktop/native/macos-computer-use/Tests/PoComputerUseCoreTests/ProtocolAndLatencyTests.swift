import os
import ApplicationServices
import Foundation
import Testing
@testable import PoComputerUseCore

private let display = #"{"scope":"display","displayId":5,"displayName":"Secondary","bounds":{"x":-100,"y":0,"width":100,"height":90},"backingScaleFactor":2,"topologyFingerprint":"hash"}"#
private let window = #"{"bundleId":"example.app","applicationName":"Fixture","processId":42,"windowId":"17","windowTitle":"Doc"}"#
private func grant(_ target: String = window, control: Bool = true, hybrid: Bool = false,
                   vision: Bool = true, retention: String = "ephemeral") throws -> LiveGrant {
    let raw = #"{"grantMode":"live_desktop","grantId":"fixture","requestId":"approval","expiresAt":\#(nowMs + 50000),"capabilities":{"control":\#(control),"hybridInput":\#(hybrid),"vision":\#(vision)},"cursorSpeed":"normal","retention":"\#(retention)","target":\#(target)}"#
    return try JSONDecoder().decode(LiveGrant.self, from: Data(raw.utf8))
}

@Test func liveScopeAndRetentionAreImmutable() throws {
    let g = try grant(display, control: false)
    guard case .display(let pin) = g.scope else { Issue.record("missing pin"); return }
    #expect(pin.displayId == 5 && pin.backingScaleFactor == 2 && pin.bounds.x == -100)
    #expect(g.retention == .ephemeral)
    #expect(try grant(window, retention: "record").retention == .record)
    #expect(throws: Error.self) { try grant(#"{"scope":"desktop"}"#) }
    #expect(throws: Error.self) { try grant(#"{"scope":"display","displayId":1}"#) }
    #expect(throws: Error.self) { try grant(window.replacingOccurrences(of: "example.app", with: "com.apple.Passwords")) }
    #expect(throws: Error.self) { try grant(display) }
    #expect(throws: Error.self) { try grant(hybrid: true) }
    #expect(throws: Error.self) { try grant(vision: false, retention: "record") }
    #expect(throws: Error.self) { try grant(retention: "trace") }
    #expect(throws: Error.self) { try VideoWriter(grant: g, width: 32, height: 32) }
}

@Test func dockIconsArePressableUnlessTheirAppIsProtected() {
    #expect(reportsEnabled(status: .noValue, value: nil))
    #expect(reportsEnabled(status: .attributeUnsupported, value: nil))
    #expect(reportsEnabled(status: .success, value: NSNumber(value: true)))
    #expect(!reportsEnabled(status: .success, value: NSNumber(value: false)))
    #expect(!reportsEnabled(status: .cannotComplete, value: nil))
    #expect(dockItemAllowed(nil))
    #expect(dockItemAllowed(URL(fileURLWithPath: "/System/Library/CoreServices/Finder.app")))
    #expect(dockItemAllowed(URL(fileURLWithPath: "/System/Applications/System Settings.app")))
    #expect(!dockItemAllowed(URL(fileURLWithPath: "/System/Applications/Passwords.app")))
}

@Test func aRefusedOrUnconfirmedActionNamesACodeThatKeepsAccess() {
    #expect(refused("no").code == "unsupported_action")
    #expect(unconfirmed(.cannotComplete).code == "action_unconfirmed")
}

@Test func aReferenceChangesOnlyWithItsOwnElement() {
    let seen = markedReference("12-0.3", window: "Po: Po cockpit", role: "AXButton", label: "Discover")
    #expect(plainReference(seen) == "12-0.3" && plainReference("dock") == "dock" && plainReference("@ab") == "")
    #expect(seen == markedReference("12-0.3", window: "Po: Po cockpit", role: "AXButton", label: "Discover"))
    #expect(seen != markedReference("12-0.3", window: "Po: Po cockpit", role: "AXButton", label: "Delete"))
    #expect(seen != markedReference("12-0.3", window: "Safari: Bank", role: "AXButton", label: "Discover"))
    let draft = markedReference("12-0.3", window: "Po", role: "AXTextArea", label: "Message in session: test")
    #expect(draft != markedReference("12-0.3", window: "Po", role: "AXTextArea", label: "Message in session: test1"))
    #expect(!hidesPages(URL(fileURLWithPath: "/System/Library/CoreServices/Finder.app")) && !hidesPages(nil))
}

@Test func fullscreenRequiresWritableStateAndOnlyOffersTheOppositeDirection() {
    #expect(fullscreenAction(current: true, writable: false) == nil)
    #expect(fullscreenAction(current: false, writable: false) == nil)
    #expect(fullscreenAction(current: false, writable: true) == .enter_fullscreen)
    #expect(fullscreenAction(current: true, writable: true) == .exit_fullscreen)
}

@Test func semanticScopeParity() throws {
    let expected = Set(["press", "set_value", "type", "focus", "expand", "collapse", "toggle", "check", "uncheck",
                        "select", "scroll", "scroll_to", "perform"])
    for scope in [try grant(display, control: false).scope, try grant(window).scope, ControlScope.desktop] {
        let actions = Set(SemanticKind.allCases.filter { $0.allowed(in: scope, exclusiveControl: scope == .desktop) }.map(\.rawValue))
        #expect(actions == (scope == .desktop ? expected.union(["key_press", "launch", "enter_fullscreen", "exit_fullscreen"]) : expected))
    }
    for bundle in ["com.apple.KeychainAccess", "com.apple.Passwords", "com.apple.SecurityAgent", "com.apple.loginwindow", ""] { #expect(!controllableBundle(bundle)) }
}

@Test func blankTitlesFallBackAndScrollBarsReportTheirPosition() {
    #expect(firstName("", "Send") == "Send")
    #expect(firstName(" \n", nil) == nil)
    #expect(firstName("Open", "Other") == "Open")
    #expect(scrollPosition(role: "AXScrollBar", value: NSNumber(value: 0.25)) == "0.2500")
    #expect(scrollPosition(role: "AXSlider", value: NSNumber(value: 0.25)) == nil)
    #expect(scrollPosition(role: "AXScrollBar", value: nil) == nil)
}

@Test func expiredScanStopsBeforeAskingTheApp() {
    let element = AXUIElementCreateSystemWide()
    let expired = AXResolution(deadline: .now()) {}
    AXResolution.$current.withValue(expired) { #expect(!AXResolution.prepare(element)) }
}

@Test func onlyRealScrollActionsMarkAScrollArea() {
    #expect(scrolls(["AXScrollDownByPage", "AXScrollUpByPage"]))
    #expect(scrolls(["AXScrollToVisible", "AXScrollDownByPage"]))
    #expect(!scrolls(["AXPress", "AXScrollToVisible"]))
    #expect(!scrolls([]))
}

private func recipientFixture() throws -> Recipient {
    let pin = try JSONDecoder().decode(PinnedDisplayTarget.self, from: Data(display.utf8))
    return Recipient(bundleId: "example.app", windowId: "17", role: "AXButton", processId: 42, pin: pin, generation: 12)
}

@Test func fencesRejectBeforeDispatchAndCutOffInFlightInput() throws {
    let auth = fixtureAuthority(try grant(), started: nowMs - 2000)
    let recipient = try recipientFixture()
    let raw = #"{"grantId":"fixture","epoch":1,"bundleId":"example.app","processId":42,"windowId":"17","displayId":5,"topologyFingerprint":"hash","targetGeneration":12,"role":"AXButton","authorizedAt":\#(nowMs),"fingerprint":"abc","expiresAt":9999999999999}"#
    var sent = 0
    func dispatch(_ json: String) throws {
        let fence = try JSONDecoder().decode(ExecutionFence.self, from: Data(json.utf8))
        try auth.dispatch(epoch: 1, sequence: 7, ticket: ticket(), recipient: recipient, fence: fence) { sent += 1 }
    }
    for (value, bad) in [("fixture", "other"), ("epoch\":1", "epoch\":2"), ("example.app", "other"), ("42", "43"),
                         ("17", "18"), (":5,", ":6,"), ("hash", "old"), ("12", "11"), ("AXButton", "AXSecureTextField"),
                         ("9999999999999", "1")] {
        #expect(throws: ProtocolError.self) { try dispatch(raw.replacingOccurrences(of: value, with: bad)) }
    }
    #expect(sent == 0)
    try dispatch(raw)
    #expect(throws: ProtocolError.self) { try dispatch(raw) }
    auth.interrupt(.paused_takeover)
    #expect(throws: ProtocolError.self) { try dispatch(raw) }
    #expect(sent == 1)
}

@Test func conditionalResumeIsAtomicAcrossTheNonCapturingProbe() throws {
    let auth = fixtureAuthority(try grant(), started: nowMs - 2000)
    #expect(auth.interrupt(.sealed, floor: 100) == 100)
    var probes = 0
    func resume(_ epoch: Int64, id: String = "fixture", requestId: String = "approval", verify: Bool = true, phase: Phase = .sealed) throws -> Int64 {
        try auth.resume(grantId: id, expectedRequestId: requestId, expected: epoch, phase: phase, verify: verify) { probes += 1 }
    }
    #expect(throws: ProtocolError.self) { try resume(100, requestId: "other") }
    #expect(throws: ProtocolError.self) { try resume(99) }
    #expect(throws: ProtocolError.self) { try resume(100, id: "other") }
    #expect(throws: ProtocolError.self) { try resume(100, verify: false) }
    #expect(throws: ProtocolError.self) { try resume(100, phase: .paused_takeover) }
    #expect(probes == 0)
    #expect(throws: ProtocolError.self) {
        try auth.resume(grantId: "fixture", expectedRequestId: "approval", expected: 100, phase: .sealed, verify: true) { throw lost }
    }
    #expect(throws: ProtocolError.self) {
        try auth.resume(grantId: "fixture", expectedRequestId: "approval", expected: 100, phase: .sealed, verify: true) { auth.interrupt(.paused_takeover) }
    }
    #expect(auth.state.phase == .sealed && auth.state.epoch == 101)
    #expect(try resume(101) == 102)
    #expect(auth.interrupt(.paused_takeover) == 103)
    #expect(try resume(103, verify: false, phase: .paused_takeover) == 104)
    auth.interrupt(.stopped)
    #expect(auth.interrupt(.paused_takeover) == nil)
    #expect(throws: ProtocolError.self) { try resume(105, phase: .stopped) }
}

@Test func framePacketLimitsDiffAndDropOldest() throws {
    let packet = try framePacket(metadata: Data([7]), jpeg: Data([1, 2]))
    #expect(Array(packet) == [0,0,0,1, 0,0,0,1, 0,0,0,2, 7,1,2])
    #expect(throws: ProtocolError.self) { try framePacket(metadata: Data(count: 16385), jpeg: Data([1])) }
    #expect(throws: ProtocolError.self) { try framePacket(metadata: Data([1]), jpeg: Data(count: 153601)) }
    var slot = FrameSlot()
    slot.replace(Data([0]))
    slot.replace(packet)
    #expect(slot.take() == packet)
    #expect(slot.take() == nil)
    slot.replace(packet)
    slot.replace(nil)
    #expect(slot.take() == nil)
    var diff = TileDiff()
    var pixels = [UInt8](repeating: 0, count: 256)
    #expect(diff.compare(pixels).count == 64)
    #expect(diff.compare(pixels).isEmpty)
    pixels[44] = 128
    #expect(diff.compare(pixels) == [11])
}

@Test func syntheticTakeoverCutoffWithoutHID() throws {
    let auth = fixtureAuthority(try grant(), started: nowMs - 2000)
    let samples = (0..<1000).map { _ in
        ContinuousClock().measure { _ = auth.interrupt(.paused_takeover) }
    }.sorted()
    print("Offline authority interrupt n=1000 p99=\(samples[989]); physical HID cutoff: NOT RUN")
    #expect(samples[989] < .milliseconds(20))
    #expect(auth.state.epoch == 1001)
    #expect(throws: ProtocolError.self) { try auth.check(1001) }
}

@Test func stopReceiptsAreVideoOnlyOrArtifactFree() throws {
    let encoder = JSONEncoder()
    let ephemeral = try encoder.encode(Receipt(artifact: nil))
    #expect(String(decoding: ephemeral, as: UTF8.self) == #"{"stopped":true}"#)
    let recorded = try encoder.encode(Receipt(artifact: .init(path: "/fixture/recording.mp4")))
    let body = try #require(JSONSerialization.jsonObject(with: recorded) as? [String: Any])
    let artifact = try #require(body["artifact"] as? [String: String])
    #expect(artifact == ["path": "/fixture/recording.mp4", "kind": "screen_recording", "contentType": "video/mp4", "audioScope": "none"])
}

@Test func frameWireMetadataAndBackpressure() throws {
    let bounds = try recipientFixture().pin.bounds
    let meta = FrameMeta(grantId: "fixture", epoch: 4, seq: 10, monotonicNs: 33, width: 100, height: 90,
                         scaleFactor: 1, displayBounds: bounds, windowBounds: bounds, diffScore: 0, changedTiles: [])
    let bytes = try JSONEncoder().encode(meta)
    let body = try #require(JSONSerialization.jsonObject(with: bytes) as? [String: Any])
    #expect(body["sealed"] as? Bool == false)
    #expect(body["epoch"] as? Int == 4)
    #expect(body["seq"] as? Int == 10)
    #expect((body["displayBounds"] as? [String: Double])?["x"] == -100)
    let packet = try framePacket(metadata: bytes, jpeg: Data(count: 153600))
    var slot = FrameSlot()
    let initialDrain = slot.enqueue(Data([0]), epoch: 3)
    let redundantDrain = slot.enqueue(packet, epoch: 4)
    #expect(initialDrain && !redundantDrain)
    #expect(slot.packetEpoch == 4)
    #expect(slot.take() == packet)
    #expect(slot.take() == nil)
    let restarted = slot.enqueue(Data([1]), epoch: 5)
    #expect(restarted)
}

@Test func secureRolesAreNotActionable() {
    for name in ["AXSecureTextField", "AXSecureTextArea", "AXPasswordField"] {
        #expect(secureRole(name, subrole: nil))
        #expect(secureRole("AXTextField", subrole: name))
    }
    #expect(!secureRole("AXButton", subrole: nil))
}

@Test func terminalInvalidationWinsConcurrentResume() throws {
    let authority = fixtureAuthority(try grant(), started: nowMs - 2000)
    authority.interrupt(.sealed)
    let started = DispatchSemaphore(value: 0)
    let finished = DispatchSemaphore(value: 0)
    DispatchQueue.global().async {
        started.wait()
        authority.interrupt(.stopped)
        finished.signal()
    }
    #expect(throws: ProtocolError.self) {
        try authority.resume(grantId: "fixture", expectedRequestId: "approval", expected: 2, phase: .sealed, verify: true) {
            started.signal()
            #expect(finished.wait(timeout: .now() + 1) == .success)
        }
    }
    #expect(authority.state.phase == .stopped && authority.state.epoch == 3)
}

@Test func visionOnlyRejectsEveryDispatch() throws {
    let auth = Authority(try grant(control: false, hybrid: false))
    let target = try recipientFixture()
    #expect(throws: ProtocolError.self) {
        try auth.dispatch(epoch: 1, sequence: 1, ticket: ticket(), recipient: target, fence: try testFence()) {
            Issue.record("Vision grant attempted a dispatch")
        }
    }
    #expect(auth.state.sequence == -1)
}

@Test func displaySelectionNeverFallsBackOrAcceptsDrift() throws {
    let pin = try recipientFixture().pin
    let bounds = pin.bounds.rect
    #expect(pin.matches(id: 5, frame: bounds, scale: 2, fingerprint: "hash"))
    #expect(!pin.matches(id: 1, frame: bounds, scale: 2, fingerprint: "hash"))
    #expect(!pin.matches(id: 5, frame: bounds.offsetBy(dx: 1, dy: 0), scale: 2, fingerprint: "hash"))
    #expect(!pin.matches(id: 5, frame: bounds, scale: 1, fingerprint: "hash"))
    #expect(!pin.matches(id: 5, frame: bounds, scale: 2, fingerprint: "changed"))
    let annotation = Annotation(rect: ScreenBounds(CGRect(x: -200, y: 0, width: 300, height: 120)), durationMs: nil)
    let approved = CGRect(x: -50, y: 0, width: 100, height: 50)
    #expect(annotation.clipped(to: approved, pin: pin) == CGRect(x: -50, y: 0, width: 50, height: 50))
}

@Test func offlinePerceptionAndSemanticAdmissionLatency() throws {
    let clock = ContinuousClock()
    let target = try recipientFixture()
    var diff = TileDiff()
    var pixels = [UInt8](repeating: 0, count: 256)
    let payload = Data(count: 153600)
    var slot = FrameSlot()
    let perception = try (1...100).map { _ in
        pixels[0] ^= 255
        return try clock.measure {
            let changed = diff.compare(pixels)
            let packet = try framePacket(metadata: JSONEncoder().encode(changed), jpeg: payload)
            slot.replace(packet)
        }
    }.sorted()
    #expect(slot.take()?.count ?? 0 > payload.count)
    print("Offline tile diff + packet n=100 p50=\(perception[49]) p95=\(perception[94])")

    let auth = fixtureAuthority(try grant(), started: nowMs - 2000)
    let raw = #"{"grantId":"fixture","epoch":1,"bundleId":"example.app","processId":42,"windowId":"17","displayId":5,"topologyFingerprint":"hash","targetGeneration":12,"role":"AXButton","authorizedAt":\#(nowMs),"fingerprint":"abc","expiresAt":9999999999999}"#
    let fence = try JSONDecoder().decode(ExecutionFence.self, from: Data(raw.utf8))
    var sequence: Int64 = 0
    var admitted = 0
    for scope in [auth.grant.scope, ControlScope.desktop] {
        let kinds = SemanticKind.allCases.filter { $0.allowed(in: scope, exclusiveControl: scope == .desktop) }
        #expect(kinds.count == (scope == .desktop ? 17 : 13))
        for kind in kinds {
            let samples = try (0..<100).map { _ in
                sequence += 1
                return try clock.measure {
                    guard SemanticKind(rawValue: kind.rawValue)?.allowed(in: scope, exclusiveControl: scope == .desktop) == true else { throw rejected }
                    if scope != .desktop {
                        try auth.dispatch(epoch: 1, sequence: sequence, ticket: ticket(), recipient: target, fence: fence) {
                            admitted += 1
                        }
                    }
                }
            }.sorted()
            let path = scope == .desktop ? "legacy scope only" : "live scope + fence"
            print("Offline \(path) \(kind.rawValue) n=100 p50=\(samples[49]) p95=\(samples[94])")
            #expect(samples[94] < .milliseconds(15))
        }
    }
    #expect(admitted == 1300)
    print("Signed hardware perception, AX execution vs legacy spawns p50/p95: NOT RUN")
}

@Test func browserWindowRequiresUniqueApprovedNativeIdentity() {
    let target = Target(bundleId: "com.google.Chrome", applicationName: "Chrome", processId: 42, windowId: "17", windowTitle: "Tab")
    let bounds = BrowserWindowBounds(pid: 42, left: -500, top: 20, width: 400, height: 300)
    let frame = CGRect(x: -500, y: 20, width: 400, height: 300)
    let approved = WindowInfo(pid: 42, id: 17, frame: frame, layer: 0)
    let other = WindowInfo(pid: 42, id: 18, frame: frame, layer: 0)
    #expect(bounds.match(target, pinned: frame, visible: [approved]) == 17)
    #expect(bounds.match(target, pinned: frame, visible: [approved, other]) == nil)
    #expect(bounds.match(target, pinned: frame, visible: [other]) == nil)
    #expect(bounds.match(target, pinned: frame.offsetBy(dx: 1, dy: 0), visible: [approved]) == nil)
    #expect(bounds.match(target, pinned: frame, visible: [WindowInfo(pid: 43, id: 17, frame: frame, layer: 0)]) == nil)
}

@Test func mutationResultAndSequenceAreCommittedTogether() throws {
    let auth = fixtureAuthority(try grant(), started: nowMs - 2000)
    let target = try recipientFixture()
    var mutations = 0
    func mutate(_ sequence: Int64) throws -> Int {
        try auth.dispatch(epoch: 1, sequence: sequence, ticket: ticket(), recipient: target, fence: try testFence()) {
            mutations += 1
            return -42 // Simulate an ambiguous AX timeout, not a pre-execution rejection.
        }
    }
    #expect(try mutate(1) == -42)
    #expect(throws: ProtocolError.self) { _ = try mutate(1) }
    auth.interrupt(.paused_takeover)
    #expect(throws: ProtocolError.self) { _ = try mutate(2) }
    #expect(mutations == 1)
    #expect(auth.state.sequence == 1)
}

private func ticket() -> Stillness { Stillness(touches: 0, deadline: nowMs + 5000) }
private func testFence(at: Int64 = nowMs) throws -> ExecutionFence {
    let raw = #"{"grantId":"fixture","epoch":1,"bundleId":"example.app","processId":42,"windowId":"17","displayId":5,"topologyFingerprint":"hash","targetGeneration":12,"role":"AXButton","authorizedAt":\#(at),"fingerprint":"abc","expiresAt":9999999999999}"#
    return try JSONDecoder().decode(ExecutionFence.self, from: Data(raw.utf8))
}

@Test func standbyStillnessAndAdmissionRaces() throws {
    let start = nowMs - 4000
    let auth = fixtureAuthority(try grant(), started: start)
    let fence = try testFence(at: start)
    let target = try recipientFixture()
    func ready(_ time: Int64, held: Bool = false) throws -> Stillness? {
        try auth.ready(epoch: 1, fence: fence, deadline: start + 5000, time: time, held: held)
    }
    #expect(try ready(start + 1499) == nil)
    #expect(try ready(start + 1500, held: true) == nil)
    #expect(throws: ProtocolError.self) { try ready(start + 5000) }
    let first = try #require(try ready(start + 1500))
    #expect(auth.touch(at: start + 1600, press: false) == nil)
    #expect(try ready(start + 3000) == nil)
    #expect(throws: ProtocolError.self) {
        try auth.dispatch(epoch: 1, sequence: 1, ticket: first, recipient: target, fence: fence) { Issue.record("stale ticket") }
    }
    let second = try #require(try ready(start + 3100))
    #expect(auth.touch(at: start + 3200, press: true) == nil)
    #expect(throws: ProtocolError.self) { try ready(start + 4900) }
    #expect(throws: ProtocolError.self) {
        try auth.dispatch(epoch: 1, sequence: 1, ticket: second, recipient: target, fence: fence) { Issue.record("press") }
    }
    #expect(auth.state.epoch == 1 && !auth.state.acting)
}

@Test func takeoverDuringPostAndTerminalTransitions() throws {
    let target = try recipientFixture()
    for phase in [Phase.paused_takeover, .sealed, .stopped] {
        let auth = fixtureAuthority(try grant(), started: nowMs - 2000)
        let fence = try testFence()
        auth.interrupt(phase)
        #expect(throws: ProtocolError.self) {
            try auth.dispatch(epoch: 1, sequence: 1, ticket: ticket(), recipient: target, fence: fence) { Issue.record("interrupted") }
        }
        auth.interrupt(.stopped)
        #expect(auth.state.phase == .stopped)
    }
    let auth = fixtureAuthority(try grant(), started: nowMs - 2000)
    #expect(throws: ProtocolError.self) {
        try auth.dispatch(epoch: 1, sequence: 1, ticket: ticket(), recipient: target, fence: testFence(at: nowMs - 59000)) { Issue.record("late approval") }
    }
    #expect(throws: ProtocolError.self) {
        try auth.dispatch(epoch: 1, sequence: 1, ticket: ticket(), recipient: target, fence: testFence()) {
            #expect(auth.state.acting)
            #expect(auth.touch(at: nowMs, press: false) == 2)
            #expect(auth.state.phase == .paused_takeover)
            throw rejected
        }
    }
    #expect(!auth.state.acting && auth.state.sequence == 1)
}

@Test func replyClassificationAndControlIdentity() throws {
    #if DEBUG && PO_TEST_AX_10MS
    let limit = 10
    #else
    let limit = 1000
    #endif
    for (status, elapsed, code) in [(AXError.cannotComplete, limit, "app_reply_timeout"), (.cannotComplete, limit - 1, "outcome_uncertain"), (.actionUnsupported, 2, "action_refused"), (.failure, 1200, "outcome_uncertain")] {
        do { try confirmAX(status, elapsed: UInt64(elapsed)); Issue.record("unexpected success") }
        catch let error as ProtocolError { #expect(error.code == code) }
    }
    let node = ["label": JSONValue(value: "button")]
    let digest = try controlDigest(parent: "window", node: node)
    #expect(try controlDigest(parent: "other", node: node) != digest)
    for key in ["ref", "role", "label", "enabled", "secure", "actions", "state", "bounds"] {
        var changed = node
        changed[key] = JSONValue(value: "changed")
        #expect(try controlDigest(parent: "window", node: changed) != digest)
    }
}

@Test func heldBeforeApprovalAndLateReleaseKeepStandby() throws {
    for id in [12, 256, 261] {
        let auth = fixtureAuthority(try grant(), started: nowMs - 5000)
        let time = nowMs
        _ = auth.touch(at: time - 3000, press: true, down: id)
        let fence = try testFence(at: time - 2000)
        func ready(_ at: Int64) throws -> Stillness? {
            try auth.ready(epoch: 1, fence: fence, deadline: time + 5000, time: at, held: false)
        }
        #expect(try ready(time) == nil)
        _ = auth.touch(at: time, press: false, up: id)
        #expect(try ready(time + 1499) == nil)
        #expect(try ready(time + 1500) != nil)
        #expect(auth.state.epoch == 1)
    }
}

@Test func streamAndWholeTreePrivacy() throws {
    #expect(try !grant().streamApproved)
    #expect(try grant(retention: "record").streamApproved)
    #expect(completeTree(0) { $0 == 0 ? [1, 2] : [] })
    #expect(!completeTree(0) { _ in [0] })
    #expect(!completeTree(0) { _ in Array(0..<maximumScannedElements) })
    #expect(!completeTree(0) { node in
        if node == 101 { throw rejected }
        return node == 0 ? Array(1...101) : []
    })
    let annotation = Annotation(rect: ScreenBounds(.zero), durationMs: 60000)
    #expect(annotation.lifetime == 60000)
    for kind in ["pointer_drag", "pointer_click", "key_chord"] { #expect(SemanticKind(rawValue: kind) == nil) }
}

private func fixtureAuthority(_ grant: LiveGrant, started: Int64) -> Authority {
    Authority(grant, started: started, history: InputHistory { _ in 100 })
}

@Test func completedInputBeforeTapDeliveryCannotSlipThroughAdmission() throws {
    let target = try recipientFixture()
    for type in [CGEventType.keyDown, .flagsChanged, .scrollWheel, .leftMouseDown, .rightMouseDown, .otherMouseDown, .mouseMoved] {
        // The session source has seen down AND up but the run loop hasn't serviced either.
        let pending = OSAllocatedUnfairLock(initialState: false)
        let history = InputHistory { event in
            if pending.withLock({ $0 }), event == type || event.rawValue == UInt32.max { return 0.02 }
            return 100
        }
        let auth = Authority(try grant(), started: nowMs - 3000, history: history)
        let fence = try testFence(at: nowMs - 2500)
        let ticket = try auth.waitForStillness(epoch: 1, fence: fence, deadline: nowMs + 5000) { false }
        pending.withLock { $0 = true }
        do {
            _ = try auth.dispatch(epoch: 1, sequence: 1, ticket: ticket, recipient: target, fence: fence) { Issue.record("delayed input") }
            Issue.record("admitted")
        } catch let error as ProtocolError {
            #expect(error.code == (type == .mouseMoved ? moved.code : rejected.code))
        }
        #expect(auth.state.sequence == -1 && auth.state.touches == 0 && auth.state.held.isEmpty)
        _ = auth.touch(at: nowMs, press: type != .mouseMoved)
        #expect(auth.state.phase == .active)
    }
    // Even if the entire stillness interval has since elapsed, an intervening press cancels.
    let history = InputHistory { _ in 2 }
    #expect(throws: ProtocolError.self) { try history.still(authorizedAt: 1000, since: 3500, time: 3500) }
    #expect(try !InputHistory { $0.rawValue == UInt32.max ? 2 : 100 }.still(authorizedAt: 1000, since: 1100, time: 3500))
}

@Test func delayedInputDuringMutationRequiresResumeBeforeTapDelivery() throws {
    let pending = OSAllocatedUnfairLock(initialState: false)
    let history = InputHistory { _ in pending.withLock { $0 ? 0 : 100 } }
    let auth = Authority(try grant(), started: nowMs - 3000, history: history)
    var epochs: [Int64] = []
    try auth.dispatch(epoch: 1, sequence: 1, ticket: ticket(), recipient: recipientFixture(), fence: testFence(),
                      takeover: { epochs.append($0) }) { pending.withLock { $0 = true } }
    #expect(epochs == [2])
    #expect(auth.state.phase == .paused_takeover && auth.state.sequence == 1 && !auth.state.acting)
    #expect(auth.touch(at: nowMs, press: true) == nil)
}

@Test func lifecycleInterruptionDuringActualStillnessWait() throws {
    for cause in ["pause", "abort", "stop", "permission_lost", "expiry", "display_changed", "sleep", "lock"] {
        let auth = fixtureAuthority(try grant(), started: nowMs - 3000)
        let watchdog = TakeoverWatchdog(authority: auth, interrupt: { _ in auth.interrupt(.stopped) }, takeover: { _ in })
        let waiting = DispatchSemaphore(value: 0)
        DispatchQueue.global().async {
            guard waiting.wait(timeout: .now() + 1) == .success else { return }
            switch cause {
            case "pause": auth.interrupt(.paused_takeover)
            case "abort": auth.interrupt(.sealed)
            case "permission_lost": watchdog.checkLifecycle(time: nowMs, permissions: false)
            case "expiry": watchdog.checkLifecycle(time: auth.grant.expiresAt, permissions: true)
            default: watchdog.interrupt(cause)
            }
        }
        let fence = try testFence()
        #expect(throws: ProtocolError.self) {
            try auth.waitForStillness(epoch: 1, fence: fence, deadline: nowMs + 2000) {
                waiting.signal()
                return true
            }
        }
        #expect(auth.state.phase == (cause == "pause" ? .paused_takeover : cause == "abort" ? .sealed : .stopped))
        #expect(auth.state.sequence == -1 && !auth.state.acting)
    }
}

@Test func resolutionTimeoutRepliesWhileBlockedAndFencesLateAXReturn() throws {
    let auth = fixtureAuthority(try grant(), started: nowMs - 3000)
    let target = try recipientFixture()
    let expired = DispatchSemaphore(value: 0)
    let fence = try testFence()
    let ready = try auth.waitForStillness(epoch: 1, fence: fence, deadline: nowMs + 5000) { false }
    let resolution = AXResolution(deadline: .now() + .milliseconds(30)) { expired.signal() }
    AXResolution.$current.withValue(resolution) {
        // Simulate a synchronous recipient lookup that won't return until after timeout.
        #expect(expired.wait(timeout: .now() + 1) == .success)
        #expect(throws: ProtocolError.self) {
            try auth.dispatch(epoch: 1, sequence: 1, ticket: ready, recipient: target, fence: fence) { Issue.record("late post") }
        }
        #expect(!resolution.finish())
        #expect(auth.state.sequence == -1)
    }
    let admitted = AXResolution(deadline: .now() + .seconds(1)) { Issue.record("false pre-execution reply") }
    try AXResolution.$current.withValue(admitted) {
        try auth.dispatch(epoch: 1, sequence: 1, ticket: ticket(), recipient: target, fence: testFence()) {
            #expect(!admitted.finish(resolvingOnly: true))
        }
    }
    #expect(admitted.finish())
}

@Test func convertedAXStateRejectsMixedAndPreservesStringChanges() throws {
    func digest(_ role: String, _ value: CFTypeRef?) throws -> String {
        let state = try #require(try controlState(role: role, value: value))
        return try controlDigest(parent: "parent", node: ["state": state])
    }
    for role in ["AXSwitch", "AXCheckBox", "AXRadioButton"] {
        let on = try digest(role, "On" as CFString)
        #expect(try digest(role, NSNumber(value: true)) == on)
        #expect(try digest(role, "1" as CFString) == on)
        #expect(try digest(role, "Off" as CFString) != on)
        let ambiguous: [CFTypeRef?] = [nil, "mixed" as CFString, NSNumber(value: 2), NSNumber(value: 0.5), NSNull()]
        for value in ambiguous { #expect(throws: ProtocolError.self) { try controlState(role: role, value: value) } }
    }
    let prefix = String(repeating: "a", count: 2048)
    #expect(try digest("AXButton", prefix as CFString) != digest("AXButton", (prefix + "x") as CFString))
}

@Test func liveSubtreeCannotSkipAncestorValidation() throws {
    let pin = try recipientFixture().pin
    let scope = try grant().scope
    #expect(throws: ProtocolError.self) { try semanticObservation(scope: scope, query: ObservationQuery(root: "1.2"), pin: pin) }
}

@Test func queuedKeyboardCallbacksAndStopShortcutWithoutPosting() throws {
    let delivered = OSAllocatedUnfairLock(initialState: false)
    let history = InputHistory { type in
        if delivered.withLock({ $0 }), type == .keyDown || type.rawValue == UInt32.max { return 0.01 }
        return 100
    }
    let auth = Authority(try grant(), started: nowMs - 3000, history: history)
    let watchdog = TakeoverWatchdog(authority: auth, interrupt: { _ in auth.interrupt(.stopped) }, takeover: { _ in })
    let fence = try testFence(at: nowMs - 2000)
    let ready = try auth.waitForStillness(epoch: 1, fence: fence, deadline: nowMs + 5000) { false }
    let down = try #require(CGEvent(keyboardEventSource: nil, virtualKey: 12, keyDown: true))
    let up = try #require(CGEvent(keyboardEventSource: nil, virtualKey: 12, keyDown: false))
    delivered.withLock { $0 = true }
    #expect(throws: ProtocolError.self) {
        try auth.dispatch(epoch: 1, sequence: 1, ticket: ready, recipient: recipientFixture(), fence: fence) { Issue.record("key race") }
    }
    watchdog.note(.keyDown, down)
    watchdog.note(.keyUp, up)
    #expect(auth.state.held.isEmpty && auth.state.touches == 2 && auth.state.sequence == -1)
    let stop = try #require(CGEvent(keyboardEventSource: nil, virtualKey: 53, keyDown: true))
    stop.flags = [.maskCommand, .maskShift]
    watchdog.note(.keyDown, stop)
    #expect(auth.state.phase == .stopped)
}

@Test func ephemeralStandbyDriftRevokesEvenAfterRestore() throws {
    let pin = CGRect(x: 5, y: 6, width: 100, height: 80)
    func snapshot(_ rect: CGRect) -> [WindowInfo] { [WindowInfo(pid: 42, id: 17, frame: rect, layer: 0)] }
    for frame in [pin.offsetBy(dx: 1, dy: 0), pin.insetBy(dx: 1, dy: 1), pin] {
        let auth = fixtureAuthority(try grant(), started: nowMs - 3000)
        guard case .window(let target) = auth.grant.scope else { Issue.record("missing window"); return }
        let watchdog = TakeoverWatchdog(authority: auth, interrupt: { reason in
            #expect(reason == "target_changed")
            auth.interrupt(.stopped)
        }, takeover: { _ in Issue.record("not input") })
        watchdog.checkGeometry(target, bounds: pin, windows: snapshot(pin))
        let fence = try testFence()
        let pending = try #require(try auth.ready(epoch: 1, fence: fence, deadline: nowMs + 5000, time: nowMs, held: false))
        if frame == pin {
            // AX notification delivered after a move and restore between snapshots.
            watchdog.geometryChanged()
        } else {
            watchdog.checkGeometry(target, bounds: pin, windows: snapshot(frame))
        }
        watchdog.checkGeometry(target, bounds: pin, windows: snapshot(pin))
        #expect(auth.state.phase == .stopped && auth.state.epoch == 2)
        #expect(throws: ProtocolError.self) {
            try auth.dispatch(epoch: 1, sequence: 1, ticket: pending, recipient: recipientFixture(), fence: fence) {
                Issue.record("restoring bounds revived approval")
            }
        }
    }
}

@Test func finalTargetRequiresNameEvenWithMatchingFingerprint() throws {
    var node = ["bounds": JSONValue(value: ScreenBounds(.zero)), "fingerprint": JSONValue(value: "match")]
    for label in [nil, "", "  ", "\t\n"] as [String?] {
        node["label"] = label.map { JSONValue(value: $0) }
        for kind in SemanticKind.allCases where kind != .scroll {
            #expect(throws: ProtocolError.self) { try verifyActionTarget(node, fingerprint: "match", kind: kind) }
        }
        try verifyActionTarget(node, fingerprint: "match", kind: .scroll)
        #expect(throws: ProtocolError.self) { try verifyActionTarget(node, fingerprint: "changed", kind: .scroll) }
    }
    node["label"] = JSONValue(value: "Open")
    try verifyActionTarget(node, fingerprint: "match", kind: .press)
    node["bounds"] = nil
    #expect(throws: ProtocolError.self) { try verifyActionTarget(node, fingerprint: "match", kind: .scroll) }
}

@Test func delayedPressUsesOccurrenceNotDeliveryTime() throws {
    let auth = fixtureAuthority(try grant(), started: nowMs - 5000)
    let watchdog = TakeoverWatchdog(authority: auth, interrupt: { _ in auth.interrupt(.stopped) }, takeover: { _ in })
    let approval = nowMs - 3000
    let fence = try testFence(at: approval)
    let event = try #require(CGEvent(source: nil))
    let uptime = DispatchTime.now().uptimeNanoseconds
    func ready() throws -> Stillness? {
        try auth.ready(epoch: 1, fence: fence, deadline: nowMs + 5000, time: nowMs, held: false)
    }
    event.timestamp = uptime - 4_000_000_000
    watchdog.note(.scrollWheel, event)
    #expect(try ready() != nil)
    event.timestamp = uptime - 2_000_000_000
    watchdog.note(.scrollWheel, event)
    event.timestamp = uptime - 4_000_000_000
    watchdog.note(.scrollWheel, event)
    #expect(auth.state.lastPress > approval)
    #expect(throws: ProtocolError.self) { try ready() }
}


@Test func backgroundOperationsAreNarrowAndPrivate() throws {
    var node: [String: JSONValue] = [
        "role": JSONValue(value: "AXTextField"), "label": JSONValue(value: "Query"),
        "enabled": JSONValue(value: true), "secure": JSONValue(value: false),
        "bounds": JSONValue(value: 1), "fingerprint": JSONValue(value: "test"),
        "actions": JSONValue(value: SemanticKind.allCases.map { JSONValue(value: $0.rawValue) }),
    ]
    #expect(backgroundActions(node).isEmpty)
    node["value"] = JSONValue(value: "")
    #expect(backgroundActions(node) == ["set_value"])
    node["value"] = JSONValue(value: "Human draft")
    #expect(backgroundActions(node).isEmpty)
    #expect(backgroundNode(node)["value"] == nil)
    node["role"] = JSONValue(value: "AXRow")
    node["expanded"] = JSONValue(value: 0)
    #expect(backgroundActions(node) == ["expand"])
    node["expanded"] = JSONValue(value: 1)
    #expect(backgroundActions(node) == ["collapse"])
    node["role"] = JSONValue(value: "AXScrollArea")
    #expect(backgroundActions(node) == ["scroll"])
    node["secure"] = JSONValue(value: true)
    #expect(backgroundActions(node).isEmpty)
}

@Test func aWindowKeepsItsReferenceThroughPopupsAndNewTitles() {
    let page = (id: "58-0", label: "Google Chrome: Shirts")
    let reference = markedReference(page.id, window: page.label, role: "AXWindow", label: page.label)
    #expect(rootNamed(reference, in: [page, (id: "9-0", label: "Notes: List")]) == "58-0")
    // Suggestions open as a window of their own and take the first number.
    #expect(rootNamed(reference, in: [(id: "58-0", label: "Google Chrome: Window"), (id: "58-1", label: page.label)]) == "58-1")
    // The page loaded and has another title now.
    #expect(rootNamed(reference, in: [(id: "58-0", label: "Google Chrome: Linen Shirt")]) == "58-0")
    // Never a window of another app.
    #expect(rootNamed(reference, in: [(id: "9-0", label: page.label)]) == nil)
    #expect(rootNamed("58-0.3.1@abcd", in: [page]) == nil)
}

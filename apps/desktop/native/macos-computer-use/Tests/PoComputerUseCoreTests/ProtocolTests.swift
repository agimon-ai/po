import PoComputerUseCore
import Foundation
import Testing

@Test func decodesVerifiedActivationFixture() throws {
    let data = Data(#"{"grantId":"fixture-grant","expiresAt":2000,"payload":{"target":{"bundleId":"com.example.fixture","applicationName":"Fixture","processId":42,"windowId":"7","windowTitle":"Document"}}}"#.utf8)
    let activation = try JSONDecoder().decode(ActivationEnvelope.self, from: data)
    #expect(activation.grantId == "fixture-grant")
    guard case .window(let target) = activation.payload.scope else { Issue.record("expected a window scope"); return }
    #expect(target.processId == 42)
    #expect(target.windowId == "7")
}

@Test func aWindowIsFoundByItsPlaceAndThenItsTitle() {
    let frame = CGRect(x: 40, y: 60, width: 520, height: 420), other = CGRect(x: 0, y: 0, width: 800, height: 600)
    #expect(windowIndex(title: "Inbox", frame: frame, among: [("Other", other), ("Inbox - Google Chrome \u{2013} Work", frame)]) == 1)
    #expect(windowIndex(title: "Inbox", frame: frame, among: [("Maps - Google Chrome", frame), ("Inbox - Google Chrome", frame)]) == 1)
    #expect(windowIndex(title: "Inbox", frame: frame, among: [("Maps", frame), ("News", frame)]) == nil)
    #expect(windowIndex(title: "Inbox", frame: frame, among: [("Inbox", other), (nil, nil)]) == nil)
}

@Test func decodesWholeDesktopActivation() throws {
    let data = Data(#"{"grantId":"fixture-grant","expiresAt":2000,"payload":{"target":{"scope":"desktop"}}}"#.utf8)
    let activation = try JSONDecoder().decode(ActivationEnvelope.self, from: data)
    #expect(activation.payload.scope == .desktop)
}

@Test func rejectsAnUnknownScope() {
    let data = Data(#"{"grantId":"fixture-grant","expiresAt":2000,"payload":{"target":{"scope":"everything"}}}"#.utf8)
    #expect(throws: DecodingError.self) { try JSONDecoder().decode(ActivationEnvelope.self, from: data) }
}

@Test func decodesOperationAuthorizationPath() throws {
    let data = Data(#"{"activation":{"target":{"bundleId":"com.example.fixture","applicationName":"Fixture","processId":42,"windowId":"7","windowTitle":"Document"}},"authorizationPath":"/tmp/grant","request":{"kind":"press","snapshotId":"snapshot","elementRef":"0"}}"#.utf8)
    let operation = try JSONDecoder().decode(OperationEnvelope.self, from: data)
    #expect(operation.authorizationPath == "/tmp/grant")
}
@Test func sensitiveInputRequiresTheActualOwnerOfTheApprovedWindow() throws {
    let target = Target(bundleId: "com.example.fixture", applicationName: "Fixture", processId: 42, windowId: "7", windowTitle: "Document")
    try validateSensitiveRecipient(scope: .window(target), expected: "com.example.fixture", ownerBundleId: "com.example.fixture")
    #expect(throws: ProtocolError.self) { try validateSensitiveRecipient(scope: .desktop, expected: "com.example.fixture", ownerBundleId: "com.example.fixture") }
    #expect(throws: ProtocolError.self) { try validateSensitiveRecipient(scope: .window(target), expected: "com.other.app", ownerBundleId: "com.other.app") }
    #expect(throws: ProtocolError.self) { try validateSensitiveRecipient(scope: .window(target), expected: "com.example.fixture", ownerBundleId: "com.other.app") }
    #expect(throws: ProtocolError.self) { try validateSensitiveRecipient(scope: .window(target), expected: "com.example.fixture", ownerBundleId: nil) }
}

@Test func rejectsUnboundedSemanticReferences() {
    #expect(throws: ProtocolError.self) { try boundedString(String(repeating: "x", count: 257), maximum: 256, label: "elementRef") }
}

@Test func observationBoundsStayConservative() {
    #expect(maximumObservedElements == 500)
    #expect(maximumObservationDepth == 60)
}

@Test func observationQueryRoundTripsThroughTheSnapshotId() throws {
    let query = try ObservationQuery(root: "dock", label: "chat", role: "AXButton", offset: 50, limit: 50)
    #expect(try ObservationQuery.of(snapshotId: query.snapshotId(hash: "abc")) == query)
    #expect(try ObservationQuery().snapshotId(hash: "abc") == "abc")
    #expect(throws: ProtocolError.self) { try ObservationQuery.of(snapshotId: "abc~not-base64") }
}

@Test func observationQueryRejectsOutOfBoundsPages() {
    #expect(throws: ProtocolError.self) { try ObservationQuery(limit: maximumObservedElements + 1) }
    #expect(throws: ProtocolError.self) { try ObservationQuery(offset: maximumScannedElements + 1) }
    // A forged snapshot id cannot smuggle a larger page past the bounds.
    let forged = "abc~" + Data(#"{"limit":100000}"#.utf8).base64EncodedString()
    #expect(throws: ProtocolError.self) { try ObservationQuery.of(snapshotId: forged) }
}

@Test func protectedAppsAreNeverControllable() {
    #expect(controllableBundle("ai.agimon.po-desktop"))
    #expect(controllableBundle("com.apple.systempreferences"))
    #expect(!controllableBundle("com.apple.Passwords"))
    #expect(controllableBundle("com.openai.chat"))
}

@Test func captureCallbacksSettleOnSuccessErrorMissingAndLateResults() async throws {
    let value: Int = try await awaitCaptureCallback("capture") { complete in
        complete(42, nil)
        complete(99, nil)
    }
    #expect(value == 42)
    await #expect(throws: ProtocolError.self) {
        let _: Int = try await awaitCaptureCallback("capture") { complete in
            complete(nil, ProtocolError.invalid("denied"))
        }
    }
    await #expect(throws: ProtocolError.self) {
        let _: Int = try await awaitCaptureCallback("capture") { complete in complete(nil, nil) }
    }
    do {
        let _: Int = try await awaitCaptureCallback("capture", timeout: .milliseconds(10)) { _ in }
        Issue.record("A missing callback must time out.")
    } catch {
        #expect(error.localizedDescription == "capture timed out.")
    }
    let (callbacks, callbackSink) = AsyncStream<@Sendable (Int?, (any Error)?) -> Void>.makeStream()
    await #expect(throws: ProtocolError.self) {
        let _: Int = try await awaitCaptureCallback("capture", timeout: .milliseconds(10)) { complete in
            callbackSink.yield(complete)
            callbackSink.finish()
        }
    }
    for await complete in callbacks { complete(1, nil) }
    let (started, startSignal) = AsyncStream<Void>.makeStream()
    let cancelled = Task {
        let value: Int = try await awaitCaptureCallback("capture") { _ in
            startSignal.yield(())
            startSignal.finish()
        }
        return value
    }
    for await _ in started { break }
    cancelled.cancel()
    await #expect(throws: CancellationError.self) { try await cancelled.value }
}

@Test func activationWithoutAnExpiryHasNoLimit() throws {
    let data = Data(#"{"grantId":"fixture-grant","payload":{"target":{"scope":"desktop"}}}"#.utf8)
    #expect(try JSONDecoder().decode(ActivationEnvelope.self, from: data).expiresAt == nil)
}

@Test func recordsLongEnoughToBeUseful() {
    let bytesPerSecond = (recordingBitRate(width: 3024, height: 1964) + 2 * 128_000) / 8
    #expect(recordingStopBytes / bytesPerSecond > 16 * 60)
    #expect(recordingStopBytes < maximumRecordingBytes)
    #expect(recordingBitRate(width: 200, height: 100) == 1_000_000)
    #expect(recordingBitRate(width: 8000, height: 6000) == 8_000_000)
}

@Test func recordsEveryPixelTheEncoderAccepts() {
    #expect(recordingSize(width: 1512, height: 982, scale: 2) == (3024, 1964))
    #expect(recordingSize(width: 1920, height: 1080, scale: 1) == (1920, 1080))
    #expect(recordingSize(width: 2560, height: 1440, scale: 2) == (4096, 2304))
    #expect(recordingSize(width: 1440, height: 2560, scale: 2) == (2304, 4096))
    #expect(recordingSize(width: 401, height: 301, scale: 1) == (400, 300))
    #expect(recordingSize(width: 0, height: 0, scale: 0) == (2, 2))
}

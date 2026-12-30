import ApplicationServices
import Foundation
import Testing
@testable import PoComputerUseCore

@Test func chromeSuggestionPopupDoesNotDisplaceFocusedBrowserRoot() {
    let before = ["browser", "other"]
    let after = ["suggestions"] + before
    let ordered = chromeWindowOrder(after) { $0 == "browser" }
    #expect(ordered == ["browser", "suggestions", "other"])
    #expect(ordered.first == chromeWindowOrder(before) { $0 == "browser" }.first)
    #expect(chromeWindowOrder(after) { $0 == "missing" } == after)
}

@Test func fieldKeysAreClosedAndNeverTakeValue() throws {
    func key(_ json: String) throws -> FieldKey {
        try FieldKey(JSONDecoder().decode(OperationEnvelope.Request.self, from: Data(json.utf8)))
    }
    #expect(try key(#"{"key":"Enter","text":"https://example.org"}"#).code == 36)
    #expect(try key(#"{"key":"Tab"}"#).code == 48)
    #expect(try key(#"{"key":"Escape","text":""}"#).code == 53)
    for json in [#"{}"#, #"{"key":"Return"}"#, #"{"key":"Command+Tab"}"#,
                 #"{"key":"Tab","value":""}"#, #"{"key":"Enter","sensitiveBundleId":"app"}"#] {
        #expect(throws: ProtocolError.self) { try key(json) }
    }
}

@Test func fieldTextIsAnOptionalByteExactCondition() {
    #expect(matchesExpectedText(nil, current: nil))
    #expect(matchesExpectedText(nil, current: "anything"))
    #expect(matchesExpectedText("", current: ""))
    #expect(!matchesExpectedText("", current: nil))
    #expect(!matchesExpectedText("café", current: "cafe\u{301}"))
    #expect(!matchesExpectedText("query", current: "query "))
    let long = String(repeating: "a", count: 2048)
    #expect(!matchesExpectedText(long, current: long + "b"))
}

@Test func onlyExclusiveControlMayPressKeys() throws {
    func approved(_ json: String) throws -> Bool {
        let activation = try JSONDecoder().decode(ActivationEnvelope.Payload.self, from: Data(json.utf8))
        return SemanticKind.key_press.allowed(in: activation.scope, exclusiveControl: activation.exclusiveControl)
    }
    #expect(try approved(#"{"target":{"scope":"desktop"},"access":["see","control"]}"#))
    #expect(try !approved(#"{"target":{"scope":"desktop"},"access":["see"]}"#))
    #expect(try !approved(#"{"target":{"scope":"desktop"},"execution":"background"}"#))
    let scope = ControlScope.window(Target(bundleId: "example.app", applicationName: "App", processId: 42,
                                           windowId: "1", windowTitle: "Doc"))
    #expect(SemanticKind.key_press.allowed(in: scope, exclusiveControl: true))
    #expect(!SemanticKind.key_press.allowed(in: scope))
    #expect(backgroundActions(["actions": JSONValue(value: [JSONValue(value: "key_press")])]).isEmpty)
}

@Test func advertiseOnlyDistinctUsefulActions() {
    func actions(_ role: String, _ native: [String], state: Int? = nil, enabled: Bool = true) -> [SemanticKind] {
        advertisedActions(role: role, enabled: enabled, native: native, checked: state, expanded: state) {
            $0 == kAXSelectedTextAttribute || (role == "AXRow" && $0 == kAXExpandedAttribute)
        }
    }
    #expect(actions("AXButton", ["AXPress"]) == [.press])
    #expect(actions("AXButton", ["AXPress", "AXScrollToVisible"]) == [.press, .scroll_to])
    #expect(actions("AXButton", ["AXPress", "AXShowMenu"]) == [.press, .perform])
    #expect(actions("AXTextField", []) == [.type])
    #expect(actions("AXTextArea", ["AXPress"], enabled: false).isEmpty)
    #expect(actions("AXCheckBox", ["AXPress"], state: 1) == [.press, .uncheck])
    #expect(actions("AXSwitch", ["AXPress"], state: 0) == [.press, .check])
    #expect(actions("AXRow", [], state: 0) == [.expand])
    #expect(actions("AXRow", [], state: 1) == [.collapse])
    #expect(actions("AXRow", []) == [.expand, .collapse])
}

@Test func reportsTheStateOfAnyControlThatHasOne() {
    func states(_ role: String, _ numbers: [String: NSNumber] = [:], text: [String: NSString] = [:]) -> [String: Bool] {
        var values: [String: CFTypeRef] = numbers
        for (name, value) in text { values[name] = value }
        return controlStates(role: role, values: values)
    }
    #expect(states("AXButton").isEmpty)
    #expect(states("AXButton", [kAXExpandedAttribute: true]) == ["expanded": true])
    #expect(states("AXPopUpButton", [kAXExpandedAttribute: 0]) == ["expanded": false])
    #expect(states("AXRow", [kAXDisclosingAttribute: true, kAXSelectedAttribute: true]) == ["expanded": true, "selected": true])
    #expect(states("AXCheckBox", [kAXValueAttribute: 1]) == ["checked": true])
    // Mixed is neither on nor off, and a text value is no state.
    #expect(states("AXCheckBox", [kAXValueAttribute: 2]).isEmpty)
    #expect(states("AXTextField", text: [kAXValueAttribute: "1"]).isEmpty)
    #expect(states("AXMenuItem", text: [kAXMenuItemMarkCharAttribute: "✓"]) == ["checked": true])
    #expect(states("AXLink", text: ["AXARIACurrent": "page"]) == ["selected": true])
    #expect(states("AXLink", [kAXSelectedAttribute: false], text: ["AXARIACurrent": "false"]).isEmpty)
}

@Test func wireAliasesRequireTheirUnderlyingCapability() {
    #expect(supportsAction(.toggle, offered: ["press"], role: "AXSwitch", nativeName: nil))
    #expect(!supportsAction(.toggle, offered: ["press"], role: "AXButton", nativeName: nil))
    #expect(supportsAction(.check, offered: ["uncheck"], role: "AXCheckBox", nativeName: nil))
    #expect(supportsAction(.collapse, offered: ["expand"], role: "AXRow", nativeName: nil))
    #expect(supportsAction(.perform, offered: ["press"], role: "AXButton", nativeName: "AXPress"))
    #expect(!supportsAction(.perform, offered: ["press"], role: "AXButton", nativeName: "AXShowMenu"))
    #expect(!supportsAction(.key_press, offered: ["type"], role: "AXTextField", nativeName: nil))
}

@Test func keyDeliveryRechecksRecipientThenAuthorization() throws {
    var sends = 0
    for current: Int? in [nil, 99] {
        #expect(throws: ProtocolError.self) {
            try deliverFieldKey(42, current: { current }, authorizedSend: { sends += 1; return .success })
        }
    }
    #expect(throws: ProtocolError.self) {
        try deliverFieldKey(42, current: { 42 }, authorizedSend: { throw rejected })
    }
    #expect(sends == 0)
    _ = try deliverFieldKey(42, current: { 42 }, authorizedSend: { sends += 1; return .success })
    #expect(sends == 1)
}

@Test func onlyAnOrderedKeyPairFromThisSendConfirmsRouting() {
    let receipt = FieldKeyReceipt()
    let mode = CFRunLoopMode(rawValue: "TestKeyReceipt" as CFString)
    receipt.note(.keyDown, tag: 0)
    receipt.note(.keyUp, tag: receipt.tag)
    #expect(receipt.wait(in: mode, timeout: 0) == .cannotComplete)
    receipt.note(.keyDown, tag: receipt.tag)
    receipt.note(.keyUp, tag: 0)
    receipt.note(.flagsChanged, tag: receipt.tag)
    #expect(receipt.wait(in: mode, timeout: 0) == .cannotComplete)
    receipt.note(.keyUp, tag: receipt.tag)
    #expect(receipt.wait(in: mode, timeout: 0) == .success)
}

@Test func aMissingKeyReceiptNeverReplaysTheKey() throws {
    var sent = 0
    let status = try deliverFieldKey(42, current: { 42 }) {
        sent += 1
        let receipt = FieldKeyReceipt()
        receipt.note(.keyDown, tag: receipt.tag)
        return receipt.wait(in: CFRunLoopMode(rawValue: "TestNoKeyUp" as CFString), timeout: 0)
    }
    #expect(sent == 1)
    #expect(status == .cannotComplete)
    #expect(unconfirmed(status).code == "action_unconfirmed")
}
@Test func missingProtectionValueRequiresConfirmedUnsupportedAttribute() {
    #expect(protectionUnsupported([kAXRoleAttribute, kAXValueAttribute]))
    #expect(!protectionUnsupported([kAXRoleAttribute, "AXProtectedContent"]))
    #expect(!protectionUnsupported(nil))
    #expect(!protectionUnsupported([]))
}

@Test func aRefusedKeySaysWhatIsInTheWay() {
    #expect(keyObstacle(app: "Notes", front: "Safari", windowHasKeyboard: true, fieldHasKeyboard: true)
        == "Not sent: Notes is not in front, Safari is. Keys go to the window in front.")
    #expect(keyObstacle(app: "Notes", front: "Notes", windowHasKeyboard: false, fieldHasKeyboard: false)
        .contains("another window of Notes is in front"))
    #expect(keyObstacle(app: "Notes", front: "Notes", windowHasKeyboard: true, fieldHasKeyboard: false)
        == "Not sent: the field does not have the keyboard.")
    #expect(keyObstacle(app: "Notes", front: nil, windowHasKeyboard: true, fieldHasKeyboard: true).contains("no app is in front"))
    #expect(missingAction("press", offered: ["focus", "set_value"]) == "Not sent: that element does not offer press. It offers focus, set_value.")
    #expect(missingAction("press", offered: []).contains("It offers nothing."))
}

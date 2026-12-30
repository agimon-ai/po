import ApplicationServices
import Foundation
import Testing
@testable import PoComputerUseCore

// AX handles supply identity only. No attributes, permissions or pixels are requested.
private func fixture(_ role: String, _ overrides: [String: (AXError, CFTypeRef?)] = [:]) throws -> ImageNode {
    try inspectImageNode(AXUIElementCreateApplication(getpid())) { name in
        if let result = overrides[name] { return result }
        if name == kAXRoleAttribute { return (.success, role as CFString) }
        return (.attributeUnsupported, nil)
    }.0
}

@Test func unsupportedChildrenRequireKnownLeaves() throws {
    #expect(try fixture("AXButton").childCount == 0)
    for role in ["AXWindow", "AXGroup", "AXWebArea", "AXCustom"] {
        #expect(throws: ProtocolError.self) { try fixture(role) }
    }
    for status in [AXError.noValue, .cannotComplete, .success] {
        #expect(throws: ProtocolError.self) { try fixture("AXButton", [kAXChildrenAttribute: (status, nil)]) }
    }
    let child = AXUIElementCreateApplication(getpid())
    let root = try fixture("AXWindow", [kAXChildrenAttribute: (.success, [child] as NSArray),
                                        "AXProtectedContent": (.success, kCFBooleanFalse)])
    #expect(root.childCount == 1)
}

@Test func malformedOrProtectedAttributesRejectImage() {
    let bad: [(String, CFTypeRef?)] = [
        (kAXRoleAttribute, "" as CFString), (kAXRoleAttribute, NSNumber(value: 1)),
        (kAXRoleAttribute, "AXPasswordField" as CFString), (kAXSubroleAttribute, "AXSecureTextField" as CFString),
        (kAXSubroleAttribute, NSNumber(value: 0)), (kAXSubroleAttribute, nil),
        ("AXProtectedContent", kCFBooleanTrue), ("AXProtectedContent", NSNumber(value: 0)),
        ("AXProtectedContent", "false" as CFString), (kAXChildrenAttribute, ["invalid"] as NSArray)
    ]
    for (name, value) in bad {
        #expect(throws: ProtocolError.self) { try fixture("AXButton", [name: (.success, value)]) }
    }
}

@Test func disappearingPasswordCannotBeApprovedByLaterCleanTree() async {
    var checks = 0
    var captures = 0
    let image = try? await checkedScreenshot(inspect: {
        checks += 1
        return [try fixture(checks == 1 ? "AXSecureTextField" : "AXButton")]
    }) { captures += 1; return 1 }
    #expect(image == nil)
    #expect(captures == 0)
}

@Test func requestedImageRequiresTwoMatchingCleanChecks() async {
    for after in ["AXButton", "AXStaticText", "AXGroup", "AXPasswordField"] {
        var checks = 0
        var captures = 0
        let image = try? await checkedScreenshot(inspect: {
            checks += 1
            return [try fixture(checks == 1 ? "AXButton" : after)]
        }) { captures += 1; return 1 }
        #expect(checks == 2)
        #expect(captures == 1)
        #expect((image != nil) == (after == "AXButton"))
    }
}

@Test func ordinaryElementsWithoutASubroleAreNotSuspicious() throws {
    func read(_ role: String, _ subrole: (AXError, CFTypeRef?)) throws -> String {
        try validatedRole { name in
            switch name {
            case kAXRoleAttribute: (.success, role as CFString)
            case kAXSubroleAttribute: subrole
            default: (.attributeUnsupported, nil)
            }
        }.0
    }
    for role in ["AXMenuItem", "AXGroup", "AXButton", "AXList"] { #expect(try read(role, (.noValue, nil)) == role) }
    #expect(throws: ProtocolError.self) { try read("AXTextField", (.success, "AXSecureTextField" as CFString)) }
    #expect(throws: ProtocolError.self) { try read("AXSecureTextField", (.noValue, nil)) }
}

@Test func uncertainSecurityAttributesRejectControlAndImage() {
    for attribute in [kAXRoleAttribute, kAXSubroleAttribute, "AXProtectedContent"] {
        for status in [AXError.noValue, .cannotComplete, .success] where attribute != kAXSubroleAttribute || status != .noValue {
            #expect(throws: ProtocolError.self) {
                try validatedRole { name in
                    if name == attribute { return (status, nil) }
                    if name == kAXRoleAttribute { return (.success, "AXButton" as CFString) }
                    return (.attributeUnsupported, nil)
                }
            }
            #expect(throws: ProtocolError.self) { try fixture("AXButton", [attribute: (status, nil)]) }
        }
    }
}

@Test func legacyCommandsRejectLiveActivation() throws {
    let decoder = JSONDecoder()
    let legacy = Data(#"{"target":{"scope":"desktop"}}"#.utf8)
    #expect(try decoder.decode(ActivationEnvelope.Payload.self, from: legacy).scope == .desktop)
    let live = Data(#"{"grantMode":"live_desktop","target":{"scope":"desktop"}}"#.utf8)
    #expect(throws: ProtocolError.self) { try decoder.decode(ActivationEnvelope.Payload.self, from: live) }
}

@Test func newProtectedWindowIsHiddenOnceThenEndsTheShare() throws {
    var hidden = HiddenWindows()
    #expect(try hidden.admit([]))
    #expect(try !hidden.admit([7]))
    #expect(hidden.ids == [7])
    #expect(try hidden.admit([]))
    #expect(try !hidden.admit([8, 9]))
    #expect(hidden.ids == [7, 8, 9])
    #expect(throws: ProtocolError.self) { try hidden.admit([8]) }
}

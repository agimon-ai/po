import Foundation
import XCTest

@testable import PoIosCore

final class ProtocolTests: XCTestCase {
  func testParsesARequest() throws {
    let request = try parseRequest(
      #"{"v":1,"id":7,"op":"observe","udid":"11111111-2222-3333-4444-555555555555","deviceSet":"/d","developerDir":"/X","params":{"a":1}}"#
    )
    XCTAssertEqual(request.version, 1)
    XCTAssertEqual(request.id, 7)
    XCTAssertEqual(request.op, "observe")
    XCTAssertEqual(request.udid, "11111111-2222-3333-4444-555555555555")
    XCTAssertEqual(request.deviceSet, "/d")
    XCTAssertEqual(request.developerDir, "/X")
    XCTAssertEqual(request.params["a"] as? Int, 1)
  }

  func testRejectsMalformedRequests() {
    XCTAssertThrowsError(try parseRequest("not json")) { error in
      XCTAssertEqual((error as? HelperError)?.code, "IOS_INVALID_ARGUMENT")
    }
    XCTAssertThrowsError(try parseRequest(#"{"op":"probe"}"#))
    XCTAssertThrowsError(try parseRequest(#"{"id":1}"#))
    XCTAssertEqual(requestId(#"{"id":3}"#), 3)
    XCTAssertNil(requestId("nope"))
  }

  func testHidKeyboardMappingAndUnicodeRefusal() throws {
    let strokes = try hidKeystrokes("Po #@;/'\n")
    XCTAssertEqual(strokes.map(\.usage), [19, 18, 44, 32, 31, 51, 56, 52, 40])
    XCTAssertEqual(strokes.map(\.shift), [true, false, false, true, true, false, false, false, false])
    XCTAssertThrowsError(try hidKeystrokes("prefix ✓"))
    XCTAssertThrowsError(try hidKeystrokes("K"))
    XCTAssertThrowsError(try hidKeystrokes("\u{0}"))
    XCTAssertEqual(try hidKeystrokes("\r").map(\.usage), [40])
  }

  func testSensitiveInputBindingRequiresAnExactBundleIdAndTypeAction() throws {
    try validateAction(["kind": "type", "text": "synthetic", "expectedBundleId": "com.example.app"])
    for target: Any in ["", "*", "com.example.*", " com.example.app", 42] {
      XCTAssertThrowsError(try validateAction(["kind": "type", "text": "synthetic", "expectedBundleId": target]))
    }
    XCTAssertThrowsError(try validateAction(["kind": "tap", "x": 1.0, "y": 2.0, "expectedBundleId": "com.example.app"]))
  }

  func testNormalizesSecureRoleBeforeValueRead() {
    XCTAssertEqual(normalizedAccessibilityRole("AXTextField", subrole: "AXSecureTextField"), "SecureTextField")
    XCTAssertEqual(normalizedAccessibilityRole("AXSecureTextField", subrole: nil), "SecureTextField")
    XCTAssertEqual(normalizedAccessibilityRole("AXButton", subrole: nil), "Button")
    XCTAssertEqual(normalizedAccessibilityRole("TextField", subrole: nil), "TextField")
  }

  func testEncodesRepliesAndErrors() throws {
    let reply = try XCTUnwrap(
      JSONSerialization.jsonObject(with: Data(encodeReply(id: 2, result: ["x": 1]).utf8)) as? [String: Any])
    XCTAssertEqual(reply["id"] as? Int, 2)
    XCTAssertEqual(reply["ok"] as? Bool, true)
    XCTAssertEqual((reply["result"] as? [String: Any])?["x"] as? Int, 1)

    let failure = try XCTUnwrap(
      JSONSerialization.jsonObject(
        with: Data(encodeError(id: nil, error: HelperError("IOS_NO_MATCH", "none", retryable: true)).utf8))
        as? [String: Any])
    XCTAssertEqual(failure["id"] as? Int, -1)
    XCTAssertEqual(failure["ok"] as? Bool, false)
    let error = try XCTUnwrap(failure["error"] as? [String: Any])
    XCTAssertEqual(error["code"] as? String, "IOS_NO_MATCH")
    XCTAssertEqual(error["retryable"] as? Bool, true)
  }

  func testReadsAndValidatesObserveLimits() throws {
    XCTAssertEqual(try compactLimits([:]), CompactLimits())
    XCTAssertEqual(
      try compactLimits(["maxElements": 5, "maxDepth": 1, "maxScanned": 1_000_000]),
      CompactLimits(maxElements: 5, maxDepth: 1, maxScanned: 1_000_000))
    let json = #"{"a":0,"b":-1,"c":1.5,"d":1000001,"e":true,"f":"3"}"#
    let params = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any])
    for key in ["a", "b", "c", "d", "e", "f"] {
      XCTAssertThrowsError(try compactLimits(["maxElements": params[key]!]), key) { error in
        XCTAssertEqual((error as? HelperError)?.code, "IOS_INVALID_ARGUMENT")
      }
    }
  }

  func testRefusesRepliesOverTheByteCapMeasuredInUtf8() throws {
    // Six characters, eighteen UTF-8 bytes: a UTF-16 count would let this through.
    let result: [String: Any] = ["elements": [["label": "日本語日本語"]]]
    let size = encodeReply(id: 1, result: result).utf8.count
    XCTAssertEqual(encodeReply(id: 1, result: result, maxBytes: size), encodeReply(id: 1, result: result))
    let refused = try XCTUnwrap(
      JSONSerialization.jsonObject(with: Data(encodeReply(id: 1, result: result, maxBytes: size - 1).utf8))
        as? [String: Any])
    XCTAssertEqual(refused["ok"] as? Bool, false)
    let error = try XCTUnwrap(refused["error"] as? [String: Any])
    XCTAssertEqual(error["code"] as? String, "IOS_OBSERVE_TOO_LARGE")
    XCTAssertTrue((error["message"] as? String ?? "").contains("1 elements"))
  }
}

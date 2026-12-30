import Foundation

/// Bumped whenever a request or reply changes shape; the TypeScript client rebuilds once on a mismatch.
public let protocolVersion = 2

/// A failure the client can branch on. `code` is one of the `IOS_*` codes the TypeScript side knows.
public struct HelperError: Error, Sendable, Equatable {
  public let code: String
  public let message: String
  public let retryable: Bool

  public init(_ code: String, _ message: String, retryable: Bool = false) {
    self.code = code
    self.message = message
    self.retryable = retryable
  }
}

/// One request line: `{v, id, op, udid?, deviceSet?, developerDir?, params}`.
public struct Request: @unchecked Sendable {
  public let version: Int
  public let id: Int
  public let op: String
  public let udid: String?
  public let deviceSet: String?
  public let developerDir: String?
  public let params: [String: Any]
}

public func parseRequest(_ line: String) throws -> Request {
  guard
    let data = line.data(using: .utf8),
    let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
  else {
    throw HelperError("IOS_INVALID_ARGUMENT", "The request is not a JSON object.")
  }
  guard let id = object["id"] as? Int else {
    throw HelperError("IOS_INVALID_ARGUMENT", "The request has no numeric id.")
  }
  guard let op = object["op"] as? String, !op.isEmpty else {
    throw HelperError("IOS_INVALID_ARGUMENT", "The request has no op.")
  }
  return Request(
    version: object["v"] as? Int ?? 0,
    id: id,
    op: op,
    udid: object["udid"] as? String,
    deviceSet: object["deviceSet"] as? String,
    developerDir: object["developerDir"] as? String,
    params: object["params"] as? [String: Any] ?? [:]
  )
}

/// Reads the request id even from a line that fails to parse fully, so the error can still be matched.
public func requestId(_ line: String) -> Int? {
  guard
    let data = line.data(using: .utf8),
    let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
  else { return nil }
  return object["id"] as? Int
}

/// Encodes a reply, or an `IOS_OBSERVE_TOO_LARGE` error when the whole line would pass `maxBytes` UTF-8 bytes.
/// ponytail: one reply is one line, capped by the host's line limit; chunked reply frames are the upgrade path.
public func encodeReply(id: Int, result: Any, maxBytes: Int? = nil) -> String {
  let line = serialize(["id": id, "ok": true, "result": result])
  guard let maxBytes, line.utf8.count > maxBytes else { return line }
  let count = ((result as? [String: Any])?["elements"] as? [Any])?.count ?? 0
  return encodeError(
    id: id,
    error: HelperError(
      "IOS_OBSERVE_TOO_LARGE",
      "The reply is \(line.utf8.count) bytes for \(count) elements, over the \(maxBytes)-byte transport limit. "
        + "Pass maxElements, maxDepth or maxScanned to ios.observe."))
}

/// Reads the caller's observe limits. Absent means unlimited; a present limit is a whole number from 1 to 1,000,000.
public func compactLimits(_ params: [String: Any]) throws -> CompactLimits {
  func limit(_ name: String) throws -> Int? {
    guard let raw = params[name] else { return nil }
    guard let number = raw as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(), let value = raw as? Int,
      value >= 1, value <= 1_000_000
    else { throw HelperError("IOS_INVALID_ARGUMENT", "\(name) must be a whole number from 1 to 1000000.") }
    return value
  }
  return CompactLimits(
    maxElements: try limit("maxElements"), maxDepth: try limit("maxDepth"), maxScanned: try limit("maxScanned"))
}

public func encodeError(id: Int?, error: HelperError) -> String {
  serialize([
    "id": id ?? -1,
    "ok": false,
    "error": ["code": error.code, "message": error.message, "retryable": error.retryable],
  ])
}

/// USB HID keyboard usages from Apple's public IOHIDUsageTables.h, for the simulator's US layout.
/// ponytail: non-ASCII text has no confirmed HID encoding; reject the whole string before sending any key.
public func hidKeystrokes(_ text: String) throws -> [(usage: UInt32, shift: Bool)] {
  guard text.unicodeScalars.allSatisfy({ $0.isASCII }) else {
    throw HelperError("IOS_HELPER_UNAVAILABLE", "Unicode simulator typing has no confirmed HID encoding.")
  }
  let plain = Array("abcdefghijklmnopqrstuvwxyz1234567890\n\u{1b}\u{8}\t -=[]\\;'`,./")
  let shifted = Array("!@#$%^&*()_+{}|:\"~<>?")
  let shiftedUsages: [UInt32] = Array(30...39) + [45, 46, 47, 48, 49, 51, 52, 53, 54, 55, 56]
  return try text.map { character in
    if character == "\r" { return (40, false) }
    if let index = plain.firstIndex(of: character) {
      // Usage 50 is the ISO/non-US key, absent from this US-layout sequence.
      return (UInt32(index + 4 + (index >= 46 ? 1 : 0)), false)
    }
    let lowercase = String(character).lowercased()
    if lowercase != String(character), lowercase.count == 1, let letter = lowercase.first,
      let index = plain.prefix(26).firstIndex(of: letter)
    { return (UInt32(index + 4), true) }
    if let index = shifted.firstIndex(of: character) { return (shiftedUsages[index], true) }
    throw HelperError("IOS_HELPER_UNAVAILABLE", "Simulator HID typing currently supports US-layout ASCII only; Unicode input has no confirmed encoding.")
  }
}

/// Validates an action before it can become an injected event, on a simulator or a phone.
public func validateAction(_ action: [String: Any]) throws {
  if let expected = action["expectedBundleId"] {
    guard action["kind"] as? String == "type", let bundleId = expected as? String,
      bundleId.range(of: #"^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$"#, options: .regularExpression) != nil
    else { throw HelperError("IOS_INVALID_ARGUMENT", "Invalid sensitive input app binding.") }
  }
  func point(_ value: Any?) -> Bool {
    guard let object = value as? [String: Any], let x = object["x"] as? Double, let y = object["y"] as? Double
    else { return false }
    return x >= 0 && y >= 0 && x <= 10_000 && y <= 10_000
  }
  switch action["kind"] as? String {
  case "tap":
    guard point(action) else { throw HelperError("IOS_INVALID_ARGUMENT", "tap needs x and y in points.") }
  case "swipe":
    guard point(action["from"]), point(action["to"]), let duration = action["durationMs"] as? Double,
      duration >= 0, duration <= 5000
    else { throw HelperError("IOS_INVALID_ARGUMENT", "swipe needs from, to and durationMs.") }
  case "type":
    guard let text = action["text"] as? String, !text.isEmpty, text.count <= 2000 else {
      throw HelperError("IOS_INVALID_ARGUMENT", "type needs 1 to 2000 characters of text.")
    }
  case "button":
    guard let button = action["button"] as? String, ["home", "lock", "siri", "volumeUp", "volumeDown"].contains(button)
    else { throw HelperError("IOS_INVALID_ARGUMENT", "Unknown hardware button.") }
  default: throw HelperError("IOS_INVALID_ARGUMENT", "Unknown action kind.")
  }
}
private func serialize(_ object: [String: Any]) -> String {
  guard
    JSONSerialization.isValidJSONObject(object),
    let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]),
    let text = String(data: data, encoding: .utf8)
  else {
    return #"{"id":-1,"ok":false,"error":{"code":"IOS_HELPER_UNAVAILABLE","message":"Reply was not serializable.","retryable":false}}"#
  }
  return text
}

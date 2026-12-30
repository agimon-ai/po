import Darwin
import Foundation
import PoIosCore

// One resident process per Po server, spoken to in newline-delimited JSON over stdio. It exits on stdin EOF, on
// a `shutdown` request, or when its parent dies, so it never outlives the server that started it.

func write(_ line: String) {
  FileHandle.standardOutput.write(Data((line + "\n").utf8))
}

func watchParent(_ parent: pid_t) {
  Thread.detachNewThread {
    while true {
      sleep(1)
      if getppid() != parent { exit(0) }
    }
  }
}

watchParent(getppid())

var backends: Backends?

@MainActor
func backendsFor(_ request: Request) throws -> Backends {
  if let backends { return backends }
  guard let developerDir = request.developerDir, !developerDir.isEmpty else {
    throw HelperError("IOS_NO_XCODE", "The request names no Xcode developer directory.")
  }
  let made = Backends.make(developerDir: developerDir)
  backends = made
  return made
}

func device(_ request: Request) throws -> (udid: String, deviceSet: String, developerDir: String) {
  guard let udid = request.udid, udid.range(of: #"^[0-9A-Fa-f-]{36}$"#, options: .regularExpression) != nil else {
    throw HelperError("IOS_INVALID_ARGUMENT", "The request needs a simulator UDID.")
  }
  guard let deviceSet = request.deviceSet, deviceSet.hasPrefix("/") else {
    throw HelperError("IOS_INVALID_ARGUMENT", "The request needs an absolute device set path.")
  }
  return (udid, deviceSet, request.developerDir ?? "")
}

@MainActor
func handle(_ request: Request) throws -> Any {
  switch request.op {
  case "probe":
    return ["protocolVersion": protocolVersion, "missing": try backendsFor(request).missing]
  case "ping":
    return [String: Any]()
  case "introspect":
    let images = request.params["images"] as? [String] ?? PrivateApis.frameworkPaths(developerDir: request.developerDir ?? "")
    let filter = request.params["filter"] as? String ?? ""
    let limit = request.params["limit"] as? Int ?? 200
    return ["classes": PrivateApis.introspect(images: images, filter: filter, limit: min(max(limit, 1), 2000))]
  case "observe":
    let target = try device(request)
    let limits = try compactLimits(request.params)
    let tree = try backendsFor(request).accessibility.observe(
      udid: target.udid, deviceSet: target.deviceSet, developerDir: target.developerDir, limits: limits)
    let result = compact(tree.root, screenWidth: tree.width, screenHeight: tree.height, limits: limits)
    return [
      "screen": ["width": Int(tree.width.rounded()), "height": Int(tree.height.rounded())],
      "elements": result.elements.map { $0.json() },
      "truncated": result.truncated || tree.truncated,
    ]
  case "inputTarget":
    let target = try device(request)
    return ["bundleId": try backendsFor(request).accessibility.inputTarget(
      udid: target.udid, deviceSet: target.deviceSet, developerDir: target.developerDir)]
  case "act":
    let target = try device(request)
    try validateAction(request.params)
    try backendsFor(request).touch.perform(
      udid: target.udid, deviceSet: target.deviceSet, developerDir: target.developerDir, action: request.params)
    return [String: Any]()
  case "forget":
    let target = try device(request)
    backends?.forget(udid: target.udid)
    return [String: Any]()
  case "shutdown":
    exit(0)
  default:
    throw HelperError("IOS_INVALID_ARGUMENT", "Unknown op \(request.op).")
  }
}

if CommandLine.arguments.count > 1 && CommandLine.arguments[1] == "record-screen" {
  recordScreen(Array(CommandLine.arguments.dropFirst(2)))
}

while let line = readLine(strippingNewline: true) {
  if line.trimmingCharacters(in: .whitespaces).isEmpty { continue }
  do {
    let request = try parseRequest(line)
    if request.version != protocolVersion && request.op != "probe" {
      throw HelperError("IOS_HELPER_UNAVAILABLE", "Protocol \(request.version) requested; this helper speaks \(protocolVersion).")
    }
    write(encodeReply(id: request.id, result: try handle(request), maxBytes: request.params["maxReplyBytes"] as? Int))
  } catch let error as HelperError {
    write(encodeError(id: requestId(line), error: error))
  } catch {
    write(encodeError(id: requestId(line), error: HelperError("IOS_HELPER_UNAVAILABLE", "\(error)")))
  }
}
exit(0)

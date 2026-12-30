import ExpoModulesCore
import Foundation

/// Verified plugin modules live under Application Support: the system never purges it the way it
/// purges Caches, and the folder is excluded from backup because a computer can always resend it.
public class PoBundleStoreModule: Module {
  private let lock = NSLock()

  public func definition() -> ModuleDefinition {
    Name("PoBundleStore")

    AsyncFunction("read") { (scope: String, path: String) -> String? in
      let url = try self.file(scope, path)
      guard FileManager.default.fileExists(atPath: url.path) else { return nil }
      return try Data(contentsOf: url).base64EncodedString()
    }

    AsyncFunction("write") { (scope: String, path: String, base64: String) in
      guard let data = Data(base64Encoded: base64) else { throw self.failure("Invalid bundle bytes") }
      let url = try self.file(scope, path)
      self.lock.lock()
      defer { self.lock.unlock() }
      try FileManager.default.createDirectory(
        at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
      // Atomic: an interrupted write leaves the previous file, never a partial one.
      try data.write(to: url, options: .atomic)
    }

    AsyncFunction("remove") { (scope: String, path: String) in
      let url = try self.file(scope, path)
      if FileManager.default.fileExists(atPath: url.path) { try FileManager.default.removeItem(at: url) }
    }

    AsyncFunction("clear") { (scope: String) in
      let url = try self.root(scope)
      if FileManager.default.fileExists(atPath: url.path) { try FileManager.default.removeItem(at: url) }
    }

    AsyncFunction("list") { (scope: String, directory: String) -> [String] in
      let url = try self.file(scope, directory)
      guard FileManager.default.fileExists(atPath: url.path) else { return [] }
      return try FileManager.default.contentsOfDirectory(atPath: url.path)
    }
  }

  private func base() throws -> URL {
    let support = try FileManager.default.url(
      for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
    var root = support.appendingPathComponent("po", isDirectory: true)
      .appendingPathComponent("bundles", isDirectory: true)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try root.setResourceValues(values)
    return root
  }

  private func root(_ scope: String) throws -> URL {
    try base().appendingPathComponent(try segment(scope), isDirectory: true)
  }

  private func file(_ scope: String, _ path: String) throws -> URL {
    var url = try root(scope)
    for part in path.split(separator: "/", omittingEmptySubsequences: false) {
      url.appendPathComponent(try segment(String(part)))
    }
    return url
  }

  /// One path segment: no separators, no `.` or `..`, so a path never leaves its host's folder.
  private func segment(_ value: String) throws -> String {
    guard value != ".", value != "..", value.count <= 200,
      value.range(of: "^[A-Za-z0-9._%-]+$", options: .regularExpression) != nil
    else { throw failure("Invalid bundle path") }
    return value
  }

  private func failure(_ message: String) -> NSError {
    NSError(domain: "PoBundleStore", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
  }
}

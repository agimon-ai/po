import ExpoModulesCore
import Foundation
import Security

public class PoDeviceKeyModule: Module {
  private let lock = NSLock()

  public func definition() -> ModuleDefinition {
    Name("PoDeviceKey")

    AsyncFunction("generateKey") { (alias: String, options: [String: Bool]) -> [String: String] in
      self.lock.lock()
      defer { self.lock.unlock() }
      let tag = try self.tag(alias)
      guard options["requireBiometrics"] != nil else { throw self.failure("Missing biometric policy") }
      var query = self.query(tag)
      query[kSecReturnRef as String] = true
      var existing: CFTypeRef?
      let status = SecItemCopyMatching(query as CFDictionary, &existing)
      guard status == errSecItemNotFound else { throw self.failure("Key exists or is inaccessible: \(status)") }
      var flags: SecAccessControlCreateFlags = [.privateKeyUsage]
      if options["requireBiometrics"] == true { flags.insert(.biometryCurrentSet) }
      var error: Unmanaged<CFError>?
      guard let access = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleWhenUnlockedThisDeviceOnly, flags, &error) else {
        throw self.failure("Cannot create key access control")
      }
      var attributes: [String: Any] = [
        kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
        kSecAttrKeySizeInBits as String: 256,
        kSecPrivateKeyAttrs as String: [
          kSecAttrIsPermanent as String: true,
          kSecAttrApplicationTag as String: tag,
          kSecAttrAccessControl as String: access
        ]
      ]
      #if !targetEnvironment(simulator)
      attributes[kSecAttrTokenID as String] = kSecAttrTokenIDSecureEnclave
      #endif
      guard let key = SecKeyCreateRandomKey(attributes as CFDictionary, &error) else {
        throw error.map { $0.takeRetainedValue() as Error } ?? self.failure("Cannot generate device key")
      }
      return try self.publicInfo(key)
    }

    AsyncFunction("getPublicKey") { (alias: String) -> [String: String] in
      return try self.publicInfo(self.key(alias))
    }

    AsyncFunction("sign") { (alias: String, message: String) -> String in
      guard let bytes = Data(base64Encoded: message) else { throw self.failure("Invalid message") }
      let key = try self.key(alias)
      var error: Unmanaged<CFError>?
      guard let signature = SecKeyCreateSignature(key, .ecdsaSignatureMessageX962SHA256, bytes as CFData, &error) else {
        throw error.map { $0.takeRetainedValue() as Error } ?? self.failure("Cannot sign with device key")
      }
      return (signature as Data).base64EncodedString()
    }

    AsyncFunction("deleteKey") { (alias: String) in
      self.lock.lock()
      defer { self.lock.unlock() }
      let status = SecItemDelete(self.query(try self.tag(alias)) as CFDictionary)
      guard status == errSecSuccess || status == errSecItemNotFound else {
        throw self.failure("Cannot delete device key: \(status)")
      }
    }
  }

  private func failure(_ message: String) -> NSError {
    NSError(domain: "PoDeviceKey", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
  }

  // A non-backed-up installation marker prevents a reinstall from finding old keychain keys.
  private func tag(_ alias: String) throws -> Data {
    guard alias.range(of: "^[A-Za-z0-9._-]{1,128}$", options: .regularExpression) != nil else {
      throw failure("Invalid device key alias")
    }
    let directory = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                               appropriateFor: nil, create: true)
    var marker = directory.appendingPathComponent("po-device-key-installation")
    let installation: String
    if FileManager.default.fileExists(atPath: marker.path) {
      installation = try String(contentsOf: marker, encoding: .utf8)
    } else {
      installation = UUID().uuidString
      try Data(installation.utf8).write(to: marker, options: .atomic)
    }
    // Retry exclusion on every access too, so a failed first write cannot enable backup later.
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try marker.setResourceValues(values)
    return Data("ai.agimon.po.device-key.\(installation).\(alias)".utf8)
  }

  private func query(_ tag: Data) -> [String: Any] {
    [kSecClass as String: kSecClassKey, kSecAttrApplicationTag as String: tag,
     kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
     kSecAttrKeyClass as String: kSecAttrKeyClassPrivate]
  }

  private func key(_ alias: String) throws -> SecKey {
    lock.lock()
    defer { lock.unlock() }
    var request = query(try tag(alias))
    request[kSecReturnRef as String] = true
    var result: CFTypeRef?
    let status = SecItemCopyMatching(request as CFDictionary, &result)
    guard status == errSecSuccess, let result else { throw failure("Cannot load device key: \(status)") }
    return result as! SecKey
  }

  private func publicInfo(_ key: SecKey) throws -> [String: String] {
    var error: Unmanaged<CFError>?
    guard let publicKey = SecKeyCopyPublicKey(key),
          let external = SecKeyCopyExternalRepresentation(publicKey, &error) else {
      throw failure("Cannot export public key")
    }
    // id-ecPublicKey + prime256v1 AlgorithmIdentifier, then the uncompressed point BIT STRING.
    let prefix: [UInt8] = [0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce,
                          0x3d, 0x02, 0x01, 0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d,
                          0x03, 0x01, 0x07, 0x03, 0x42, 0x00]
    let point = external as Data
    guard point.count == 65, point.first == 4 else { throw failure("Invalid public key") }
    let spki = (Data(prefix) + point).base64EncodedString()
      .replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
      .replacingOccurrences(of: "=", with: "")
    #if targetEnvironment(simulator)
    let assurance = "software"
    #else
    let assurance = "hardware"
    #endif
    return ["publicKey": spki, "assurance": assurance]
  }
}

import Darwin
import Foundation
import ObjectiveC
import PoIosCore

/// The only place the helper touches Apple's private frameworks. They are opened by absolute path with `dlopen`
/// and inspected with the Objective-C runtime; nothing links against them, so a missing framework is a reported
/// gap, not a crash. Clean room: Apple runtime metadata, public documentation and disassembly (see PRIVATE_APIS.md).
enum PrivateApis {
  /// Frameworks the simulator backends need, relative to the developer directory or absolute.
  static func frameworkPaths(developerDir: String) -> [String] {
    [
      "/Library/Developer/PrivateFrameworks/CoreSimulator.framework/CoreSimulator",
      "\(developerDir)/../SharedFrameworks/SimulatorKit.framework/SimulatorKit",
      "/System/Library/PrivateFrameworks/AccessibilityPlatformTranslation.framework/Versions/A/AccessibilityPlatformTranslation",
    ]
  }

  /// Opens every framework; returns load failures with the dynamic loader's diagnostic.
  static func load(developerDir: String) -> [String] {
    frameworkPaths(developerDir: developerDir).compactMap { path in
      guard dlopen(path, RTLD_NOW | RTLD_GLOBAL) == nil else { return nil }
      return "\(path): \(dlerror().map { String(cString: $0) } ?? "unknown dlopen error")"
    }
  }

  /// Lists classes in the given images whose names contain `filter`, with their instance and class selectors and
  /// type encodings. This is the Phase 0 tool that records private API shapes without reading anyone's source.
  static func introspect(images: [String], filter: String, limit: Int) -> [[String: Any]] {
    var classes: [[String: Any]] = []
    for image in images {
      guard dlopen(image, RTLD_NOW | RTLD_GLOBAL) != nil else {
        classes.append(["image": image, "error": dlerror().map { String(cString: $0) } ?? "dlopen failed"])
        continue
      }
      var count: UInt32 = 0
      let resolvedImage = (image as NSString).resolvingSymlinksInPath
      guard let names = objc_copyClassNamesForImage(resolvedImage, &count) else { continue }
      defer { free(names) }
      for index in 0..<Int(count) {
        if classes.count >= limit { return classes }
        let name = String(cString: names[index])
        guard filter.isEmpty || name.localizedCaseInsensitiveContains(filter),
          let cls = NSClassFromString(name)
        else { continue }
        classes.append([
          "image": resolvedImage,
          "class": name,
          "instanceMethods": methods(of: cls),
          "classMethods": object_getClass(cls).map { methods(of: $0) } ?? [],
        ])
      }
    }
    return classes
  }

  static func implementation(_ target: AnyObject, _ name: String, returns: String, arguments: [String] = []) throws -> IMP {
    let selector = NSSelectorFromString(name)
    guard target.responds(to: selector), let cls = object_getClass(target),
      let method = class_getInstanceMethod(cls, selector)
    else { throw unavailable("Missing selector \(name).") }
    func matches(_ actual: UnsafeMutablePointer<CChar>?, _ expected: String) -> Bool {
      guard let actual else { return false }
      defer { free(actual) }
      let type = String(cString: actual)
      return expected == "HIDMessage" ? type.hasPrefix("^{IndigoHIDMessageStruct=") : type == expected
    }
    guard matches(method_copyReturnType(method), returns), method_getNumberOfArguments(method) == arguments.count + 2,
      arguments.enumerated().allSatisfy({ matches(method_copyArgumentType(method, UInt32($0.offset + 2)), $0.element) })
    else { throw unavailable("Unsupported ABI for \(name); this Xcode's private API shape changed.") }
    return method_getImplementation(method)
  }

  static func unavailable(_ message: String) -> HelperError {
    HelperError("IOS_HELPER_UNAVAILABLE", message)
  }

  static func classObject(_ name: String) throws -> AnyObject {
    guard let cls = NSClassFromString(name) else { throw unavailable("Missing class \(name).") }
    return cls
  }

  static func object(_ target: AnyObject, _ name: String) throws -> NSObject? {
    typealias Call = @convention(c) (AnyObject, Selector) -> Unmanaged<AnyObject>?
    return unsafeBitCast(try implementation(target, name, returns: "@"), to: Call.self)(target, NSSelectorFromString(name))?
      .takeUnretainedValue() as? NSObject
  }

  static func object(_ target: AnyObject, _ name: String, _ argument: AnyObject?) throws -> NSObject? {
    typealias Call = @convention(c) (AnyObject, Selector, AnyObject?) -> Unmanaged<AnyObject>?
    return unsafeBitCast(try implementation(target, name, returns: "@", arguments: ["@"]), to: Call.self)(target, NSSelectorFromString(name), argument)?
      .takeUnretainedValue() as? NSObject
  }

  static func objectWithError(_ target: AnyObject, _ name: String, _ argument: AnyObject) throws -> NSObject {
    typealias Call = @convention(c) (AnyObject, Selector, AnyObject, UnsafeMutablePointer<NSError?>) -> Unmanaged<AnyObject>?
    var error: NSError?
    let result = unsafeBitCast(try implementation(target, name, returns: "@", arguments: ["@", "^@"]), to: Call.self)(
      target, NSSelectorFromString(name), argument, &error)?.takeUnretainedValue() as? NSObject
    guard let result else { throw unavailable("\(name): \(error?.localizedDescription ?? "no result")") }
    return result
  }

  static func hidClient(_ device: NSObject) throws -> NSObject {
    let cls = try classObject("SimulatorKit.SimDeviceLegacyHIDClient")
    typealias Allocate = @convention(c) (AnyObject, Selector) -> Unmanaged<AnyObject>?
    guard let allocated = unsafeBitCast(try implementation(cls, "alloc", returns: "@"), to: Allocate.self)(cls, NSSelectorFromString("alloc"))
    else { throw unavailable("Could not allocate the simulator HID client.") }
    // init consumes alloc's +1 even on failure. A raw receiver avoids an extra Swift strong reference to uninitialized memory.
    typealias Initialize = @convention(c) (UnsafeMutableRawPointer, Selector, AnyObject, UnsafeMutablePointer<NSError?>) -> Unmanaged<AnyObject>?
    let name = "initWithDevice:error:"
    let initialize = unsafeBitCast(try implementation(allocated.takeUnretainedValue(), name, returns: "@", arguments: ["@", "^@"]), to: Initialize.self)
    var error: NSError?
    guard let client = initialize(allocated.toOpaque(), NSSelectorFromString(name), device, &error)?.takeRetainedValue() as? NSObject
    else { throw unavailable("Simulator HID client: \(error?.localizedDescription ?? "initialization failed")") }
    return client
  }

  static func setObject(_ target: AnyObject, _ name: String, _ value: AnyObject?) throws {
    typealias Call = @convention(c) (AnyObject, Selector, AnyObject?) -> Void
    unsafeBitCast(try implementation(target, name, returns: "v", arguments: ["@"]), to: Call.self)(target, NSSelectorFromString(name), value)
  }

  static func setBool(_ target: AnyObject, _ name: String, _ value: Bool) throws {
    typealias Call = @convention(c) (AnyObject, Selector, Bool) -> Void
    unsafeBitCast(try implementation(target, name, returns: "v", arguments: ["B"]), to: Call.self)(target, NSSelectorFromString(name), value)
  }

  static func processId(_ translation: AnyObject) throws -> Int32 {
    typealias Call = @convention(c) (AnyObject, Selector) -> Int32
    return unsafeBitCast(try implementation(translation, "pid", returns: "i"), to: Call.self)(translation, NSSelectorFromString("pid"))
  }

  static func frame(_ target: AnyObject) throws -> CGRect {
    typealias Call = @convention(c) (AnyObject, Selector) -> CGRect
    return unsafeBitCast(try implementation(target, "accessibilityFrame", returns: "{CGRect={CGPoint=dd}{CGSize=dd}}"), to: Call.self)(
      target, NSSelectorFromString("accessibilityFrame"))
  }

  static func frontmost(_ translator: AnyObject, token: NSObject) throws -> NSObject? {
    let name = "frontmostApplicationWithDisplayId:bridgeDelegateToken:"
    typealias Call = @convention(c) (AnyObject, Selector, UInt32, AnyObject) -> Unmanaged<AnyObject>?
    return unsafeBitCast(try implementation(translator, name, returns: "@", arguments: ["I", "@"]), to: Call.self)(
      translator, NSSelectorFromString(name), 0, token)?.takeUnretainedValue() as? NSObject
  }

  static func sendAccessibility(
    _ device: AnyObject, request: NSObject, queue: DispatchQueue,
    completion: @escaping @convention(block) (NSObject?) -> Void
  ) throws {
    let name = "sendAccessibilityRequestAsync:completionQueue:completionHandler:"
    typealias Call = @convention(c) (
      AnyObject, Selector, AnyObject, DispatchQueue, @escaping @convention(block) (NSObject?) -> Void
    ) -> Void
    unsafeBitCast(try implementation(device, name, returns: "v", arguments: ["@", "@", "@?"]), to: Call.self)(
      device, NSSelectorFromString(name), request, queue, completion)
  }

  static func sendHID(
    _ client: AnyObject, message: UnsafeMutableRawPointer, queue: DispatchQueue,
    completion: @escaping @convention(block) (NSError?) -> Void
  ) throws {
    let name = "sendWithMessage:freeWhenDone:completionQueue:completion:"
    typealias Call = @convention(c) (
      AnyObject, Selector, UnsafeMutableRawPointer, Bool, DispatchQueue, @escaping @convention(block) (NSError?) -> Void
    ) -> Void
    let call = unsafeBitCast(try implementation(client, name, returns: "v", arguments: ["HIDMessage", "B", "@", "@?"]), to: Call.self)
    call(client, NSSelectorFromString(name), message, true, queue, completion)
  }

  typealias MouseMessage = @convention(c) (
    UnsafePointer<CGPoint>, UnsafePointer<CGPoint>?, UInt32, UInt64, CGSize, UInt32
  ) -> UnsafeMutableRawPointer?
  typealias KeyboardMessage = @convention(c) (UInt32, UInt32) -> UnsafeMutableRawPointer?
  typealias ButtonMessage = @convention(c) (UInt32, UInt32, UInt32) -> UnsafeMutableRawPointer?

  static func symbol(_ name: String) throws -> UnsafeMutableRawPointer {
    guard let symbol = dlsym(dlopen(nil, RTLD_NOW), name) else { throw unavailable("Missing symbol \(name).") }
    return symbol
  }

  private static func methods(of cls: AnyClass) -> [String] {
    var count: UInt32 = 0
    guard let list = class_copyMethodList(cls, &count) else { return [] }
    defer { free(list) }
    return (0..<Int(count)).map { index in
      let method = list[index]
      let selector = NSStringFromSelector(method_getName(method))
      let types = method_getTypeEncoding(method).map { String(cString: $0) } ?? "?"
      return "\(selector) \(types)"
    }
  }
}

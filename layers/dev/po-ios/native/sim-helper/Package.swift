// swift-tools-version:6.0
import PackageDescription

let package = Package(
  name: "PoIosSimHelper",
  platforms: [.macOS(.v15)],
  products: [
    .executable(name: "po-ios-sim-helper", targets: ["PoIosSimHelper"])
  ],
  targets: [
    // Pure logic: the wire protocol and tree compaction. No private frameworks, fully unit-tested.
    .target(name: "PoIosCore"),
    // The resident process. Private frameworks are reached only at runtime, by dlopen, never linked.
    .executableTarget(name: "PoIosSimHelper", dependencies: ["PoIosCore"]),
    .testTarget(name: "PoIosCoreTests", dependencies: ["PoIosCore"]),
  ]
)

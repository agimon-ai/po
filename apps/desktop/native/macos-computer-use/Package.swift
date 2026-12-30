// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "PoComputerUse",
    platforms: [.macOS(.v15)],
    products: [.executable(name: "po-computer-use-helper", targets: ["PoComputerUse"])],
    targets: [
        .target(name: "PoComputerUseCore"),
        .executableTarget(name: "PoComputerUse", dependencies: ["PoComputerUseCore"]),
        .testTarget(name: "PoComputerUseCoreTests", dependencies: ["PoComputerUseCore"]),
    ]
)

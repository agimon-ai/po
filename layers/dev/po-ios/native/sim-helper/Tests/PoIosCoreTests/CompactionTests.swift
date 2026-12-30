import XCTest

@testable import PoIosCore

final class CompactionTests: XCTestCase {
  private let screen = (width: 390.0, height: 844.0)

  func testCollapsesUnlabeledContainersAndKeepsRawPaths() {
    let root = RawNode(
      role: "Application", label: "Shop", x: 0, y: 0, width: 390, height: 844,
      children: [
        RawNode(
          role: "Other", x: 0, y: 0, width: 390, height: 844,
          children: [
            RawNode(role: "Button", x: 10.4, y: 20.6, width: 100, height: 44),
            RawNode(role: "StaticText", label: "  Total  ", x: 10, y: 80, width: 200, height: 20),
          ])
      ])
    let result = compact(root, screenWidth: screen.width, screenHeight: screen.height)
    XCTAssertFalse(result.truncated)
    XCTAssertEqual(result.elements.map(\.path), ["0", "0.0.0", "0.0.1"])
    XCTAssertEqual(result.elements[1].role, "Button")
    XCTAssertEqual(result.elements[1].x, 10)
    XCTAssertEqual(result.elements[1].y, 21)
    XCTAssertEqual(result.elements[2].label, "Total")
  }

  func testDropsOffscreenNodesAndSecureValues() {
    let root = RawNode(
      role: "Window", x: 0, y: 0, width: 390, height: 844,
      children: [
        RawNode(role: "Button", label: "Hidden", x: 0, y: 900, width: 100, height: 44),
        RawNode(role: "Button", label: "Zero", x: 0, y: 0, width: 0, height: 0),
        RawNode(role: "SecureTextField", label: "Password", value: "hunter2", x: 0, y: 100, width: 300, height: 44, secure: true,
          children: [RawNode(role: "StaticText", label: "hunter2", value: "hunter2", x: 0, y: 100, width: 300, height: 44)]),
      ])
    let result = compact(root, screenWidth: screen.width, screenHeight: screen.height)
    XCTAssertEqual(result.elements.map { $0.label }, ["Password"])
    XCTAssertNil(result.elements[0].value)
    XCTAssertNil(result.elements[0].json()["value"])
  }

  func testKeepsFullTextAndIsUnlimitedByDefault() {
    let long = String(repeating: "Label ", count: 60)
    let children = (0..<600).map { RawNode(role: "Button", label: "\(long)\($0)", x: 0, y: 0, width: 100, height: 44) }
    let root = RawNode(role: "Window", x: 0, y: 0, width: 390, height: 844, children: children)
    let result = compact(root, screenWidth: screen.width, screenHeight: screen.height)
    XCTAssertFalse(result.truncated)
    XCTAssertEqual(result.elements.count, 600)
    XCTAssertEqual(result.elements[0].label, "\(long)0".trimmingCharacters(in: .whitespaces))
  }

  func testMaxElementsAndMaxScannedTruncateOnlyWhenTheyCut() {
    let children = (0..<5).map { RawNode(role: "Button", label: "B\($0)", x: 0, y: Double($0) * 50, width: 100, height: 44) }
    let root = RawNode(role: "Window", x: 0, y: 0, width: 390, height: 844, children: children)
    func run(_ limits: CompactLimits) -> CompactResult {
      compact(root, screenWidth: screen.width, screenHeight: screen.height, limits: limits)
    }
    XCTAssertEqual(run(CompactLimits(maxElements: 2)).elements.count, 2)
    XCTAssertTrue(run(CompactLimits(maxElements: 2)).truncated)
    XCTAssertFalse(run(CompactLimits(maxElements: 5)).truncated)
    // The root plus five buttons are six scanned nodes.
    XCTAssertTrue(run(CompactLimits(maxScanned: 5)).truncated)
    XCTAssertEqual(run(CompactLimits(maxScanned: 5)).elements.count, 4)
    XCTAssertFalse(run(CompactLimits(maxScanned: 6)).truncated)
  }

  func testDeepUnlabeledChainsNeverUseUpDepth() {
    var node = RawNode(role: "Button", label: "Deep", x: 0, y: 0, width: 10, height: 10)
    for _ in 0..<30 { node = RawNode(role: "Other", x: 0, y: 0, width: 390, height: 844, children: [node]) }
    let root = RawNode(role: "Application", label: "App", x: 0, y: 0, width: 390, height: 844, children: [node])
    let result = compact(root, screenWidth: screen.width, screenHeight: screen.height, limits: CompactLimits(maxDepth: 1))
    XCTAssertFalse(result.truncated)
    XCTAssertEqual(result.elements.map(\.label), ["App", "Deep"])
  }

  func testMaxDepthCountsEmittedLevels() {
    let leaf = RawNode(role: "Button", label: "Leaf", x: 0, y: 0, width: 10, height: 10)
    let middle = RawNode(role: "Cell", label: "Row", x: 0, y: 0, width: 390, height: 44, children: [leaf])
    let root = RawNode(role: "Application", label: "App", x: 0, y: 0, width: 390, height: 844, children: [middle])
    let cut = compact(root, screenWidth: screen.width, screenHeight: screen.height, limits: CompactLimits(maxDepth: 1))
    XCTAssertTrue(cut.truncated)
    XCTAssertEqual(cut.elements.map(\.label), ["App", "Row"])
    let whole = compact(root, screenWidth: screen.width, screenHeight: screen.height, limits: CompactLimits(maxDepth: 2))
    XCTAssertFalse(whole.truncated)
    XCTAssertEqual(whole.elements.count, 3)
  }

  func testJsonOmitsDefaults() {
    let element = CompactElement(
      path: "0.1", role: "Button", label: "Buy", value: nil, identifier: "buy", x: 1, y: 2, width: 3, height: 4,
      enabled: true, focused: false)
    let json = element.json()
    XCTAssertEqual(json["id"] as? String, "buy")
    XCTAssertNil(json["enabled"])
    XCTAssertNil(json["focused"])
    XCTAssertEqual((json["frame"] as? [String: Int])?["width"], 3)
  }
}

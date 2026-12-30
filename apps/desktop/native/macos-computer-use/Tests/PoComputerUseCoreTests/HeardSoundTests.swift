import Foundation
import PoComputerUseCore
import Testing

private func tone(_ seconds: Double) -> [Float] {
    (0..<Int(seconds * Double(HeardSound.rate))).map { 0.2 * sin(Float($0) * 0.2) }
}
private func silence(_ seconds: Double) -> [Float] { [Float](repeating: 0, count: Int(seconds * Double(HeardSound.rate))) }
private func seconds(_ wav: Data?) -> Double? { wav.map { Double($0.count - 44) / 2 / Double(HeardSound.rate) } }

@Test func knowsWhenOtherWindowsHideAWindow() {
    let window = CGRect(x: 100, y: 100, width: 500, height: 400)
    #expect(!isCovered(window, by: []))
    #expect(isCovered(window, by: [CGRect(x: 0, y: 0, width: 900, height: 900)]))
    #expect(isCovered(window, by: [CGRect(x: 0, y: 0, width: 350, height: 900), CGRect(x: 340, y: 0, width: 600, height: 900)]))
    #expect(!isCovered(window, by: [CGRect(x: 0, y: 0, width: 500, height: 900)]))
}

@Test func findsAnAppThatCanBeSeen() {
    let small = CGRect(x: 40, y: 60, width: 520, height: 420), large = CGRect(x: 0, y: 0, width: 1500, height: 900)
    func window(_ pid: Int32, _ frame: CGRect, layer: Int = 0, opaque: Bool = true) -> ScreenWindow {
        ScreenWindow(pid: pid, layer: layer, opaque: opaque, frame: frame)
    }
    #expect(canSee(7, in: [window(7, small), window(1, large)]))
    #expect(!canSee(7, in: [window(1, large), window(7, small)]))
    #expect(canSee(7, in: [window(7, small, layer: 3), window(1, large)]))
    #expect(canSee(7, in: [window(1, large, layer: 25), window(7, small)]))
    #expect(canSee(7, in: [window(1, large, opaque: false), window(7, small)]))
    #expect(canSee(7, in: [window(1, small), window(7, small), window(7, large)]))
    #expect(!canSee(7, in: [window(1, large)]))
}

@Test func givesNothingForSilence() {
    var heard = HeardSound()
    let empty1 = heard.take()
    #expect(empty1 == nil)
    heard.append(silence(3))
    let empty2 = heard.take()
    #expect(empty2 == nil)
}

@Test func givesOneFinishedPhraseWithoutTheSilenceAroundIt() throws {
    var heard = HeardSound()
    heard.append(silence(4) + tone(2) + silence(4))
    let phrase = heard.take()
    let wav = try #require(phrase)
    #expect(String(decoding: wav.prefix(4), as: UTF8.self) == "RIFF")
    let length = try #require(seconds(wav))
    #expect(length > 1.9 && length < 2.9)
    let empty3 = heard.take()
    #expect(empty3 == nil)
}

@Test func keepsAnUnfinishedPhraseForTheNextTime() throws {
    var heard = HeardSound()
    heard.append(tone(2) + silence(0.5) + tone(1))
    let part6 = heard.take()
    #expect(try #require(seconds(part6)) < 2.8)
    let empty4 = heard.take()
    #expect(empty4 == nil)
    heard.append(tone(1) + silence(0.5))
    let part7 = heard.take()
    #expect(try #require(seconds(part7)) > 1.9)
}

@Test func doesNotWaitForeverForAPause() throws {
    var heard = HeardSound()
    heard.append(tone(7))
    let empty5 = heard.take()
    #expect(empty5 == nil)
    heard.append(tone(2))
    let part8 = heard.take()
    #expect(try #require(seconds(part8)) > 8.9)
}

@Test func keepsOnlyTheLastPartOfALongSound() throws {
    var heard = HeardSound()
    for _ in 0..<60 { heard.append(tone(1)) }
    let part9 = heard.take()
    #expect(try #require(seconds(part9)) <= 25)
}

@Test func forgetsWhatItMustNotUse() {
    var heard = HeardSound()
    heard.append(tone(2) + silence(1))
    heard.clear()
    let nothing = heard.take()
    #expect(nothing == nil)
}

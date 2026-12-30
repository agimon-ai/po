import Foundation

/// Recent sound from other apps, held in memory only and given out one phrase at a time as 16 kHz mono.
public struct HeardSound: Sendable {
    public static let rate = 16_000
    private static let longest = rate * 20
    /// Speech without a pause is given out once it is this long, so the listener never falls far behind.
    private static let patience = rate * 8
    private static let window = rate / 5
    private static let quiet: Float = 0.002
    private var samples: [Float] = []

    public init() {}

    public mutating func append(_ values: some Collection<Float>) {
        samples.append(contentsOf: values)
        // Trimmed now and then, not for every small buffer.
        if samples.count > Self.longest + Self.rate * 5 { samples.removeFirst(samples.count - Self.longest) }
    }

    public mutating func clear() { samples.removeAll() }

    /// The sound up to the latest pause as a WAV file, or nil when there was nothing to hear yet.
    public mutating func take() -> Data? {
        var pause = samples.count
        while pause >= Self.window, !isQuiet(samples, pause - Self.window) { pause -= Self.window / 2 }
        let unfinished = samples.count - max(pause, 0)
        if pause < Self.window || unfinished >= Self.patience {
            guard samples.count >= Self.patience else { return nil }
            pause = samples.count
        }
        let phrase = Array(samples[..<pause])
        samples.removeFirst(pause)
        let loud = stride(from: 0, to: phrase.count, by: Self.window).filter { !isQuiet(phrase, $0) }
        guard let first = loud.first, let last = loud.last else { return nil }
        return Self.wav(phrase[max(0, first - Self.window)..<min(phrase.count, last + Self.window * 2)])
    }

    private func isQuiet(_ values: [Float], _ start: Int) -> Bool {
        let part = values[start..<min(values.count, start + Self.window)]
        let power = part.reduce(Float(0)) { $0 + $1 * $1 } / Float(max(part.count, 1))
        return power < Self.quiet * Self.quiet
    }

    private static func wav(_ values: ArraySlice<Float>) -> Data {
        var data = Data(capacity: 44 + values.count * 2)
        func text(_ value: String) { data.append(contentsOf: Array(value.utf8)) }
        func number<T: FixedWidthInteger>(_ value: T) { withUnsafeBytes(of: value.littleEndian) { data.append(contentsOf: $0) } }
        text("RIFF")
        number(UInt32(36 + values.count * 2))
        text("WAVEfmt ")
        number(UInt32(16))
        number(UInt16(1))
        number(UInt16(1))
        number(UInt32(rate))
        number(UInt32(rate * 2))
        number(UInt16(2))
        number(UInt16(16))
        text("data")
        number(UInt32(values.count * 2))
        for value in values { number(Int16(max(-1, min(1, value)) * 32_767)) }
        return data
    }
}

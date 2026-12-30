import Foundation

/// A missing capture callback must time out, not strand a framework async continuation.
public func awaitCaptureCallback<Value: Sendable>(
    _ operation: String,
    timeout: Duration = .seconds(5),
    start: (@escaping @Sendable (Value?, (any Error)?) -> Void) -> Void
) async throws -> Value {
    try Task.checkCancellation()
    let stream = AsyncThrowingStream<Value, any Error>(bufferingPolicy: .bufferingOldest(1)) { continuation in
        let timer = Task {
            do {
                try await Task.sleep(for: timeout)
                continuation.finish(throwing: ProtocolError.invalid("\(operation) timed out."))
            } catch is CancellationError {
                return
            } catch {
                continuation.finish(throwing: error)
            }
        }
        continuation.onTermination = { _ in timer.cancel() }
        start { value, error in
            if let error {
                continuation.finish(throwing: error)
            } else if let value {
                continuation.yield(value)
                continuation.finish()
            } else {
                continuation.finish(throwing: ProtocolError.invalid("\(operation) returned no result."))
            }
        }
    }
    var iterator = stream.makeAsyncIterator()
    guard let value = try await iterator.next() else { throw CancellationError() }
    return value
}

import CryptoKit
import ExpoModulesCore
import Foundation
import Security

private let trustCode = "ERR_PO_LAN_TLS_TRUST"
private let failureCode = "ERR_PO_LAN_TLS"
private let maxBytes = 8 * 1024 * 1024
private let maxHeaders = 128
private let maxHeaderBytes = 16 * 1024
private let maxTransports = 8
private let requestDeadline: TimeInterval = 120
private let methods: Set<String> = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]
private let socketPath = "/api/ws"
/// The relay speaks sealed records of at most 128 KiB, so its sockets never need the LAN body ceiling.
private let relayMaxBytes = 256 * 1024
/// The only address a relay transport reaches: wss, no user info, the exact route shape and the client role.
private let relayAddress = try! NSRegularExpression(
  pattern: "^wss://[^/?#@]+/api/private-relay/[A-Za-z0-9_-]{1,128}/[A-Za-z0-9._:-]{1,128}\\?role=client$")

/// A refusal JavaScript can tell apart: the trust code is part of the message too, so it survives any wrapper.
private struct Refusal: Error, LocalizedError {
  let code: String
  let detail: String

  var message: String { code == trustCode ? "\(trustCode): \(detail)" : detail }
  var errorDescription: String? { message }

  static func trust(_ detail: String) -> Refusal { Refusal(code: trustCode, detail: detail) }
  static func failure(_ detail: String) -> Refusal { Refusal(code: failureCode, detail: detail) }
}

private final class Exchange {
  let requestId: String
  let promise: Promise
  var data = Data()
  var response: HTTPURLResponse?
  var lastProgressAt: TimeInterval = 0

  init(requestId: String, promise: Promise) {
    self.requestId = requestId
    self.promise = promise
  }
}

/// One paired computer: its own session, its own certificate rule, nothing shared with another host.
/// A LAN session always has a pin and no relay address. A relay session has the opposite: the system trust
/// store and one exact socket address, and it carries no HTTP. The two never mix on one session.
private final class PinnedSession: NSObject, URLSessionDataDelegate, URLSessionWebSocketDelegate {
  let transportId: String
  let host: String
  let port: Int
  let pin: Data?
  let relayURL: String?
  private let emit: ([String: Any?]) -> Void
  private let emitProgress: ([String: Any?]) -> Void
  private let lock = NSLock()
  private var session: URLSession!
  private var exchanges: [Int: Exchange] = [:]
  private var requestTasks: [String: URLSessionTask] = [:]
  private var socketTasks: [String: URLSessionWebSocketTask] = [:]
  private var socketIds: [Int: String] = [:]
  private var closing: Set<String> = []
  private var failures: [Int: Refusal] = [:]
  private var trustFailed = false
  private var invalidated = false

  init(
    transportId: String, host: String, port: Int, pin: Data?, relayURL: String?,
    emit: @escaping ([String: Any?]) -> Void,
    emitProgress: @escaping ([String: Any?]) -> Void = { _ in }
  ) {
    precondition((pin == nil) != (relayURL == nil), "A session is either pinned or a relay.")
    self.transportId = transportId
    self.host = host
    self.port = port
    self.pin = pin
    self.relayURL = relayURL
    self.emit = emit
    self.emitProgress = emitProgress
    super.init()
    // Ephemeral and storeless: no cookie jar, cache or credential store is shared with anything else.
    let configuration = URLSessionConfiguration.ephemeral
    configuration.httpCookieStorage = nil
    configuration.httpShouldSetCookies = false
    configuration.urlCache = nil
    configuration.urlCredentialStorage = nil
    configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
    configuration.timeoutIntervalForRequest = 30
    configuration.waitsForConnectivity = false
    configuration.httpMaximumConnectionsPerHost = 4
    configuration.tlsMinimumSupportedProtocolVersion = .TLSv12
    session = URLSession(configuration: configuration, delegate: self, delegateQueue: nil)
  }

  // MARK: - Trust

  /// The pin picks the certificate. Evaluation then runs with that certificate as the only anchor, so its
  /// dates and the host name are still checked, as for any other TLS server.
  private func trusts(_ challenge: URLAuthenticationChallenge) -> Bool {
    let space = challenge.protectionSpace
    guard let pin, space.authenticationMethod == NSURLAuthenticationMethodServerTrust,
      space.host.lowercased() == host, space.port == port,
      let trust = space.serverTrust,
      let chain = SecTrustCopyCertificateChain(trust) as? [SecCertificate],
      let leaf = chain.first
    else { return false }
    guard Data(SHA256.hash(data: SecCertificateCopyData(leaf) as Data)) == pin else { return false }
    guard SecTrustSetAnchorCertificates(trust, [leaf] as CFArray) == errSecSuccess,
      SecTrustSetAnchorCertificatesOnly(trust, true) == errSecSuccess,
      SecTrustSetPolicies(trust, SecPolicyCreateSSL(true, host as CFString)) == errSecSuccess
    else { return false }
    return SecTrustEvaluateWithError(trust, nil)
  }

  func urlSession(
    _ session: URLSession, didReceive challenge: URLAuthenticationChallenge,
    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
  ) {
    if relayURL != nil {
      // The system trust store and the default host name check decide, for the relay's own host only.
      let space = challenge.protectionSpace
      if space.authenticationMethod == NSURLAuthenticationMethodServerTrust, space.host.lowercased() == host,
        space.port == port
      {
        completionHandler(.performDefaultHandling, nil)
        return
      }
      lock.lock()
      trustFailed = space.authenticationMethod == NSURLAuthenticationMethodServerTrust
      lock.unlock()
      completionHandler(.cancelAuthenticationChallenge, nil)
      return
    }
    // Anything but a server trust challenge (basic auth, client certificates) is refused unanswered.
    if trusts(challenge), let trust = challenge.protectionSpace.serverTrust {
      completionHandler(.useCredential, URLCredential(trust: trust))
      return
    }
    lock.lock()
    trustFailed = challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust
    lock.unlock()
    completionHandler(.cancelAuthenticationChallenge, nil)
  }

  /// A redirect is a trust failure, and it is refused before the new request is made.
  func urlSession(
    _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void
  ) {
    record(task, .trust(relayURL == nil ? "The LAN host redirected the request." : "The relay redirected the request."))
    completionHandler(nil)
    task.cancel()
  }

  private func record(_ task: URLSessionTask, _ refusal: Refusal) {
    lock.lock()
    if failures[task.taskIdentifier] == nil { failures[task.taskIdentifier] = refusal }
    lock.unlock()
  }

  // MARK: - HTTPS

  func request(requestId: String, method: String, url: URL, headers: [[String]], body: Data?, promise: Promise) throws {
    guard relayURL == nil else { throw Refusal.failure("A relay transport carries only its socket.") }
    guard methods.contains(method), url.scheme == "https", url.user == nil, url.password == nil, url.fragment == nil,
      url.host?.lowercased() == host, (url.port ?? 443) == port
    else { throw Refusal.failure("This LAN transport only reaches its paired host.") }
    var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 30)
    request.httpMethod = method
    request.httpShouldHandleCookies = false
    try apply(headers, to: &request)
    request.httpBody = body
    let task = session.dataTask(with: request)
    lock.lock()
    if invalidated {
      lock.unlock()
      throw Refusal.failure("The LAN transport is closed.")
    }
    exchanges[task.taskIdentifier] = Exchange(requestId: requestId, promise: promise)
    requestTasks[requestId] = task
    lock.unlock()
    task.resume()
    DispatchQueue.global().asyncAfter(deadline: .now() + requestDeadline) { [weak task] in task?.cancel() }
  }

  func cancel(_ requestId: String) {
    lock.lock()
    let task = requestTasks[requestId]
    lock.unlock()
    task?.cancel()
  }

  private func apply(_ headers: [[String]], to request: inout URLRequest) throws {
    guard headers.count <= maxHeaders else { throw Refusal.failure("Too many request headers.") }
    for pair in headers {
      guard pair.count == 2, pair[0].utf8.count + pair[1].utf8.count <= maxHeaderBytes else {
        throw Refusal.failure("Invalid request header.")
      }
      request.addValue(pair[1], forHTTPHeaderField: pair[0])
    }
  }

  func urlSession(
    _ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
  ) {
    guard let http = response as? HTTPURLResponse, (200...299).contains(http.statusCode) || (400...599).contains(http.statusCode)
    else {
      record(dataTask, .failure("The LAN host sent an invalid response."))
      completionHandler(.cancel)
      return
    }
    if http.expectedContentLength > Int64(maxBytes) {
      record(dataTask, .failure("The LAN host response is too large."))
      completionHandler(.cancel)
      return
    }
    lock.lock()
    let exchange = exchanges[dataTask.taskIdentifier]
    exchange?.response = http
    let requestId = exchange?.requestId
    lock.unlock()
    if let requestId {
      emitProgress(["transportId": transportId, "requestId": requestId, "phase": "headers"])
    }
    completionHandler(.allow)
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
    var progressRequestId: String?
    lock.lock()
    if let exchange = exchanges[dataTask.taskIdentifier] {
      if exchange.data.count + data.count > maxBytes {
        failures[dataTask.taskIdentifier] = .failure("The LAN host response is too large.")
        lock.unlock()
        dataTask.cancel()
        return
      }
      exchange.data.append(data)
      if !data.isEmpty {
        let now = ProcessInfo.processInfo.systemUptime
        if now - exchange.lastProgressAt >= 0.25 {
          exchange.lastProgressAt = now
          progressRequestId = exchange.requestId
        }
      }
    }
    lock.unlock()
    if let progressRequestId {
      emitProgress(["transportId": transportId, "requestId": progressRequestId, "phase": "body"])
    }
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    lock.lock()
    let exchange = exchanges.removeValue(forKey: task.taskIdentifier)
    let recorded = failures.removeValue(forKey: task.taskIdentifier)
    let trustFailed = self.trustFailed
    if error != nil { self.trustFailed = false }
    requestTasks = requestTasks.filter { $0.value !== task }
    lock.unlock()
    if let exchange {
      settle(exchange, error: error, recorded: recorded, trustFailed: trustFailed)
    } else if let socket = task as? URLSessionWebSocketTask {
      end(socket, error: error, recorded: recorded, trustFailed: trustFailed)
    }
  }

  private func refusal(for error: Error?, recorded: Refusal?, trustFailed: Bool) -> Refusal? {
    if let recorded { return recorded }
    guard let error else { return nil }
    let subject = relayURL == nil ? "LAN" : "relay"
    if trustFailed { return .trust("The \(subject) certificate does not match the paired computer.") }
    let urlError = error as? URLError
    switch urlError?.code {
    case .serverCertificateUntrusted, .serverCertificateHasBadDate, .serverCertificateNotYetValid,
      .serverCertificateHasUnknownRoot, .clientCertificateRejected:
      return .trust("The \(subject) certificate is not valid for the paired computer.")
    case .cancelled:
      return .failure("The \(subject) request was cancelled.")
    default:
      return .failure("The \(subject) could not be reached.")
    }
  }

  private func settle(_ exchange: Exchange, error: Error?, recorded: Refusal?, trustFailed: Bool) {
    if let refusal = refusal(for: error, recorded: recorded, trustFailed: trustFailed) {
      exchange.promise.reject(refusal.code, refusal.message)
      return
    }
    guard let response = exchange.response else {
      exchange.promise.reject(failureCode, "The LAN host sent no response.")
      return
    }
    var headers: [[String]] = []
    for (name, value) in response.allHeaderFields {
      if let name = name as? String, let value = value as? String { headers.append([name, value]) }
    }
    exchange.promise.resolve([
      "status": response.statusCode,
      "headers": headers,
      "bodyBase64": exchange.data.base64EncodedString(),
    ])
  }

  // MARK: - WSS

  func openSocket(socketId: String, url: URL, headers: [[String]]) throws {
    guard relayURL == nil else { throw Refusal.failure("A relay transport opens only its relay socket.") }
    guard url.scheme == "wss", url.path == socketPath, url.query == nil, url.fragment == nil, url.user == nil,
      url.password == nil, url.host?.lowercased() == host, (url.port ?? 443) == port
    else { throw Refusal.failure("This LAN transport only reaches its paired host.") }
    var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 30)
    request.httpShouldHandleCookies = false
    try apply(headers, to: &request)
    try start(session.webSocketTask(with: request), socketId: socketId)
  }

  /// No header, cookie, protocol or credential is sent: the capability travels only as the first message, and
  /// only after `open` has confirmed the socket is at this exact address.
  func openRelaySocket(socketId: String, url: URL) throws {
    guard let relayURL, url.absoluteString == relayURL else {
      throw Refusal.trust("This transport only reaches its exact relay address.")
    }
    var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 30)
    request.httpShouldHandleCookies = false
    try start(session.webSocketTask(with: request), socketId: socketId)
  }

  private func start(_ task: URLSessionWebSocketTask, socketId: String) throws {
    task.maximumMessageSize = frameLimit
    lock.lock()
    if invalidated || socketTasks[socketId] != nil {
      lock.unlock()
      throw Refusal.failure("The LAN transport is closed.")
    }
    socketTasks[socketId] = task
    socketIds[task.taskIdentifier] = socketId
    lock.unlock()
    task.resume()
  }

  private var frameLimit: Int { relayURL == nil ? maxBytes : relayMaxBytes }

  func send(socketId: String, data: Data, promise: Promise) {
    lock.lock()
    let task = socketTasks[socketId]
    lock.unlock()
    guard data.count <= frameLimit, let task else {
      promise.reject(failureCode, "The LAN socket is not open.")
      return
    }
    task.send(.data(data)) { error in
      if error == nil { promise.resolve() } else { promise.reject(failureCode, "The LAN socket send failed.") }
    }
  }

  /// Text frames exist for the relay's join message only.
  func sendText(socketId: String, text: String, promise: Promise) {
    lock.lock()
    let task = socketTasks[socketId]
    lock.unlock()
    guard relayURL != nil, text.utf8.count <= relayMaxBytes, let task else {
      promise.reject(failureCode, "The relay socket is not open.")
      return
    }
    task.send(.string(text)) { error in
      if error == nil { promise.resolve() } else { promise.reject(failureCode, "The relay socket send failed.") }
    }
  }

  func closeSocket(_ socketId: String) {
    lock.lock()
    let task = socketTasks[socketId]
    if task != nil { closing.insert(socketId) }
    lock.unlock()
    task?.cancel(with: .normalClosure, reason: nil)
  }

  func urlSession(
    _ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol protocol: String?
  ) {
    lock.lock()
    let socketId = socketIds[webSocketTask.taskIdentifier]
    lock.unlock()
    guard let socketId else { return }
    var opened = event(socketId, "open")
    if let relayURL {
      // A redirect is already refused, but the socket that opened must still be the exact address asked for.
      guard webSocketTask.currentRequest?.url?.absoluteString == relayURL else {
        end(
          webSocketTask, error: nil, recorded: .trust("The relay socket did not stay at its exact address."),
          trustFailed: false)
        webSocketTask.cancel(with: .policyViolation, reason: nil)
        return
      }
      opened["url"] = relayURL
    }
    emit(opened)
    receive(socketId, webSocketTask)
  }

  func urlSession(
    _ session: URLSession, webSocketTask: URLSessionWebSocketTask, didCloseWith closeCode: URLSessionWebSocketTask.CloseCode,
    reason: Data?
  ) {
    end(webSocketTask, error: nil, recorded: nil, trustFailed: false)
  }

  private func event(_ socketId: String, _ kind: String) -> [String: Any?] {
    ["transportId": transportId, "socketId": socketId, "kind": kind]
  }

  private func receive(_ socketId: String, _ task: URLSessionWebSocketTask) {
    task.receive { [weak self] result in
      // A failed receive is reported by the delegate, once, as the socket ending.
      guard let self, case .success(let message) = result else { return }
      self.lock.lock()
      let live = self.socketTasks[socketId] === task
      self.lock.unlock()
      guard live else { return }
      var body = self.event(socketId, "message")
      switch message {
      case .string(let text):
        guard text.utf8.count <= self.frameLimit else { return self.tooLarge(task) }
        body["text"] = text
      case .data(let data):
        guard data.count <= self.frameLimit else { return self.tooLarge(task) }
        body["base64"] = data.base64EncodedString()
      @unknown default:
        return self.tooLarge(task)
      }
      self.emit(body)
      self.receive(socketId, task)
    }
  }

  private func tooLarge(_ task: URLSessionWebSocketTask) {
    record(task, .failure("The LAN socket sent an invalid or oversized frame."))
    task.cancel(with: .messageTooBig, reason: nil)
  }

  /// The one place a socket ends, whichever callback arrives first.
  private func end(_ task: URLSessionWebSocketTask, error: Error?, recorded: Refusal?, trustFailed: Bool) {
    lock.lock()
    guard let socketId = socketIds.removeValue(forKey: task.taskIdentifier) else {
      lock.unlock()
      return
    }
    socketTasks.removeValue(forKey: socketId)
    let requested = closing.remove(socketId) != nil
    lock.unlock()
    if !requested, let refusal = refusal(for: error, recorded: recorded, trustFailed: trustFailed) {
      var body = event(socketId, "error")
      body["code"] = refusal.code
      body["message"] = refusal.message
      emit(body)
    }
    var closed = event(socketId, "close")
    // The relay tells a refused join (a policy close) from a dropped connection by this code.
    if relayURL != nil { closed["code"] = task.closeCode.rawValue }
    emit(closed)
  }

  // MARK: - Lifetime

  func invalidate() {
    lock.lock()
    invalidated = true
    lock.unlock()
    session.invalidateAndCancel()
  }
}

public class PoLanTlsModule: Module {
  private let lock = NSLock()
  private var transports: [String: PinnedSession] = [:]

  public func definition() -> ModuleDefinition {
    Name("PoLanTls")
    Events("onSocket", "onRequestProgress")

    OnDestroy {
      self.closeAll()
    }

    Function("openTransport") { (transportId: String, origin: String, certificateSha256: String) throws in
      guard let url = URL(string: origin), url.scheme == "https", url.user == nil, url.password == nil,
        url.path.isEmpty || url.path == "/", url.query == nil, url.fragment == nil,
        let host = url.host?.lowercased(), let pin = self.decodePin(certificateSha256)
      else { throw Refusal.failure("Invalid LAN origin or certificate pin.") }
      let port = url.port ?? 443
      self.lock.lock()
      defer { self.lock.unlock() }
      if let existing = self.transports[transportId] {
        guard existing.relayURL == nil, existing.host == host, existing.port == port, existing.pin == pin else {
          throw Refusal.failure("This LAN transport is already bound to another host.")
        }
        return
      }
      guard self.transports.count < maxTransports else { throw Refusal.failure("Too many LAN transports.") }
      self.transports[transportId] = PinnedSession(
        transportId: transportId, host: host, port: port, pin: pin, relayURL: nil,
        emit: { [weak self] body in self?.sendEvent("onSocket", body) },
        emitProgress: { [weak self] body in self?.sendEvent("onRequestProgress", body) })
    }

    Function("openRelayTransport") { (transportId: String, relayUrl: String) throws in
      let whole = NSRange(relayUrl.startIndex..., in: relayUrl)
      guard relayAddress.firstMatch(in: relayUrl, range: whole) != nil, let url = URL(string: relayUrl),
        url.absoluteString == relayUrl, let host = url.host?.lowercased(), !host.isEmpty
      else { throw Refusal.trust("Invalid relay address.") }
      let port = url.port ?? 443
      self.lock.lock()
      defer { self.lock.unlock() }
      if let existing = self.transports[transportId] {
        guard existing.relayURL == relayUrl else {
          throw Refusal.failure("This transport is already bound to another address.")
        }
        return
      }
      guard self.transports.count < maxTransports else { throw Refusal.failure("Too many LAN transports.") }
      self.transports[transportId] = PinnedSession(
        transportId: transportId, host: host, port: port, pin: nil, relayURL: relayUrl,
        emit: { [weak self] body in self?.sendEvent("onSocket", body) })
    }

    Function("closeTransport") { (transportId: String) in
      self.lock.lock()
      let session = self.transports.removeValue(forKey: transportId)
      self.lock.unlock()
      session?.invalidate()
    }

    AsyncFunction("request") {
      (transportId: String, requestId: String, method: String, url: String, headers: [[String]], body: String?, promise: Promise) in
      guard let session = self.session(transportId), let target = URL(string: url) else {
        promise.reject(failureCode, "The LAN transport is closed.")
        return
      }
      var data: Data?
      if let body {
        guard let decoded = Data(base64Encoded: body), decoded.count <= maxBytes else {
          promise.reject(failureCode, "The request body is invalid or too large.")
          return
        }
        data = decoded
      }
      do {
        try session.request(
          requestId: requestId, method: method, url: target, headers: headers, body: data, promise: promise)
      } catch let refusal as Refusal {
        promise.reject(refusal.code, refusal.message)
      } catch {
        promise.reject(failureCode, "The LAN request could not start.")
      }
    }

    Function("cancelRequest") { (transportId: String, requestId: String) in
      self.session(transportId)?.cancel(requestId)
    }

    Function("openSocket") { (transportId: String, socketId: String, url: String, headers: [[String]]) throws in
      guard let session = self.session(transportId), let target = URL(string: url) else {
        throw Refusal.failure("The LAN transport is closed.")
      }
      try session.openSocket(socketId: socketId, url: target, headers: headers)
    }

    Function("openRelaySocket") { (transportId: String, socketId: String, url: String) throws in
      guard let session = self.session(transportId), let target = URL(string: url) else {
        throw Refusal.failure("The relay transport is closed.")
      }
      try session.openRelaySocket(socketId: socketId, url: target)
    }

    AsyncFunction("sendSocketText") { (transportId: String, socketId: String, text: String, promise: Promise) in
      guard let session = self.session(transportId) else {
        promise.reject(failureCode, "The relay socket is not open.")
        return
      }
      session.sendText(socketId: socketId, text: text, promise: promise)
    }

    AsyncFunction("sendSocket") { (transportId: String, socketId: String, bodyBase64: String, promise: Promise) in
      guard let session = self.session(transportId), let data = Data(base64Encoded: bodyBase64) else {
        promise.reject(failureCode, "The LAN socket is not open.")
        return
      }
      session.send(socketId: socketId, data: data, promise: promise)
    }

    Function("closeSocket") { (transportId: String, socketId: String) in
      self.session(transportId)?.closeSocket(socketId)
    }
  }

  private func session(_ transportId: String) -> PinnedSession? {
    lock.lock()
    defer { lock.unlock() }
    return transports[transportId]
  }

  private func closeAll() {
    lock.lock()
    let all = transports.values
    transports.removeAll()
    lock.unlock()
    for session in all { session.invalidate() }
  }

  /// A base64url SHA-256 of the leaf certificate's DER bytes, exactly 32 bytes once decoded.
  private func decodePin(_ value: String) -> Data? {
    guard value.utf8.count == 43 else { return nil }
    let standard = value.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/") + "="
    guard let data = Data(base64Encoded: standard), data.count == 32 else { return nil }
    return data
  }
}

import ExpoModulesCore
import Foundation

/// The host serves exactly one Tailcat port, which forwards to its loopback gateway.
private let hostPort: UInt16 = 80
private let maxClients = 8
private let maxConnections = 64
private let readBytes = 64 * 1024

private struct Failure: Error, LocalizedError {
  let errorDescription: String?
  init(_ detail: String) { errorDescription = detail }
}

/// Clients and their open connections. Nothing is written to disk: the address and identity live only here.
private actor Registry {
  private var clients: [String: TailcatClient] = [:]
  private var connections: [String: (client: String, connection: Connection)] = [:]

  func open(_ clientId: String, address: String, identity: String) throws {
    guard clients[clientId] == nil else { throw Failure("This Tailcat transport is already open.") }
    guard clients.count < maxClients else { throw Failure("Too many Tailcat transports are open.") }
    guard let parsed = TailcatAddress(rawValue: address) else { throw Failure("Expected a Tailcat address.") }
    clients[clientId] = try TailcatClient(address: parsed, identity: Identity(json: identity))
  }

  func dial(_ clientId: String, connectionId: String) async throws {
    guard let client = clients[clientId] else { throw Failure("The Tailcat transport is closed.") }
    guard connections[connectionId] == nil, connections.count < maxConnections else {
      throw Failure("Too many Tailcat connections are open.")
    }
    let connection = try await client.connect(port: hostPort)
    // The transport may have closed while dialing; nothing may outlive it.
    guard clients[clientId] != nil else {
      await connection.close()
      throw Failure("The Tailcat transport is closed.")
    }
    connections[connectionId] = (clientId, connection)
  }

  func connection(_ connectionId: String) throws -> Connection {
    guard let entry = connections[connectionId] else { throw Failure("The Tailcat connection is closed.") }
    return entry.connection
  }

  func closeConnection(_ connectionId: String) async {
    guard let entry = connections.removeValue(forKey: connectionId) else { return }
    await entry.connection.close()
  }

  func close(_ clientId: String) async {
    let owned = connections.filter { $0.value.client == clientId }
    for (id, entry) in owned {
      connections.removeValue(forKey: id)
      await entry.connection.close()
    }
    await clients.removeValue(forKey: clientId)?.close()
  }
}

/// Raw byte streams to a paired host over Tailcat. HTTP and WebSocket framing live in JavaScript, where they
/// are tested; this side only dials, reads, writes and closes.
public final class PoTailcatModule: Module {
  private let registry = Registry()

  public func definition() -> ModuleDefinition {
    Name("PoTailcat")

    AsyncFunction("generateIdentity") { () throws -> String in
      try Identity.generate().json
    }

    AsyncFunction("openClient") { (clientId: String, address: String, identity: String) async throws in
      try await self.registry.open(clientId, address: address, identity: identity)
    }

    AsyncFunction("closeClient") { (clientId: String) async in
      await self.registry.close(clientId)
    }

    AsyncFunction("dial") { (clientId: String, connectionId: String) async throws in
      try await self.registry.dial(clientId, connectionId: connectionId)
    }

    /// Base64 of the next bytes, or nil once the host has finished sending.
    AsyncFunction("read") { (connectionId: String) async throws -> String? in
      let data = try await self.registry.connection(connectionId).receive(maxLength: readBytes)
      return data.isEmpty ? nil : data.base64EncodedString()
    }

    AsyncFunction("write") { (connectionId: String, base64: String) async throws in
      guard let data = Data(base64Encoded: base64) else { throw Failure("Expected base64 bytes.") }
      try await self.registry.connection(connectionId).send(data)
    }

    AsyncFunction("closeConnection") { (connectionId: String) async in
      await self.registry.closeConnection(connectionId)
    }
  }
}

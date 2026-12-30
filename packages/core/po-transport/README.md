# @agimon-ai/po-transport

Po's portable wire protocol implementation for the `po/protocol` service contract. Hosts bind `Protocol` to any ordered transport link without changing the wire format, across both Node and edge runtimes.

## Exports

- `PoTransportLive` / `poProtocol`: Effect Layer and `PoProtocolService` implementation for `Protocol` from `@agimon-ai/po-contract`.
- `createPoProtocolServer` and `createPoProtocolClient`: server and client protocol endpoints over an ordered link.
- `WIRE_VERSION`: current wire protocol version constant.
- `liveFromRef` and `streamInto`: helpers for bridging Effect refs and streams across the transport.
- `LinkOverflowError` and `WireDecodeError`: typed transport and wire-decoding errors.
- Re-exports the protocol vocabulary and contract types from `@agimon-ai/po-contract`.

## Usage

Compose `PoTransportLive` at a host entrypoint to satisfy `Protocol` (`po/protocol`), or construct endpoints directly with `createPoProtocolServer` and `createPoProtocolClient` when integrating a custom ordered link.

## Development

```bash
pnpm --filter @agimon-ai/po-transport build
pnpm --filter @agimon-ai/po-transport test
pnpm --filter @agimon-ai/po-transport typecheck
pnpm --filter @agimon-ai/po-transport lint
```

## License

MIT

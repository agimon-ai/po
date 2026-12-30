// The client side of the Po protocol for web and native bundles: a client and the links it talks over.
// It holds no server bindings; contracts and their types come from ./sessionProtocol.
export {
  createTextLink,
  webSocketLink,
  type ProtocolClient,
  type ProtocolLink,
  type TextLinkOptions,
  type WebSocketLike,
} from '@agimon-ai/po-contract';
export { createPoProtocolClient as createProtocolClient, memoryLinkPair, poProtocol } from '@agimon-ai/po-transport';

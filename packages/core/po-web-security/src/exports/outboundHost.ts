// Outbound destination policy shared by Node and workerd hosts.
export { OutboundRefusedError } from '../dataTypes/OutboundRefusedError';
export { guardedFetch, outboundHostRefusal, ownZone } from '../services/outboundHost';
export type { GuardedFetchOptions, OutboundHostPolicy } from '../services/outboundHost/type';

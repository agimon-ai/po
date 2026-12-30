import { Protocol, type PoProtocolService } from '@agimon-ai/po-contract';
import { Layer } from 'effect';

import { createPoProtocolClient } from './client';
import { createPoProtocolServer } from './server';

export { createPoProtocolClient } from './client';
export { createPoProtocolServer } from './server';
export { WIRE_VERSION } from './wire';

/** Po's own wire protocol as the `po/protocol` service, for host compositions to bind. */
export const poProtocol: PoProtocolService = {
  createServer: createPoProtocolServer,
  createClient: createPoProtocolClient,
};

/** Binds {@link poProtocol} as the `Protocol` service. */
export const PoTransportLive = Layer.succeed(Protocol)(poProtocol);

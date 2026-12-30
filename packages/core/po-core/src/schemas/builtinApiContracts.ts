import { defineApiContract } from './apiContracts';
import { clientDeviceHttpContracts } from './clientDeviceApiContracts';
import { headlessHttpContracts, machineHttpContracts, sessionHttpContracts } from './httpApiContracts';
import { pluginMarketplaceHttpContracts } from './pluginMarketplace';
import {
  SealedEnvelopeSchema,
  SealedHttpRequestSchema,
  SealedHttpResponseSchema,
  remoteHttpContracts,
  bundleHttpContracts,
} from './remoteApiContracts';
import { sessionSocketContracts } from './sessionApiContracts';
import { CHORD_WIRE_VERSION, transportSocketContracts } from './transportApiContracts';

export const builtinApiContract = defineApiContract({
  version: 1,
  schemas: {
    SealedEnvelope: SealedEnvelopeSchema,
    SealedHttpRequest: SealedHttpRequestSchema,
    SealedHttpResponse: SealedHttpResponseSchema,
  },
  protocols: { chord: CHORD_WIRE_VERSION, sealed: '1' },
  http: [
    ...headlessHttpContracts,
    ...clientDeviceHttpContracts,
    ...pluginMarketplaceHttpContracts,
    ...machineHttpContracts,
    ...sessionHttpContracts,
    ...remoteHttpContracts,
    ...bundleHttpContracts,
  ],
  sockets: [...sessionSocketContracts, ...transportSocketContracts],
  dynamic: [
    'WebAuthn options and credential responses follow the installed WebAuthn implementation.',
    'Tool inputs/results and journal entries contain runtime-defined JSON.',
    'Selected channel and presentation payload schemas are contributed by their owning package.',
  ],
});

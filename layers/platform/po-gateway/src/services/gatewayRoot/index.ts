import {
  type HostRequests,
  createHostProviderRuntime,
  PO_HOST_REQUESTS_CONTRACT,
  PO_MODEL_SETTINGS_CONTRACT,
  PO_SHARED_MODELS_CONTRACT,
} from '@agimon-ai/po-core/modelGateway';
import { PO_PI_EXTENSION_SUPPORT_CONTRACT } from '@agimon-ai/po-core/piExtensionSupport';
import { poHomeDirectory } from '@agimon-ai/po-core/piSettings';
import { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_FS_CONTRACT,
  PO_HOST_SERVICES_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
  type PoHostContributionActivation,
} from '@agimon-ai/po-core/serverPlugin';
import { type Context, Effect, Exit, Path } from 'effect';

import { createGatewayConsent } from '../consent';
import { createGatewayConsumer } from '../consumer';
import { invoke } from '../gatewayIO';
import { createGatewayLender } from '../lender';
import { PO_GATEWAY_AUTHORITY_CONTRACT, type GatewayAuthority } from './type';

function authorizedRequests(transport: HostRequests, authority: GatewayAuthority): HostRequests {
  return {
    machineName: transport.machineName,
    hosts: () => transport.hosts().filter(({ hostId }) => authority.allowsPeer(hostId, 'borrow') === true),
    // A provider obtained from a cached catalog can outlive the peer grant.
    async fetch(hostId, request) {
      return authority.allowsPeer(hostId, 'borrow') === true ? transport.fetch(hostId, request) : undefined;
    },
    async verify(request, prefix) {
      const peer = await transport.verify(request, prefix);
      return peer && authority.allowsPeer(peer.hostId, 'lend') === true ? peer : undefined;
    },
  };
}

const GATEWAY_PACKAGE = '@agimon-ai/po-gateway';

/** The one elected global activation lends and borrows models, including for a workspace-selected install. */
export async function activateGateway(
  activation: PoHostContributionActivation,
  invocation: Context.Service.Shape<typeof PoInvocation>,
  path: Path.Path,
): Promise<() => Promise<void>> {
  return invoke(
    invocation,
    Effect.gen(function* () {
      const host = activation.host.context;
      const homeDirectory = host.homeDirectory;
      if (!homeDirectory) throw new Error('Model sharing requires an admitted home directory.');
      // The elected activation reads the host's services; the root waits for the same contracts before it offers.
      const fs = activation.scope.resolve(PO_FS_CONTRACT);
      const authority = activation.scope.resolve(PO_GATEWAY_AUTHORITY_CONTRACT);
      const transport = activation.scope.resolve(PO_HOST_REQUESTS_CONTRACT);
      const sharedModels = activation.scope.resolve(PO_SHARED_MODELS_CONTRACT);
      const modelSettings = activation.scope.resolve(PO_MODEL_SETTINGS_CONTRACT);
      if (!fs || !transport || !sharedModels || !(authority ? authority.runtime : modelSettings))
        throw new Error('Model sharing host services are unavailable.');
      const hostRequests = authority ? authorizedRequests(transport, authority) : transport;
      const controller = new AbortController();
      const onNotice = (message: string) => host.onNotice(`Share models: ${message}`);
      const environment = host.environment ?? {};
      const piExtensionSupport = activation.scope.resolve(PO_PI_EXTENSION_SUPPORT_CONTRACT);
      const runtime = authority
        ? authority.runtime
        : yield* Effect.promise(() =>
            createHostProviderRuntime({
              path,
              ...(piExtensionSupport ? { piExtensionSupport } : {}),
              homeDirectory,
              environment,
              modelSettings: () => modelSettings!.read(),
              onNotice,
              files: fs,
            }),
          );
      let lender: ReturnType<typeof createGatewayLender> | undefined;
      const consent = yield* createGatewayConsent({
        invocation,
        fs,
        path,
        file: path.join(poHomeDirectory(homeDirectory, environment, path), 'gateway', 'consent.json'),
        onDisable: (id) => lender?.abortProvider(id),
      });
      const consumer = yield* createGatewayConsumer({ invocation, hostRequests, signal: controller.signal, onNotice });
      const activeLender = createGatewayLender({
        runtime,
        hostRequests,
        homeDirectory,
        consent,
        signal: controller.signal,
        peers: consumer.peers,
        authorizeOwner: authority ? (request) => authority.authorizeOwner(request) : undefined,
        onNotice,
        invocation,
        onCall: (event) => {
          // Stream settlement and reservation release must never await telemetry.
          const record = Effect.logDebug('gateway.call').pipe(
            Effect.annotateLogs({ bytes: event.bytes, durationMs: event.durationMs, outcome: event.outcome }),
          );
          void invocation.runExit(record).then(
            (exit) => {
              if (Exit.isFailure(exit) && !controller.signal.aborted) onNotice('Call telemetry could not be recorded.');
            },
            () => onNotice('Call telemetry could not be recorded.'),
          );
        },
      });
      lender = activeLender;
      // ponytail: new sessions capture the overlay. Add live unregister/register only if live refresh is needed.
      const unregister = sharedModels.register(consumer.register);
      const unregisterLogout = sharedModels.onProviderLogout?.(async (providerId) => {
        if (!consent.shared(providerId)) return;
        try {
          await consent.set(providerId, false);
        } catch {
          onNotice(
            `Model sharing consent for ${providerId} could not be saved after sign-out. Sharing remains suspended.`,
          );
        }
      });
      // Disposed on a re-run too, so a fresh run never mounts a second `gateway` beside this one.
      const api = activation.host.registerApi({ basePath: 'gateway', start: () => activeLender.handler });
      return async () => {
        api.dispose();
        unregisterLogout?.();
        unregister();
        controller.abort(new Error('Model sharing is stopped.'));
        activeLender.close();
        consumer.close();
        await consent.drain();
      };
    }),
  );
}

/** Every non-session install offers model sharing to the global registry, which runs exactly one. */
export const createGatewayRoot = Effect.gen(function* () {
  const host = yield* PO_SERVER_HOST_CONTRACT;
  const scope = yield* PO_SERVER_SCOPE_CONTRACT;
  if (host.scope === 'session') return undefined;
  const invocation = yield* PoInvocation;
  const path = yield* Path.Path;
  const stop = scope.follow(PO_HOST_SERVICES_CONTRACT, (registry) =>
    registry.register(host, {
      packageName: GATEWAY_PACKAGE,
      activate: (activation) => activateGateway(activation, invocation, path),
    }),
  );
  yield* Effect.addFinalizer(() => Effect.sync(stop));
  return undefined;
});
